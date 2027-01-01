import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dashboard } from "./dashboard";
import { dashboardUI } from "./dashboard-ui";
import { statusResponse } from "./health";
import { StitchLoops } from "./loop-api";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import { pcWait } from "./pc-ci";
import { Queue } from "./queue";
import { Releases } from "./releases";
import {
  createDashboardAssets,
  dashboardAssets,
  dashboardCssFiles,
  dashboardJsFiles,
  uiText,
} from "./ui/frame";
import { Worker } from "./worker";

function createTestPanel(repos = ["nihongo-renshuu"]) {
  const queue = new Queue();
  const panel = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    repos,
    repos,
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const sid = "a".repeat(64);
  const csrf = "b".repeat(64);
  panel.sessions.set(sid, { csrf, expires: Date.now() + 60_000 });
  return { panel, cookie: "__Host-stitch=" + sid, csrf };
}

function expectNonceCspAndExternalScript(
  res: Response,
  html: string,
  expectedJsPath: string,
  noncePattern = /^[a-f0-9]{64}$/,
) {
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("style-src 'self'");
  expect(csp).not.toContain("script-src 'self'");
  expect(csp).not.toContain("'unsafe-inline'");
  expect(csp).not.toContain("'unsafe-eval'");

  const cspNonceMatch = csp.match(/(?:^|;\s*)script-src\s+'nonce-([^']+)'(?:;|$)/);
  expect(cspNonceMatch).not.toBeNull();
  const cspNonce = cspNonceMatch![1];
  expect(cspNonce).toMatch(noncePattern);

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
  expect(scriptTags.length).toBe(2);
  expect(scriptTags[0]).toContain('id="dashboard-data"');
  expect(scriptTags[0]).toContain('type="application/json"');
  expect(scriptTags[0]).not.toMatch(/\bnonce=/i);

  const jsTagMatch = html.match(/<script src="([^"]+)" nonce="([^"]+)" defer><\/script>/);
  expect(jsTagMatch).not.toBeNull();
  expect(jsTagMatch![1]).toBe(expectedJsPath);
  expect(jsTagMatch![2]).toBe(cspNonce);
  return cspNonce;
}

test("dashboard HTML stays under 60 KB, links versioned assets, and enforces no-store and strict CSP over HTTP", async () => {
  const { panel, cookie } = createTestPanel();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/dashboard")
        ? panel.handle(req)
        : statusResponse(req, Date.now(), { configured: true }),
  });

  try {
    const res = await fetch(new URL("/dashboard", server.url), {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, no-store");

    const html = await res.text();
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(60 * 1024);

    // No inline <style>, no inline style="..." attributes, and no inline executable <script>.
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle="/i);

    const nonce1 = expectNonceCspAndExternalScript(res, html, dashboardAssets.dashboardJs.path);

    // A subsequent response must rotate to a fresh per-response nonce matching both CSP and script tag.
    const res2 = await fetch(new URL("/dashboard", server.url), {
      headers: { cookie },
    });
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    const nonce2 = expectNonceCspAndExternalScript(res2, html2, dashboardAssets.dashboardJs.path);
    expect(nonce2).not.toBe(nonce1);

    const cssMatch = html.match(
      /<link rel="stylesheet" href="(\/assets\/dashboard\.[a-f0-9]+\.css)">/,
    );
    const jsMatch = html.match(
      /<script src="(\/assets\/dashboard\.[a-f0-9]+\.js)" nonce="[a-f0-9]{64}" defer><\/script>/,
    );
    expect(cssMatch?.[1]).toBe(dashboardAssets.dashboardCss.path);
    expect(jsMatch?.[1]).toBe(dashboardAssets.dashboardJs.path);

    // Fetch both versioned asset bundles over HTTP and verify immutable caching and content types.
    const cssRes = await fetch(new URL(cssMatch![1], server.url));
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(cssRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(cssRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(cssRes.headers.has("etag")).toBeFalse();
    const cssBody = await cssRes.text();
    expect(cssBody.length).toBeGreaterThan(50_000);
    expect(cssBody).toContain(".icon-symbols");

    const jsRes = await fetch(new URL(jsMatch![1], server.url));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(jsRes.headers.has("etag")).toBeFalse();
    const jsBody = await jsRes.text();
    expect(jsBody.length).toBeGreaterThan(200_000);
    expect(() => new Function(jsBody)).not.toThrow();

    // Unversioned, stale-hash, and traversal paths must return 404.
    for (const bad of [
      "/assets/dashboard.css",
      "/assets/dashboard.js",
      "/assets/dashboard.000000000000.css",
      "/assets/dashboard.000000000000.js",
      "/assets/panel.js",
      "/assets/common.css",
    ]) {
      const badRes = await fetch(new URL(bad, server.url));
      expect(badRes.status).toBe(404);
    }
  } finally {
    server.stop(true);
  }
});

test("standalone stitch-ui server serves versioned assets with immutable cache headers over HTTP", async () => {
  const { panel, cookie } = createTestPanel();
  const workerServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => panel.handle(req),
  });
  const uiServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: dashboardUI(workerServer.url.origin),
  });

  try {
    const pageRes = await fetch(new URL("/dashboard", uiServer.url), { headers: { cookie } });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("cache-control")).toBe("private, no-store");
    expect(pageRes.headers.get("x-stitch-ui")).toBe("standalone");
    const html = await pageRes.text();
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(60 * 1024);
    const uiNonce1 = expectNonceCspAndExternalScript(
      pageRes,
      html,
      dashboardAssets.dashboardJs.queryPath,
    );

    const pageRes2 = await fetch(new URL("/dashboard", uiServer.url), { headers: { cookie } });
    expect(pageRes2.status).toBe(200);
    const uiNonce2 = expectNonceCspAndExternalScript(
      pageRes2,
      await pageRes2.text(),
      dashboardAssets.dashboardJs.queryPath,
    );
    expect(uiNonce2).not.toBe(uiNonce1);

    for (const [assetUrl, expectedType] of [
      [dashboardAssets.commonCss.queryPath, "text/css; charset=utf-8"],
      [dashboardAssets.dashboardCss.queryPath, "text/css; charset=utf-8"],
      [dashboardAssets.dashboardJs.queryPath, "text/javascript; charset=utf-8"],
    ]) {
      const assetRes = await fetch(new URL(assetUrl, uiServer.url));
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe(expectedType);
      expect(assetRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await assetRes.text()).length).toBeGreaterThan(0);
    }

    for (const bad of [
      "/dashboard?asset=",
      "/dashboard?asset=dashboard.css",
      "/dashboard?asset=dashboard.000000000000.css",
      "/dashboard?asset=dashboard.000000000000.js",
    ]) {
      const badRes = await fetch(new URL(bad, uiServer.url));
      expect(badRes.status).toBe(404);
    }

    // Unauthenticated login gate page also links versioned common CSS via /dashboard?asset= with strict nonce CSP and no inline styles.
    const loginRes = await fetch(new URL("/dashboard", uiServer.url));
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("cache-control")).toBe("private, no-store");
    const loginCsp = loginRes.headers.get("content-security-policy") ?? "";
    expect(loginCsp).toContain("style-src 'self'");
    expect(loginCsp).not.toContain("script-src 'self'");
    expect(loginCsp).not.toContain("'unsafe-inline'");
    const loginNonce1 = loginCsp.match(/(?:^|;\s*)script-src\s+'nonce-([a-f0-9]{64})'(?:;|$)/)?.[1];
    expect(loginNonce1).toBeDefined();
    const loginRes2 = await fetch(new URL("/dashboard", uiServer.url));
    const loginNonce2 = (loginRes2.headers.get("content-security-policy") ?? "").match(
      /(?:^|;\s*)script-src\s+'nonce-([a-f0-9]{64})'(?:;|$)/,
    )?.[1];
    expect(loginNonce2).toBeDefined();
    expect(loginNonce2).not.toBe(loginNonce1);
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain(
      `<link rel="stylesheet" href="${dashboardAssets.commonCss.queryPath}">`,
    );
    expect(loginHtml).not.toMatch(/<style\b/i);
    expect(loginHtml).not.toMatch(/\sstyle="/i);
  } finally {
    uiServer.stop(true);
    workerServer.stop(true);
  }
});

test("standalone stitch-ui CSS and JS load with 200 under deploy/dokploy-ui.yml Traefik routing even when UI and worker hashes differ", async () => {
  // Parse the actual Traefik routing rule from deploy/dokploy-ui.yml so this test
  // enforces the real production routing boundary without modifying deploy config.
  const deployYaml = readFileSync(join(import.meta.dir, "../deploy/dokploy-ui.yml"), "utf8");
  const ruleLine = deployYaml.match(
    /traefik\.http\.routers\.stitch-dashboard-ui\.rule:\s*>-\s*\n([\s\S]*?)\n\s+traefik\./,
  )?.[1];
  expect(ruleLine).toBeDefined();
  const uiPaths = [...ruleLine!.matchAll(/Path\(`([^`]+)`\)/g)].map((m) => m[1]);
  expect(uiPaths).toEqual(["/dashboard", "/assets/inter.woff2", "/assets/observatory.png"]);

  // Build a distinct asset bundle for the worker (simulating UI and worker on different versions).
  const workerUiDir = mkdtempSync(join(tmpdir(), "stitch-worker-assets-"));
  cpSync(join(import.meta.dir, "ui"), workerUiDir, { recursive: true });
  writeFileSync(
    join(workerUiDir, "common.css"),
    readFileSync(join(workerUiDir, "common.css"), "utf8") + "\n/* worker-version */\n",
  );
  writeFileSync(
    join(workerUiDir, "panel.css"),
    readFileSync(join(workerUiDir, "panel.css"), "utf8") + "\n/* worker-version */\n",
  );
  writeFileSync(
    join(workerUiDir, "panel.js"),
    readFileSync(join(workerUiDir, "panel.js"), "utf8") + "\n// worker-version\n",
  );
  const workerAssets = createDashboardAssets(workerUiDir);
  expect(workerAssets.commonCss.path).not.toBe(dashboardAssets.commonCss.path);
  expect(workerAssets.dashboardCss.path).not.toBe(dashboardAssets.dashboardCss.path);
  expect(workerAssets.dashboardJs.path).not.toBe(dashboardAssets.dashboardJs.path);

  const { panel, cookie } = createTestPanel();
  const workerServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/dashboard")) return panel.handle(req);
      const versioned = workerAssets.byPath.get(path);
      if (versioned) {
        return new Response(versioned.content, {
          headers: {
            "Content-Type": versioned.contentType,
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (path.startsWith("/assets/")) return new Response(null, { status: 404 });
      return statusResponse(req, Date.now(), { configured: true });
    },
  });
  const uiServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: dashboardUI(workerServer.url.origin),
  });
  const traefikProxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const url = new URL(req.url);
      const toUi =
        (req.method === "GET" || req.method === "HEAD") && uiPaths.includes(url.pathname);
      const upstream = toUi ? uiServer.url : workerServer.url;
      return fetch(new URL(url.pathname + url.search, upstream), {
        method: req.method,
        headers: req.headers,
        redirect: "manual",
      });
    },
  });

  try {
    // Authenticated dashboard page comes from stitch-ui.
    const pageRes = await fetch(new URL("/dashboard", traefikProxy.url), {
      headers: { cookie },
    });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("x-stitch-ui")).toBe("standalone");
    const html = await pageRes.text();
    const cssUrl = html.match(/<link rel="stylesheet" href="([^"]+)">/)?.[1];
    const jsUrl = html.match(/<script src="([^"]+)" nonce="[a-f0-9]{64}" defer><\/script>/)?.[1];
    expect(cssUrl).toBeDefined();
    expect(jsUrl).toBeDefined();

    // Both CSS and JS linked by stitch-ui must return 200 through the Traefik rule with UI's contents.
    const cssRes = await fetch(new URL(cssUrl!, traefikProxy.url));
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(cssRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(cssRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await cssRes.text()).toBe(dashboardAssets.dashboardCss.content);

    const jsRes = await fetch(new URL(jsUrl!, traefikProxy.url));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await jsRes.text()).toBe(dashboardAssets.dashboardJs.content);

    // Unauthenticated login gate CSS linked by stitch-ui must also return 200 through Traefik.
    const loginRes = await fetch(new URL("/dashboard", traefikProxy.url));
    expect(loginRes.status).toBe(200);
    const loginCssUrl = (await loginRes.text()).match(
      /<link rel="stylesheet" href="([^"]+)">/,
    )?.[1];
    expect(loginCssUrl).toBeDefined();
    const loginCssRes = await fetch(new URL(loginCssUrl!, traefikProxy.url));
    expect(loginCssRes.status).toBe(200);
    expect(loginCssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(loginCssRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await loginCssRes.text()).toBe(dashboardAssets.commonCss.content);

    // Worker preserves its own /assets/* routes through Traefik.
    for (const [assetPath, expectedBody] of [
      [workerAssets.dashboardCss.path, workerAssets.dashboardCss.content],
      [workerAssets.dashboardJs.path, workerAssets.dashboardJs.content],
    ]) {
      const workerRes = await fetch(new URL(assetPath, traefikProxy.url));
      expect(workerRes.status).toBe(200);
      expect(await workerRes.text()).toBe(expectedBody);
    }
  } finally {
    traefikProxy.stop(true);
    uiServer.stop(true);
    workerServer.stop(true);
    rmSync(workerUiDir, { recursive: true, force: true });
  }
});

test("editing any UI CSS or JS file rotates the versioned asset URL on rebuild/restart", () => {
  expect(dashboardCssFiles.length + dashboardJsFiles.length).toBe(16);

  const dir = mkdtempSync(join(tmpdir(), "stitch-ui-assets-"));
  try {
    cpSync(join(import.meta.dir, "ui"), dir, { recursive: true });
    const initial = createDashboardAssets(dir);
    expect(initial.dashboardCss.path).toBe(dashboardAssets.dashboardCss.path);
    expect(initial.dashboardJs.path).toBe(dashboardAssets.dashboardJs.path);

    // Edit a CSS file and verify CSS hash rotates while JS hash stays stable.
    const panelCssPath = join(dir, "panel.css");
    writeFileSync(panelCssPath, readFileSync(panelCssPath, "utf8") + "\n/* cache-bust */\n");
    const afterCssEdit = createDashboardAssets(dir);
    expect(afterCssEdit.dashboardCss.path).not.toBe(initial.dashboardCss.path);
    expect(afterCssEdit.dashboardJs.path).toBe(initial.dashboardJs.path);

    // Edit a JS file and verify JS hash rotates while CSS hash stays stable.
    const panelJsPath = join(dir, "panel.js");
    writeFileSync(panelJsPath, readFileSync(panelJsPath, "utf8") + "\n// cache-bust\n");
    const afterJsEdit = createDashboardAssets(dir);
    expect(afterJsEdit.dashboardJs.path).not.toBe(afterCssEdit.dashboardJs.path);
    expect(afterJsEdit.dashboardCss.path).toBe(afterCssEdit.dashboardCss.path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview server enforces per-response CSP script nonce matching the external script", async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);

  const proc = Bun.spawn([process.execPath, "--no-env-file", "preview.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, PREVIEW_PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const health = await fetch(`${baseUrl}/health`);
        if (health.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // Wait for preview server to finish startup and bind port.
      }
      await Bun.sleep(50);
    }
    expect(ready).toBeTrue();

    const uuidOrHex =
      /^(?:[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
    const res1 = await fetch(`${baseUrl}/dashboard`);
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    const nonce1 = expectNonceCspAndExternalScript(
      res1,
      html1,
      dashboardAssets.dashboardJs.path,
      uuidOrHex,
    );

    const res2 = await fetch(`${baseUrl}/dashboard`);
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    const nonce2 = expectNonceCspAndExternalScript(
      res2,
      html2,
      dashboardAssets.dashboardJs.path,
      uuidOrHex,
    );
    expect(nonce2).not.toBe(nonce1);

    const signedOut = await fetch(`${baseUrl}/dashboard/signed-out`);
    expect(signedOut.status).toBe(200);
    const signedOutCsp = signedOut.headers.get("content-security-policy") ?? "";
    expect(signedOutCsp).not.toContain("script-src 'self'");
    expect(signedOutCsp).toMatch(/(?:^|;\s*)script-src\s+'nonce-[^']+'(?:;|$)/);
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test("live activity requires login and retains short tasks without exposing errors", async () => {
  const { panel, cookie } = createTestPanel();
  const send = (value = "") =>
    panel.handle(
      new Request("https://stitch.example/dashboard/activity", { headers: { cookie: value } }),
    );
  expect((await send()).status).toBe(401);
  const activity = panel.worker.activity;
  const gate = Promise.withResolvers<void>();
  const jobs = Array.from({ length: 6 }, (_, i) => activity.run("Job " + i, () => gate.promise));
  const live = await (await send(cookie)).json();
  expect(live.running).toHaveLength(6);
  expect(live.limit).toBe(4);
  gate.resolve();
  await Promise.all(jobs);
  await expect(
    activity.run("Job", async () => {
      throw Error("private-token");
    }),
  ).rejects.toThrow();
  const done = await (await send(cookie)).json();
  expect(done.running).toEqual([]);
  expect(done.events[0].description).toBe("Error · Job");
  expect(JSON.stringify(done)).not.toContain("private-token");
  for (let i = 0; i < 110; i++) activity.record(String(i));
  expect(activity.snapshot().events).toHaveLength(100);
});

test("live activity shows only the current project reservation and separates active slots", () => {
  const { panel } = createTestPanel();
  const repo = "nihongo-renshuu";
  const insert = (state: string, pr: number) =>
    panel.worker.q.db.run("INSERT INTO batches VALUES(?,?)", [
      String(pr),
      JSON.stringify({ id: String(pr), repo, state, items: [{ pr }], started: Date.now() }),
    ]);
  insert("recovering", 1);
  insert("observing", 2);
  expect(panel.activitySnapshot().reservations).toEqual([
    { repo, prs: [2], state: "observing", paused: false },
  ]);
  insert("retryQueued", 3);
  expect(panel.activitySnapshot().reservations.map((b) => b.prs)).toEqual([[3]]);
  insert("checking", 4);
  const current = panel.activitySnapshot();
  expect(current.reservations).toEqual([]);
  expect(current.batches.map((b) => b.prs)).toEqual([[4]]);
});

test("map explanations distinguish the first failed check, review findings and missing evidence", () => {
  const panel = uiText("panel.js");
  const reason = new Function(
    uiText("reasons.js") +
      "\n" +
      panel.slice(
        panel.indexOf("function verdictReason("),
        panel.indexOf("function verdictLabel("),
      ) +
      "\nreturn verdictReason;",
  )();
  expect(
    reason({ reason: { code: "ci_retry_queued", params: { detail: "Typecheck" } } }, "failed"),
  ).toContain("Typecheck");
  expect(
    reason(
      { items: [{ pr: 41, primary: { verdict: "blocked", validation: "confirm" } }, { pr: 43 }] },
      "blocked",
    ),
  ).toContain("#41");
  expect(reason({ items: [{ pr: 42, conflict: true }] }, "blocked")).toContain(
    "conflictos con develop en #42",
  );
  expect(reason({ items: [], reason: { code: "review_blocked" } }, "blocked")).toContain(
    "Solo se registró el veredicto",
  );
  expect(reason({ loop: { detail: "Pendiente de confirmación" } }, "blocked")).toBe(
    "Pendiente de confirmación",
  );
});

function insertOpenPR(panel: Dashboard, num: number, head: string) {
  const repo = panel.batchRepos[0];
  const row = {
    repo,
    num,
    sha: head,
    base: "develop",
    state: "OPEN",
    title: "PR " + num,
    updated: new Date(num * 1000).toISOString(),
    draft: false,
    scope: { status: "ok" },
    reviewed: false,
    modified: false,
    rejected: false,
  };
  panel.worker.q.db.run("INSERT INTO metrics VALUES (?,?,?)", [repo, num, JSON.stringify(row)]);
}

test("batch progress follows the reserved PR's current head outside the first page", async () => {
  const { panel, cookie } = createTestPanel();
  const repo = panel.batchRepos[0];
  const db = panel.worker.q.db;
  const read = async () => {
    const response = await panel.handle(
      new Request("https://stitch.example/dashboard/data", { headers: { cookie } }),
    );
    expect(response.status).toBe(200);
    return response.json() as Promise<ReturnType<Dashboard["snapshot"]>>;
  };
  expect((await read()).batchProgress).toBeUndefined();
  const head = "1".repeat(40);
  panel.worker.save(
    {
      repo,
      id: "reserved",
      attempt: 1,
      started: Date.now(),
      base_sha: "a".repeat(40),
      state: "recovering",
      items: [{ pr: 1, head_sha: "0".repeat(40), paths: ["src/example.ts"] }],
      recovery: [{ pr: 1, sha: head, status: "queued", reason: "En cola." }],
    },
    "recovering",
  );
  for (let num = 1; num <= 12; num++) insertOpenPR(panel, num, head);
  panel.loops = new Loops(
    db,
    [repo],
    new StitchLoops(
      "fixture",
      () => repo,
      () => false,
    ),
    () => false,
    panel.metrics,
  );
  panel.loops.dashboardPRs = () => ({ linked: new Set([1]) });
  panel.loops.pendingReview = () => "routine";
  const snap = await read();
  expect(snap.rows.some((r) => r.num === 1)).toBeFalse();
  expect(snap.batchProgress).toEqual([
    {
      repo,
      eligible: 12,
      waitingForLoop: 1,
      blockerPR: 1,
      reason: expect.stringContaining("rutina de Claude"),
    },
  ]);
  // The planner can discover an out-of-date Loop approval even if the
  // synchronized PR still looks eligible. Keep only this revision waiting.
  const reason = "Falta la aprobación de Loop para el commit y la base actuales.";
  panel.loops.pendingReview = () => undefined;
  panel.worker.planningNote = (source) =>
    typeof source !== "string" && source.num === 1 && source.sha === head
      ? { status: "eligible", waitingForLoop: true, reason }
      : undefined;
  panel.lastTick = Date.now();
  const evaluating = await read();
  expect(evaluating.turns[0]).toMatchObject({ status: "pending", eligible: 12, loopWaiting: 1 });
  expect(evaluating.batchProgress?.[0]?.blockerPR).toBeUndefined();
  expect(evaluating.batchProgress?.[0]).toMatchObject({
    eligible: 12,
    waitingForLoop: 1,
    reason: expect.stringMatching(/1 PR espera.*Loop.*#1.*por separado.*11 PRs/),
  });
  expect(panel.activitySnapshot().reservations).toEqual([]);
  expect(panel.activitySnapshot().held).toMatchObject([{ repo, pr: 1, reason }]);
  expect(panel.prDetail(repo, 1)?.pr.processing).toMatchObject({ waitingForLoop: true, reason });
  panel.worker.requests.enqueue({ repo, num: 1, sha: head });
  expect(panel.activitySnapshot().reservations).toMatchObject([{ repo, prs: [1] }]);
  expect((await read()).batchProgress?.[0]).toMatchObject({
    blockerPR: 1,
    waitingForLoop: 0,
    reason: expect.stringMatching(/en cola/i),
  });
  db.run(
    "UPDATE batches SET data=json_set(data,'$.state','observing','$.recovery[0].status','observing','$.recovery[0].reason','Esperando decisión manual.')",
  );
  expect((await read()).batchProgress?.[0]).toMatchObject({
    blockerPR: 1,
    blocked: true,
    reason: "Se requiere una decisión manual.",
  });
  panel.worker.controls.change(
    new URLSearchParams({ action: "stop", scope: repo, revision: "0" }),
    [repo],
  );
  expect((await read()).batchProgress?.[0]).toMatchObject({
    eligible: 0,
    blocked: true,
    reason: expect.stringContaining("pausa"),
  });
});

test("batch progress names a pending recovery before metrics sync and distinguishes independent candidates", () => {
  const { panel, csrf } = createTestPanel();
  const repo = panel.batchRepos[0];
  const head = "1".repeat(40);
  const reason = "Falta la aprobación de Loop para el commit y la base actuales.";
  panel.worker.save(
    {
      repo,
      id: "recovery",
      attempt: 1,
      started: Date.now(),
      base_sha: "a".repeat(40),
      state: "recovering",
      items: [{ pr: 451, head_sha: "0".repeat(40), paths: ["src/example.ts"] }],
      recovery: [{ pr: 451, sha: head, status: "queued", reason: "En cola." }],
    },
    "recovering",
  );
  panel.worker.planningNote = (source) =>
    typeof source !== "string" && [451, 452].includes(source.num) && source.sha === head
      ? { status: "eligible", waitingForLoop: true, reason }
      : undefined;
  const progress = () => panel.snapshot(csrf).batchProgress?.[0];
  expect(progress()).toEqual({ repo, eligible: 0, waitingForLoop: 1, blockerPR: 451, reason });
  insertOpenPR(panel, 451, head);
  expect(progress()).toMatchObject({ eligible: 1, waitingForLoop: 1, blockerPR: 451 });
  insertOpenPR(panel, 431, head);
  expect(progress()).toEqual({
    repo,
    eligible: 2,
    waitingForLoop: 1,
    reason: expect.stringMatching(/1 PR espera.*Loop.*#451.*por separado.*#431/),
  });
  insertOpenPR(panel, 452, head);
  expect(progress()).toMatchObject({
    eligible: 3,
    waitingForLoop: 2,
    reason: expect.stringMatching(/2 PRs esperan.*Loop.*#452.*#451.*por separado.*#431/),
  });
  panel.worker.q.db.run("DELETE FROM metrics WHERE num=431");
  expect(progress()).toMatchObject({
    eligible: 2,
    waitingForLoop: 2,
    reason: "2 PRs esperan la aprobación de Loop (#452, #451).",
  });
});

test("batch progress explains a retry before PR sync and a persistent PC wait", () => {
  const { panel, csrf } = createTestPanel();
  const repo = panel.batchRepos[0];
  const head = "1".repeat(40);
  const batch = {
    repo,
    id: "retry",
    attempt: 1,
    started: Date.now(),
    base_sha: "a".repeat(40),
    state: "retryQueued",
    items: [{ pr: 71, head_sha: head, paths: ["src/example.ts"] }],
  };
  panel.worker.save(batch, "retryQueued");
  expect(panel.snapshot(csrf).batchProgress).toMatchObject([
    { repo, blockerPR: 71, eligible: 0, waitingForLoop: 0, reason: expect.stringContaining("CI") },
  ]);
  panel.worker.save(
    {
      ...batch,
      session: "private-session",
      reviewVerdict: "ok",
      pr: 71,
      head,
      pc: { run: 1, attempt: 1, checkIds: [2] },
    },
    "waiting",
    pcWait,
  );
  const progress = panel.snapshot(csrf).batchProgress;
  expect(progress?.[0].reason).toMatch(/CI en la PC.*#71.*ART/);
  expect(JSON.stringify(progress)).not.toContain("private-session");
});

test("a passive PR remains visible without reserving other PRs or masking another project owner", () => {
  const { panel, csrf } = createTestPanel();
  const repo = panel.batchRepos[0];
  const sha = "a".repeat(40);
  const batch = (pr: number) => ({
    id: "batch-" + pr,
    repo,
    state: "observing",
    started: Date.now(),
    attempt: 1,
    base_sha: "b".repeat(40),
    items: [{ pr, head_sha: sha, paths: ["src/example.ts"] }],
  });
  // The older project owner predates the current GitHub inventory.
  panel.worker.save(batch(500), "observing");
  const reason = "No se pudo confirmar la resolución de Astra. Revisar manualmente.";
  panel.worker.save(
    {
      ...batch(525),
      astra: { interrupted: true },
      recovery: [{ pr: 525, sha, status: "observing", reason }],
    },
    "observing",
    reason,
  );
  insertOpenPR(panel, 525, sha);
  insertOpenPR(panel, 526, sha);
  const busy = panel.snapshot(csrf);
  expect(busy.turns[0]).toMatchObject({ status: "waiting", eligible: 1, batchId: "batch-500" });
  expect(busy.batchProgress?.[0]).toMatchObject({ blockerPR: 500, blocked: true });
  expect(panel.activitySnapshot().reservations.map((b) => b.prs)).toEqual([[500]]);
  panel.worker.save(batch(500), "discarded");
  const open = panel.snapshot(csrf);
  expect(open.turns[0]).toMatchObject({ status: "pending", eligible: 1 });
  expect(open.batchProgress?.[0]?.blockerPR).toBeUndefined();
  expect(open.rows.find((r) => r.num === 526)?.processing?.reason).not.toContain("batch-5");
  expect(open.rows.find((r) => r.num === 525)?.processing?.status).toBe("manual");
  expect(panel.activitySnapshot().reservations).toEqual([]);
  panel.worker.save(batch(526), "checking");
  const active = panel.activitySnapshot();
  expect(active.batches[0].prs).toEqual([526]);
  expect(active.held).toMatchObject([
    { repo, pr: 525, state: "observing", reason: expect.stringContaining("Astra") },
  ]);
});

test("a split timeout exposes only the source still waiting for repair, without raw text", () => {
  const { panel, csrf } = createTestPanel();
  const repo = panel.batchRepos[0];
  const sha = "a".repeat(40);
  panel.worker.save(
    {
      repo,
      id: "original",
      attempt: 1,
      started: Date.now() - 4 * 3600_000,
      base_sha: "b".repeat(40),
      state: "waiting",
      session: "private-session",
      items: [531, 532].map((pr) => ({ pr, head_sha: sha, paths: ["src/example.ts"] })),
      recovery: [
        {
          pr: 531,
          sha,
          status: "waiting",
          timeoutRepair: true,
          reason: "private-recovery-message",
        },
        { pr: 532, sha, status: "sent", next: "retry", reason: "Enviado" },
      ],
    },
    "waiting",
    "No result after 1h",
    { code: "result_timeout" },
  );
  const live = panel.activitySnapshot();
  expect(live.reservations).toEqual([]);
  expect(live.held).toEqual([
    { repo, pr: 531, state: "waiting", paused: false, reason: expect.stringContaining("Loop") },
  ]);
  expect(JSON.stringify(live)).not.toContain("private-");
  expect(panel.snapshot(csrf).batchProgress).toBeUndefined();
});

test("one live row per project retains concurrent work, scoped waits and events across a disconnect", async () => {
  const script = uiText("activity.js");
  const inventory = {
    prRepos: ["one", "two", "bookmark-save", "stitch-orchestrator", "new-import", "paused"],
    stopped: ["paused"],
    processingCounts: {
      "bookmark-save": { eligible: 2, active: 2 },
      "stitch-orchestrator": { eligible: 0, manual: 1 },
      "new-import": { eligible: 1 },
    },
    loopIntegrations: [
      {
        repo: "bookmark-save",
        prs: [136, 147],
        pr: 178,
        pc: true,
        detail: "Verificando CI combinado",
      },
    ],
    turns: [{ repo: "one", eligible: 7, status: "waiting" }],
    batchProgress: [
      {
        repo: "one",
        eligible: 7,
        waitingForLoop: 3,
        reason: "Revisión pendiente",
        blockerPR: 12,
      },
    ],
  };
  const now = Date.now();
  const snapshot = {
    now,
    worker: { state: "active", updated: new Date(now).toISOString() },
    limit: 4,
    loops: [
      ...Array.from({ length: 6 }, (_, i) => ({
        title: "task " + i,
        repo: "two",
        state: "ACTIVE",
        updated: now,
      })),
      { title: "paused", state: "ACTIVE", paused: true, repo: "one" },
      { title: "queued", state: "CODEX_QUEUED", repo: "one" },
    ],
    running: [{ at: now, description: "stitch-orchestrator · Sincronizar tareas de Loop" }],
    batches: [],
    pc: [],
    releases: [],
    dependencies: [],
    checks: [],
    reservations: [{ repo: "one", prs: [12], state: "recovering" }],
    held: [{ repo: "two", pr: 33, reason: "Falta un cambio" }],
    events: [{ at: now, description: "Fin · Actualizar PRs" }],
  };

  function element(...content: unknown[]) {
    return {
      children: content,
      dataset: { stamp: "" },
      textContent: "",
      open: false,
      isConnected: true,
      closest: () => ({ scrollTop: 0 }),
      setAttribute() {},
      replaceChildren(...children: unknown[]) {
        this.children = children;
      },
      toString(): string {
        return this.children.join(" ");
      },
    };
  }
  const nodes = new Map<string, ReturnType<typeof element>>();
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id)!;
  };
  const rows = new Map(
    inventory.prRepos.map((repo) => [repo, { primary: element(), more: element() }]),
  );
  const board = { rows };
  let response = Response.json(snapshot);
  let capacity = {};
  const poll = new Function(
    "$",
    "document",
    "data",
    "activityBoard",
    "el",
    "div",
    "span",
    "icon",
    "stages",
    "overview",
    "renderCapacity",
    "fetchDashboard",
    "modelName",
    script.slice(0, script.indexOf("  void pollActivity();")) + "\nreturn pollActivity; }",
  )(
    get,
    { querySelectorAll: () => [] },
    inventory,
    board,
    element,
    element,
    element,
    String,
    {},
    () => true,
    (value: object) => {
      capacity = value;
    },
    async () => response,
    () => "Sonnet",
  );
  get("detail").open = true;
  await poll();
  expect(capacity).toEqual({ used: 0, limit: 4, reserved: 0 });
  expect(get("live-brief").textContent).toContain("7 operaciones en curso");
  const row = (name: string) =>
    String(rows.get(name)?.primary) + " " + String(rows.get(name)?.more);
  expect(row("one")).toContain("#12 · Revisión pendiente");
  expect(row("one")).toContain("Espera a Codex");
  expect(row("one")).toContain("En pausa");
  expect(row("two")).toContain("task 5");
  expect(String(rows.get("two")?.primary)).toContain("task 0");
  expect(String(rows.get("two")?.more)).toContain("task 0");
  expect(String(rows.get("two")?.more)).toContain("task 5");
  expect(row("two")).toContain("Espera del PR #33");
  expect(row("two")).toContain("Falta un cambio");
  expect(row("two")).toContain("Sin reservar proyecto");
  expect(row("bookmark-save")).toContain("#136, #147 → #178");
  expect(row("bookmark-save")).toContain("Verificando CI combinado");
  expect(row("stitch-orchestrator")).toContain("Sincronizar tareas");
  expect(row("new-import")).toContain("1 PR elegible");
  expect(row("paused")).toContain("En pausa");
  expect(String(get("live-log"))).toContain("Actualizar PRs");
  response = Response.json({
    ...snapshot,
    running: [{ at: now, description: "Actualizar proyectos" }],
  });
  await poll();
  expect(get("worker-operations").textContent).toBe("1");
  expect(get("worker-operations").children).toHaveLength(0);
  expect(String(get("live-log"))).toContain("Actualizar proyectos");
  const before = row("two");
  response = new Response("", { status: 503 });
  await poll();
  expect(get("live-status").textContent).toContain("Sin conexión · Última lectura");
  expect(row("two")).toBe(before);
  response = Response.json({
    ...snapshot,
    usage: { active: [{ repo: "two", stage: "Revisión de Codex", pr: 42 }], reserved: ["one"] },
    batches: [{ repo: "one", prs: [123], state: "awaiting", started: now }],
    running: [],
    held: [],
    reservations: [],
    loops: [],
    events: [],
  });
  await poll();
  expect(capacity).toEqual({ used: 1, limit: 4, reserved: 1 });
  expect(row("one")).toContain("Falta confirmar la ejecución");
  expect(row("one")).not.toContain("En revisión");
  expect(row("two")).toContain("Revisión de Codex");
  expect(row("two")).toContain("PR #42");
  expect(row("two")).not.toContain("task 5");
  expect(row("bookmark-save")).not.toContain("#178");
  expect(get("live-status").textContent).not.toContain("Sin conexión");
  const tasks = [
    { repo: "two", stage: "2 tareas de Stitch", tasks: 2, pr: 42 },
    { repo: "new-import", stage: "Tarea de Stitch", tasks: 1 },
  ];
  const loops = [
    snapshot.loops[0],
    snapshot.loops[1],
    { ...snapshot.loops[2], repo: "new-import" },
  ];
  for (const usage of [
    { active: [], background: tasks, reserved: [] },
    { active: tasks, reserved: [] },
  ]) {
    response = Response.json({ ...snapshot, usage, loops });
    await poll();
    expect(capacity).toEqual({ used: 0, limit: 4, reserved: 0 });
    expect(row("two")).toContain("task 1");
    expect(row("new-import")).toContain("task 2");
  }
  response = Response.json({
    ...snapshot,
    usage: { active: [{ repo: "one", stage: "CI", pr: 463 }], background: tasks, reserved: [] },
    loops,
  });
  await poll();
  expect(capacity).toEqual({ used: 1, limit: 4, reserved: 0 });
  expect(row("one")).toContain("PR #463");
  response = Response.json({
    ...snapshot,
    usage: {
      active: [{ repo: "two", stage: "Tarea de Stitch", tasks: 1, reviewPR: 88 }],
      reserved: [],
    },
    loops: [snapshot.loops[0]],
    running: [],
    reservations: [],
    held: [],
  });
  await poll();
  expect(capacity).toEqual({ used: 1, limit: 4, reserved: 0 });
  expect(row("two")).toContain("task 0");
  expect(row("two")).toContain("Revisión de Codex");
  expect(row("two")).toContain("PR #88");
  expect(get("live-brief").textContent).toContain("2 operaciones en curso");
  expect(get("live-brief").textContent).toContain("1/4 turnos");
  expect(get("live-summary").textContent).toContain("2 en curso");
  expect(get("live-summary").textContent).toContain("1/4 turnos");
});

test("live activity uses keyed in-place updates, announces only state transitions, and shows a paused banner in scrolled logs", async () => {
  const { panel, cookie } = createTestPanel();
  const pageRes = await panel.handle(
    new Request("http://127.0.0.1/dashboard", { headers: { cookie } }),
  );
  const html = await pageRes.text();
  expect(html).toContain('<span id="live-status">Conectando…</span>');
  expect(html).not.toContain('id="live-status" role="status"');
  expect(html).toContain('id="live-toggle"');
  expect(html).toContain('aria-controls="live-body"');
  expect(html).toContain('id="live-summary"');
  expect(html).toContain('id="live-body"');
  expect(html.indexOf('<h1 id="title">')).toBeGreaterThan(-1);
  expect(html.indexOf('<h2 id="overview-title"')).toBeGreaterThan(html.indexOf('<h1 id="title">'));
  expect(Buffer.byteLength(html, "utf8")).toBeLessThan(60 * 1024);
  const helpDialog = html.match(/<dialog id="help"[\s\S]*?<\/dialog>/)?.[0];
  expect(helpDialog).toBeDefined();
  expect(helpDialog).toContain("PRs compatibles en la misma etapa");
  expect(helpDialog).not.toMatch(/\n[ \t]+/);

  const pageSource = readFileSync(join(import.meta.dir, "page.ts"), "utf8");
  expect(pageSource).not.toContain("compactHtml");
  expect(pageSource).toMatch(/<\/main>\n\$\{help\}\n<dialog id="detail"/);

  const panelCss = readFileSync(join(import.meta.dir, "ui", "panel.css"), "utf8");
  const processingCss = readFileSync(join(import.meta.dir, "ui", "processing.css"), "utf8");
  expect(panelCss).toContain(
    ".board-head .text-link,\n  .board-head [data-log] {\n    min-height: 44px;",
  );
  expect(processingCss).toContain(
    "#live-compact a,\n  #live-compact button,\n  #live-log-resume {\n    min-height: 44px;",
  );

  const script = uiText("activity.js");
  const now = Date.UTC(2026, 3, 18, 12, 0, 0);

  let selectedNode: FakeNode | null = null;
  const containsNode = (root: FakeNode, target: FakeNode | null): boolean => {
    if (!target) return false;
    if (root === target) return true;
    return root.children.some((child) => containsNode(child, target));
  };

  class FakeNode {
    nodeType = 1;
    tagName: string;
    className: string;
    id = "";
    type = "";
    hidden = false;
    open = false;
    isConnected = true;
    dataset: Record<string, string> = {};
    children: FakeNode[] = [];
    childNodes: (FakeNode | { nodeType: number; text: string; remove: () => void })[] = [];
    parentNode: FakeNode | null = null;
    onclick: (() => void) | null = null;
    private _text = "";
    private listeners = new Map<string, (() => void)[]>();
    scrollTop = 0;

    constructor(tag: string, className = "", ...content: unknown[]) {
      this.tagName = tag;
      this.className = className;
      this.append(...content);
    }

    get textContent(): string {
      if (this.children.length === 0) return this._text;
      return this.childNodes.map((c) => (c instanceof FakeNode ? c.textContent : c.text)).join("");
    }
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
      this.childNodes = [];
    }

    setAttribute() {}

    append(...items: unknown[]) {
      for (const item of items) {
        if (item instanceof FakeNode) {
          item.remove();
          item.parentNode = this;
          item.isConnected = true;
          this.children.push(item);
          this.childNodes.push(item);
        } else if (item != null) {
          const textNode = {
            nodeType: 3,
            text: String(item),
            remove: () => {
              this.childNodes = this.childNodes.filter((n) => n !== textNode);
            },
          };
          this.childNodes.push(textNode);
          if (this.children.length === 0) this._text += String(item);
        }
      }
    }

    insertBefore(node: FakeNode, ref: FakeNode | null) {
      node.remove();
      node.parentNode = this;
      if (!ref) {
        this.children.push(node);
        this.childNodes.push(node);
      } else {
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        const nIdx = this.childNodes.indexOf(ref);
        if (nIdx >= 0) this.childNodes.splice(nIdx, 0, node);
        else this.childNodes.push(node);
      }
      return node;
    }

    remove() {
      if (!this.parentNode) return;
      if (containsNode(this, selectedNode)) selectedNode = null;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
      this.parentNode = null;
    }

    replaceChildren(...items: unknown[]) {
      for (const c of [...this.children]) {
        c.parentNode = null;
        c.isConnected = false;
      }
      this.children = [];
      this.childNodes = [];
      this._text = "";
      this.append(...items);
    }

    querySelector(selector: string): FakeNode | null {
      for (const c of this.children) {
        if (selector === "strong" && c.tagName === "strong") return c;
        if (selector.startsWith(".") && c.className.split(" ").includes(selector.slice(1)))
          return c;
        const nested = c.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    }

    addEventListener(event: string, fn: () => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
    }

    removeEventListener(event: string, fn: () => void) {
      const list = this.listeners.get(event);
      if (!list) return;
      this.listeners.set(
        event,
        list.filter((item) => item !== fn),
      );
    }

    listenerCount(event: string) {
      return (this.listeners.get(event) ?? []).length;
    }

    dispatch(event: string) {
      for (const fn of [...(this.listeners.get(event) ?? [])]) fn();
    }

    closest(selector: string): FakeNode | null {
      if (selector === ".dialog-body") return dialogBody;
      return null;
    }
  }

  const dialogBody = new FakeNode("div", "dialog-body");
  const nodes = new Map<string, FakeNode>();
  const get = (id: string) => {
    if (!nodes.has(id)) {
      const n = new FakeNode("div");
      n.id = id;
      nodes.set(id, n);
    }
    return nodes.get(id)!;
  };
  const registerTree = (node: FakeNode) => {
    if (node.id) nodes.set(node.id, node);
    for (const c of node.children) registerTree(c);
  };

  const primary = new FakeNode("span", "live-primary", "Consultando actividad…");
  const more = new FakeNode("div", "live-more");
  const rows = new Map([["alpha", { primary, more }]]);
  const logTrigger = new FakeNode("button", "text-link");

  let snapshot = {
    now,
    worker: { state: "active", updated: new Date(now - 5_000).toISOString() },
    limit: 4,
    usage: { active: [{ repo: "alpha", stage: "Verificando CI", pr: 12 }], reserved: [] },
    running: [],
    batches: [
      {
        repo: "alpha",
        prs: [12],
        state: "checking",
        started: new Date(now - 60_000).toISOString(),
      },
    ],
    loops: [] as { repo: string; state: string; title: string; updated: string }[],
    pc: [],
    releases: [],
    reservations: [],
    held: [],
    checks: [],
    dependencies: [],
    events: [{ at: now - 10_000, description: "Sync · Primer evento" }],
  };
  let response = Response.json(snapshot);

  const poll = new Function(
    "$",
    "document",
    "data",
    "activityBoard",
    "el",
    "div",
    "span",
    "icon",
    "stages",
    "overview",
    "renderCapacity",
    "fetchDashboard",
    "modelName",
    "showDetail",
    script.slice(0, script.indexOf("  void pollActivity();")) + "\nreturn pollActivity; }",
  )(
    get,
    { querySelectorAll: (sel: string) => (sel === "[data-log]" ? [logTrigger] : []) },
    {
      prRepos: ["alpha"],
      turns: [],
      projectMap: { items: [] },
      batchResults: { items: [] },
      batchProgress: [],
      stopped: [],
    },
    { rows },
    (tag: string, cls = "", ...c: unknown[]) => new FakeNode(tag, cls, ...c),
    (cls = "", ...c: unknown[]) => new FakeNode("div", cls, ...c),
    (cls = "", ...c: unknown[]) => new FakeNode("span", cls, ...c),
    (name: string) => new FakeNode("svg", "icon", name),
    {},
    () => true,
    () => {},
    async () => response,
    () => "Sonnet",
    (_title: string, ...items: FakeNode[]) => {
      get("detail").open = true;
      dialogBody.replaceChildren(...items);
      for (const item of items) registerTree(item);
    },
  );

  // 1. Initial active poll stays silent on #notice-status and creates keyed node
  await poll();
  expect(get("notice-status").textContent).toBe("");
  const firstLineNode = primary.children[0];
  expect(firstLineNode).toBeDefined();
  expect(firstLineNode.querySelector(".live-time")?.textContent).toBe("Hace 1 min");

  // 2. Subsequent 5-second active polls reuse the exact same DOM node and keep #notice-status silent
  snapshot = {
    ...snapshot,
    now: now + 65_000,
    worker: { state: "active", updated: new Date(now + 60_000).toISOString() },
  };
  response = Response.json(snapshot);
  await poll();
  expect(primary.children[0]).toBe(firstLineNode);
  expect(firstLineNode.querySelector(".live-time")?.textContent).toBe("Hace 2 min");
  expect(get("notice-status").textContent).toBe("");

  // 2b. When an earlier activity disappears, stale nodes are removed before reconciling so
  // the retained row is not moved and its active text selection survives intact
  snapshot = {
    ...snapshot,
    now: now + 70_000,
    loops: [
      {
        repo: "alpha",
        state: "ACTIVE",
        title: "Revisar selección activa",
        updated: new Date(now + 40_000).toISOString(),
      },
    ],
  };
  response = Response.json(snapshot);
  await poll();
  expect(more.children.length).toBe(2);
  const retainedRow = more.children[1];
  const selectedDescription = retainedRow.querySelector(".live-description");
  expect(selectedDescription?.textContent).toBe("Revisar selección activa");
  selectedNode = selectedDescription;

  snapshot = {
    ...snapshot,
    now: now + 105_000,
    worker: { state: "active", updated: new Date(now + 100_000).toISOString() },
    usage: { active: [], reserved: [] },
    batches: [],
  };
  response = Response.json(snapshot);
  await poll();
  expect(more.children.length).toBe(1);
  expect(more.children[0]).toBe(retainedRow);
  expect(selectedNode).toBe(selectedDescription);
  expect(retainedRow.querySelector(".live-time")?.textContent).toBe("Hace 1 min");
  selectedNode = null;

  // 3. Worker state transitions announce politely once via #notice-status
  response = new Response("", { status: 503 });
  await poll();
  expect(get("notice-status").textContent).toBe("Actividad en vivo: sin conexión con el worker.");

  get("notice-status").textContent = "";
  response = new Response("", { status: 503 });
  await poll();
  expect(get("notice-status").textContent).toBe("");

  response = Response.json({
    ...snapshot,
    worker: { state: "paused", updated: snapshot.worker.updated },
  });
  await poll();
  expect(get("notice-status").textContent).toBe("Actividad en vivo: pausa global.");

  response = Response.json(snapshot);
  await poll();
  expect(get("notice-status").textContent).toBe("Actividad en vivo: worker activo.");

  // 4. Scrolled #live-log displays Pausado banner with buffered event count and resumes via Ir al inicio
  logTrigger.onclick?.();
  expect(get("live-log-paused").hidden).toBeTrue();
  expect(get("live-log").textContent).toContain("Primer evento");

  dialogBody.scrollTop = 120;
  dialogBody.dispatch("scroll");
  expect(get("live-log-paused").hidden).toBeFalse();
  expect(get("live-log-paused-text").textContent).toBe("Pausado");

  snapshot = {
    ...snapshot,
    now: now + 70_000,
    events: [
      { at: now + 69_000, description: "Fin · Segundo evento" },
      { at: now + 68_000, description: "Error · Tercer evento" },
      ...snapshot.events,
    ],
  };
  response = Response.json(snapshot);
  await poll();
  expect(get("live-log-paused").hidden).toBeFalse();
  expect(get("live-log-paused-text").textContent).toBe("Pausado · 2 eventos nuevos");
  expect(get("live-log").textContent).not.toContain("Segundo evento");

  get("live-log-resume").onclick?.();
  expect(dialogBody.scrollTop).toBe(0);
  expect(get("live-log-paused").hidden).toBeTrue();
  expect(get("live-log").textContent).toContain("Segundo evento");
  expect(get("live-log").textContent).toContain("Tercer evento");

  // 5. Reopening the log multiple times keeps only a single scroll listener and cleans up on close
  const firstLog = get("live-log");
  logTrigger.onclick?.();
  const secondLog = get("live-log");
  logTrigger.onclick?.();
  const thirdLog = get("live-log");
  expect(firstLog.isConnected).toBeFalse();
  expect(secondLog.isConnected).toBeFalse();
  expect(thirdLog.isConnected).toBeTrue();
  expect(dialogBody.listenerCount("scroll")).toBe(1);

  dialogBody.scrollTop = 80;
  dialogBody.dispatch("scroll");
  expect(get("live-log-paused").hidden).toBeFalse();

  get("detail").open = false;
  get("detail").dispatch("close");
  expect(dialogBody.listenerCount("scroll")).toBe(0);

  logTrigger.onclick?.();
  expect(dialogBody.listenerCount("scroll")).toBe(1);
});

test("live activity bar collapses and expands while preserving the chosen state across periodic polls", async () => {
  const script = uiText("activity.js");
  const now = Date.UTC(2026, 3, 18, 12, 0, 0);

  class ToggleNode {
    nodeType = 1;
    tagName: string;
    className: string;
    id = "";
    hidden = false;
    open = false;
    isConnected = true;
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    children: ToggleNode[] = [];
    childNodes: (ToggleNode | { nodeType: number; text: string; remove: () => void })[] = [];
    parentNode: ToggleNode | null = null;
    onclick: (() => void) | null = null;
    private _text = "";

    constructor(tag: string, className = "", ...content: unknown[]) {
      this.tagName = tag;
      this.className = className;
      this.append(...content);
    }

    get textContent(): string {
      if (this.children.length === 0) return this._text;
      return this.childNodes
        .map((c) => (c instanceof ToggleNode ? c.textContent : c.text))
        .join("");
    }
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
      this.childNodes = [];
    }

    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }

    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    }

    append(...items: unknown[]) {
      for (const item of items) {
        if (item instanceof ToggleNode) {
          item.remove();
          item.parentNode = this;
          this.children.push(item);
          this.childNodes.push(item);
        } else if (item != null) {
          const textNode = {
            nodeType: 3,
            text: String(item),
            remove: () => {
              this.childNodes = this.childNodes.filter((n) => n !== textNode);
            },
          };
          this.childNodes.push(textNode);
          if (this.children.length === 0) this._text += String(item);
        }
      }
    }

    insertBefore(node: ToggleNode, ref: ToggleNode | null) {
      node.remove();
      node.parentNode = this;
      if (!ref) {
        this.children.push(node);
        this.childNodes.push(node);
      } else {
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        const nIdx = this.childNodes.indexOf(ref);
        if (nIdx >= 0) this.childNodes.splice(nIdx, 0, node);
        else this.childNodes.push(node);
      }
      return node;
    }

    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
      this.parentNode = null;
    }

    replaceChildren(...items: unknown[]) {
      for (const c of [...this.children]) c.parentNode = null;
      this.children = [];
      this.childNodes = [];
      this._text = "";
      this.append(...items);
    }

    querySelector(selector: string): ToggleNode | null {
      for (const c of this.children) {
        if (selector === "strong" && c.tagName === "strong") return c;
        if (selector.startsWith(".") && c.className.split(" ").includes(selector.slice(1)))
          return c;
        const nested = c.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    }

    closest() {
      return null;
    }
  }

  const nodes = new Map<string, ToggleNode>();
  const get = (id: string) => {
    if (!nodes.has(id)) {
      const n = new ToggleNode("div");
      n.id = id;
      nodes.set(id, n);
    }
    return nodes.get(id)!;
  };
  const primary = new ToggleNode("span", "live-primary", "Consultando actividad…");
  const more = new ToggleNode("div", "live-more");
  const board: {
    rows: Map<string, { primary: ToggleNode; more: ToggleNode }>;
    refresh?: () => void;
  } = {
    rows: new Map([["alpha", { primary, more }]]),
  };

  let snapshot = {
    now,
    worker: { state: "active", updated: new Date(now - 10_000).toISOString() },
    limit: 4,
    usage: { active: [{ repo: "alpha", stage: "Verificando CI", pr: 12 }], reserved: [] },
    running: [],
    batches: [
      {
        repo: "alpha",
        prs: [12],
        state: "checking",
        started: new Date(now - 60_000).toISOString(),
      },
    ],
    loops: [],
    pc: [],
    releases: [],
    reservations: [],
    held: [] as { repo: string; pr: number; reason: string }[],
    checks: [],
    dependencies: [],
    events: [],
  };
  let response = Response.json(snapshot);

  const poll = new Function(
    "$",
    "document",
    "data",
    "activityBoard",
    "el",
    "div",
    "span",
    "icon",
    "stages",
    "overview",
    "renderCapacity",
    "fetchDashboard",
    "modelName",
    "showDetail",
    script.slice(0, script.indexOf("  void pollActivity();")) + "\nreturn pollActivity; }",
  )(
    get,
    { querySelectorAll: () => [] },
    {
      prRepos: ["alpha"],
      turns: [],
      projectMap: { items: [] },
      batchResults: { items: [] },
      batchProgress: [],
      stopped: [],
    },
    board,
    (tag: string, cls = "", ...c: unknown[]) => new ToggleNode(tag, cls, ...c),
    (cls = "", ...c: unknown[]) => new ToggleNode("div", cls, ...c),
    (cls = "", ...c: unknown[]) => new ToggleNode("span", cls, ...c),
    (name: string) => new ToggleNode("svg", "icon", name),
    {},
    () => true,
    () => {},
    async () => response,
    () => "Sonnet",
    () => {},
  );

  // Initial state: expanded
  await poll();
  expect(get("live-work").getAttribute("data-collapsed")).toBe("false");
  expect(get("live-body").hidden).toBeFalse();
  expect(get("live-summary").hidden).toBeTrue();
  expect(get("live-toggle").getAttribute("aria-expanded")).toBe("true");
  expect(get("live-toggle-label").textContent).toBe("Ocultar detalle");
  const initialLineNode = primary.children[0];
  expect(initialLineNode).toBeDefined();

  // Transition 1: collapse via #live-toggle
  expect(typeof get("live-toggle").onclick).toBe("function");
  get("live-toggle").onclick?.();
  expect(get("live-work").getAttribute("data-collapsed")).toBe("true");
  expect(get("live-body").hidden).toBeTrue();
  expect(get("live-summary").hidden).toBeFalse();
  expect(get("live-toggle").getAttribute("aria-expanded")).toBe("false");
  expect(get("live-toggle-label").textContent).toBe("Mostrar detalle");
  expect(get("live-summary").textContent).toContain("1 en curso");
  expect(get("live-summary").textContent).toContain("1/4 turnos");

  // Periodic poll while collapsed must preserve collapsed state and refresh summary + keyed rows
  snapshot = {
    ...snapshot,
    now: now + 65_000,
    worker: { state: "active", updated: new Date(now + 5_000).toISOString() },
    held: [{ repo: "alpha", pr: 19, reason: "Espera Loop" }],
  };
  response = Response.json(snapshot);
  await poll();
  expect(get("live-work").getAttribute("data-collapsed")).toBe("true");
  expect(get("live-body").hidden).toBeTrue();
  expect(get("live-summary").hidden).toBeFalse();
  expect(get("live-toggle").getAttribute("aria-expanded")).toBe("false");
  expect(get("live-summary").textContent).toContain("1 en curso");
  expect(get("live-summary").textContent).toContain("1 en espera");
  expect(get("live-summary").textContent).toContain("1/4 turnos");
  expect(get("live-summary").textContent).toContain("Último ciclo hace 1 min");
  expect(primary.children[0]).toBe(initialLineNode);

  // Board refresh while collapsed must also preserve collapsed state
  board.refresh?.();
  expect(get("live-work").getAttribute("data-collapsed")).toBe("true");
  expect(get("live-body").hidden).toBeTrue();
  expect(get("live-toggle").getAttribute("aria-expanded")).toBe("false");

  // Transition 2: expand via #live-toggle
  get("live-toggle").onclick?.();
  expect(get("live-work").getAttribute("data-collapsed")).toBe("false");
  expect(get("live-body").hidden).toBeFalse();
  expect(get("live-summary").hidden).toBeTrue();
  expect(get("live-toggle").getAttribute("aria-expanded")).toBe("true");
  expect(get("live-toggle-label").textContent).toBe("Ocultar detalle");

  // Periodic poll while expanded must preserve expanded state and DOM node identity
  snapshot = {
    ...snapshot,
    now: now + 125_000,
    worker: { state: "active", updated: new Date(now + 120_000).toISOString() },
  };
  response = Response.json(snapshot);
  await poll();
  expect(get("live-work").getAttribute("data-collapsed")).toBe("false");
  expect(get("live-body").hidden).toBeFalse();
  expect(get("live-summary").hidden).toBeTrue();
  expect(get("live-toggle").getAttribute("aria-expanded")).toBe("true");
  expect(primary.children[0]).toBe(initialLineNode);
  expect(initialLineNode.querySelector(".live-time")?.textContent).toBe("Hace 3 min");
});

test("activity.js caches ETags, sends If-None-Match, retains snapshot on 304, and notifies activityBoard listeners", async () => {
  const script = uiText("activity.js");
  function element(_tag = "", className = "", ...children: unknown[]) {
    const attrs = new Map<string, string>();
    const node: any = {
      className,
      children: [...children],
      dataset: {} as Record<string, string>,
      textContent: "",
      title: "",
      hidden: false,
      isConnected: true,
      open: false,
      setAttribute(name: string, value: string) {
        attrs.set(name, String(value));
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
      replaceChildren(...next: unknown[]) {
        node.children = [...next];
      },
      insertBefore(child: unknown, ref: unknown) {
        const idx = node.children.indexOf(ref);
        if (idx === -1) node.children.push(child);
        else node.children.splice(idx, 0, child);
      },
      remove() {},
      closest() {
        return null;
      },
    };
    return node;
  }
  const nodes = new Map<string, ReturnType<typeof element>>();
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id)!;
  };
  const now = Date.now();
  const snapshot = {
    now,
    worker: { state: "active", updated: new Date(now - 5_000).toISOString() },
    limit: 4,
    running: [],
    batches: [],
    loops: [],
    pc: [],
    releases: [],
    reservations: [],
    held: [],
    checks: [],
    dependencies: [],
    events: [],
  };
  const seenIfNoneMatch: Array<string | null> = [];
  let jsonReads = 0;
  let mode: "200" | "304" | "error" = "200";
  let holdFetch = false;
  let releaseFetch: (() => void) | null = null;
  const etag = 'W/"activity-v1"';
  const notifications: Array<{ offline: boolean; hasLast: boolean }> = [];
  const board: any = {
    rows: new Map(),
    poll: null,
    last: null,
    offline: false,
    at: 0,
    listeners: new Set([
      (b: any) => notifications.push({ offline: b.offline, hasLast: Boolean(b.last) }),
    ]),
  };
  const poll = new Function(
    "$",
    "document",
    "data",
    "activityBoard",
    "el",
    "div",
    "span",
    "icon",
    "stages",
    "overview",
    "renderCapacity",
    "fetchDashboard",
    "modelName",
    script.slice(0, script.indexOf("  void pollActivity();")) + "\nreturn pollActivity; }",
  )(
    get,
    { hidden: false, querySelectorAll: () => [] },
    { prRepos: ["app"], turns: [] },
    board,
    element,
    element,
    element,
    String,
    {},
    () => false,
    () => {},
    async (_url: string, init?: RequestInit) => {
      seenIfNoneMatch.push(new Headers(init?.headers).get("if-none-match"));
      if (holdFetch) {
        await new Promise<void>((resolve) => {
          releaseFetch = resolve;
        });
      }
      if (mode === "error") throw Error("network");
      if (mode === "304") return new Response(null, { status: 304, headers: { etag } });
      const res = Response.json(snapshot, { headers: { etag } });
      const origJson = res.json.bind(res);
      res.json = async () => {
        jsonReads++;
        return origJson();
      };
      return res;
    },
    () => "Sonnet",
  );

  expect(board.poll).toBe(poll);

  await poll();
  expect(seenIfNoneMatch).toEqual([null]);
  expect(jsonReads).toBe(1);
  expect(board.last).toEqual(snapshot);
  expect(board.offline).toBe(false);
  expect(notifications).toEqual([{ offline: false, hasLast: true }]);

  mode = "304";
  await poll();
  expect(seenIfNoneMatch).toEqual([null, etag]);
  expect(jsonReads).toBe(1);
  expect(board.offline).toBe(false);
  expect(board.last.worker).toEqual(snapshot.worker);
  expect(notifications).toEqual([
    { offline: false, hasLast: true },
    { offline: false, hasLast: true },
  ]);

  mode = "error";
  await poll();
  expect(board.offline).toBe(true);
  expect(board.last.worker).toEqual(snapshot.worker);
  expect(notifications).toEqual([
    { offline: false, hasLast: true },
    { offline: false, hasLast: true },
    { offline: true, hasLast: true },
  ]);

  // Concurrent calls to board.poll() share and await the same in-flight request.
  mode = "304";
  holdFetch = true;
  let secondSettled = false;
  const first = board.poll();
  const second = board.poll().then(() => {
    secondSettled = true;
  });
  await Bun.sleep(5);
  expect(seenIfNoneMatch).toHaveLength(4);
  expect(secondSettled).toBe(false);
  releaseFetch!();
  await Promise.all([first, second]);
  expect(secondSettled).toBe(true);
  expect(board.offline).toBe(false);
});

test("GET /dashboard/activity returns weak ETag, 304 on unchanged state, and batches pending queries across 20 repos", async () => {
  const manyRepos = Array.from({ length: 20 }, (_, i) => `repo-${String(i + 1).padStart(2, "0")}`);
  const { panel, cookie } = createTestPanel(manyRepos);

  // Seed 1 active batch and 2 pending batches on inactive repos.
  panel.worker.save(
    {
      repo: manyRepos[0],
      id: "act-active-1",
      attempt: 1,
      base_sha: "base",
      started: Date.now(),
      state: "checking",
      items: [{ pr: 1, head_sha: "a".repeat(40), paths: ["src/a.ts"] }],
    },
    "checking",
  );
  panel.worker.save(
    {
      repo: manyRepos[1],
      id: "act-pending-1",
      attempt: 1,
      base_sha: "base",
      started: Date.now(),
      state: "retryQueued",
      items: [{ pr: 2, head_sha: "b".repeat(40), paths: ["src/b.ts"] }],
    },
    "retryQueued",
  );
  panel.worker.save(
    {
      repo: manyRepos[2],
      id: "act-pending-2",
      attempt: 1,
      base_sha: "base",
      started: Date.now(),
      state: "requeued",
      items: [{ pr: 3, head_sha: "c".repeat(40), paths: ["src/c.ts"] }],
    },
    "requeued",
  );

  let perRepoPendingCalls = 0;
  let batchedPendingCalls = 0;
  const origFindPending = panel.worker.findPending.bind(panel.worker);
  const origFindPendingForRepos = panel.worker.findPendingForRepos.bind(panel.worker);
  panel.worker.findPending = (r) => {
    perRepoPendingCalls++;
    return origFindPending(r);
  };
  panel.worker.findPendingForRepos = (rs) => {
    batchedPendingCalls++;
    return origFindPendingForRepos(rs);
  };

  const getActivity = (ifNoneMatch?: string) =>
    panel.handle(
      new Request("https://stitch.example/dashboard/activity", {
        headers: {
          cookie,
          ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}),
        },
      }),
    );

  const first = await getActivity();
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("private, no-cache");
  const etag = first.headers.get("etag");
  expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
  expect(perRepoPendingCalls).toBe(0);
  expect(batchedPendingCalls).toBe(1);
  const body = await first.json();
  expect(body.reservations.map((r: { repo: string }) => r.repo).sort()).toEqual([
    manyRepos[1],
    manyRepos[2],
  ]);

  // Wait > 2ms so Date.now() advances; matching If-None-Match must still return 304 with 0 B body.
  await Bun.sleep(5);
  const second = await getActivity(etag!);
  expect(second.status).toBe(304);
  expect(second.headers.get("cache-control")).toBe("private, no-cache");
  expect(second.headers.get("etag")).toBe(etag);
  expect(await second.text()).toBe("");
  expect(perRepoPendingCalls).toBe(0);

  // Recording a new worker event changes the ETag and returns 200.
  panel.worker.activity.record("Inicio · prueba");
  const third = await getActivity(etag!);
  expect(third.status).toBe(200);
  expect(third.headers.get("etag")).not.toBe(etag);
  expect(perRepoPendingCalls).toBe(0);
});

test("mobile stylesheets enforce 44px touch targets via shared --touch-min token", () => {
  const panelCss = readFileSync(join(import.meta.dir, "ui", "panel.css"), "utf8");
  const processingCss = readFileSync(join(import.meta.dir, "ui", "processing.css"), "utf8");
  const loopsCss = readFileSync(join(import.meta.dir, "ui", "loops.css"), "utf8");

  expect(panelCss).toContain(
    "@media (max-width: 760px), (pointer: coarse) {\n  :root {\n    --touch-min: 44px;\n  }",
  );
  expect(panelCss).toContain("min-height: var(--touch-min);");
  expect(panelCss).toContain("min-width: var(--touch-min);");
  expect(panelCss).not.toContain("min-height: 27px;");
  expect(panelCss).not.toMatch(/\.actions \.btn\s*\{[^}]*height:\s*38px/);
  expect(panelCss).not.toContain("min-width: 26px;");

  expect(processingCss).toContain("min-height: var(--touch-min);");
  expect(processingCss).toContain("min-width: var(--touch-min);");
  expect(processingCss).not.toContain("height: 32px;");

  expect(loopsCss).toContain("min-height: var(--touch-min);");
  expect(loopsCss).toContain("min-width: var(--touch-min);");
  expect(loopsCss).toContain(".loop-row input::before");
});

test("mobile touch-target audit requires 44px in both dimensions and verifies required selectors at 390px and 360px", () => {
  const scriptPath = join(import.meta.dir, "..", "tools", "check-mobile-touch-targets.py");
  const harness = `
import importlib.util
import io
import json
import sys
import types
from contextlib import redirect_stderr, redirect_stdout

script_path = sys.argv[1]

class FakePage:
    def __init__(self, viewport, scenario):
        self.vp = viewport
        self.scenario = scenario
        self.view = ""
        self.checked_selectors = []

    def goto(self, url, wait_until=None):
        self.view = url.split("#", 1)[1] if "#" in url else ""

    def wait_for_timeout(self, ms):
        pass

    def evaluate(self, script, min_px):
        small = []
        target = self.scenario.get("undersized_audit")
        if target and target["vp"] == self.vp["width"] and target["view"] == self.view:
            w, h = target["w"], target["h"]
            if w < min_px or h < min_px:
                small.append({"tag": "button", "id": "#tiny", "cls": "", "text": "Tiny", "w": w, "h": h})
        return {
            "scrollWidth": self.vp["width"],
            "clientWidth": self.vp["width"],
            "overflow": False,
            "small": small,
            "smallFonts": [],
        }

    def eval_on_selector_all(self, sel, script, min_px):
        self.checked_selectors.append((self.vp["width"], self.view, sel))
        missing = self.scenario.get("missing_required")
        if missing and missing["vp"] == self.vp["width"] and missing["view"] == self.view and missing["sel"] == sel:
            return []
        undersized = self.scenario.get("undersized_required")
        if undersized and undersized["vp"] == self.vp["width"] and undersized["view"] == self.view and undersized["sel"] == sel:
            w, h = undersized["w"], undersized["h"]
            return [{"w": w, "h": h, "ok": w >= min_px and h >= min_px}]
        return [{"w": 44.0, "h": 44.0, "ok": 44.0 >= min_px and 44.0 >= min_px}]

class FakeContext:
    def __init__(self, viewport, scenario, pages):
        self.vp = viewport
        self.scenario = scenario
        self.pages = pages

    def new_page(self):
        page = FakePage(self.vp, self.scenario)
        self.pages.append(page)
        return page

    def close(self):
        pass

class FakeBrowser:
    def __init__(self, scenario, pages):
        self.scenario = scenario
        self.pages = pages

    def new_context(self, viewport):
        return FakeContext(viewport, self.scenario, self.pages)

    def close(self):
        pass

def run_scenario(scenario):
    pages = []
    pw_mod = types.ModuleType("playwright")
    sync_mod = types.ModuleType("playwright.sync_api")

    class FakePW:
        def __enter__(self):
            class P:
                class chromium:
                    @staticmethod
                    def launch(headless=True):
                        return FakeBrowser(scenario, pages)
            return P()

        def __exit__(self, *args):
            return False

    sync_mod.sync_playwright = lambda: FakePW()
    pw_mod.sync_api = sync_mod
    sys.modules["playwright"] = pw_mod
    sys.modules["playwright.sync_api"] = sync_mod

    spec = importlib.util.spec_from_file_location("check_mobile_touch_targets", script_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    old_argv = sys.argv
    sys.argv = [script_path, "--url", "http://127.0.0.1:1/dashboard"]
    out = io.StringIO()
    err = io.StringIO()
    try:
        with redirect_stdout(out), redirect_stderr(err):
            code = mod.main()
    finally:
        sys.argv = old_argv

    checked_widths = sorted({w for page in pages for (w, _, _) in page.checked_selectors})
    return {
        "min_touch_px": mod.MIN_TOUCH_PX,
        "audit_js": mod.AUDIT_JS,
        "code": code,
        "stderr": err.getvalue(),
        "checked_widths": checked_widths,
    }

results = {
    "baseline": run_scenario({}),
    "undersized_width_390": run_scenario({"undersized_audit": {"vp": 390, "view": "", "w": 43.5, "h": 44.0}}),
    "undersized_height_360": run_scenario({"undersized_audit": {"vp": 360, "view": "tareas", "w": 44.0, "h": 43.5}}),
    "missing_required_390": run_scenario({"missing_required": {"vp": 390, "view": "tareas", "sel": ".task-source"}}),
    "missing_required_360": run_scenario({"missing_required": {"vp": 360, "view": "tareas", "sel": ".task-source"}}),
    "undersized_required_360": run_scenario({"undersized_required": {"vp": 360, "view": "loops", "sel": ".loop-row input", "w": 43.5, "h": 44.0}}),
}
print(json.dumps(results))
`;

  const proc = Bun.spawnSync(["python3", "-B", "-c", harness, scriptPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode).toBe(0);
  const results = JSON.parse(proc.stdout.toString());

  expect(results.baseline.min_touch_px).toBe(44);
  expect(results.baseline.code).toBe(0);
  expect(results.baseline.checked_widths).toEqual([360, 390]);

  expect(results.undersized_width_390.code).toBe(1);
  expect(results.undersized_width_390.stderr).toContain("390x844");

  expect(results.undersized_height_360.code).toBe(1);
  expect(results.undersized_height_360.stderr).toContain("360x844");

  expect(results.missing_required_390.code).toBe(1);
  expect(results.missing_required_390.stderr).toContain("390x844");
  expect(results.missing_required_390.stderr).toContain(".task-source");

  expect(results.missing_required_360.code).toBe(1);
  expect(results.missing_required_360.stderr).toContain("360x844");
  expect(results.missing_required_360.stderr).toContain(".task-source");

  expect(results.undersized_required_360.code).toBe(1);
  expect(results.undersized_required_360.stderr).toContain("360x844");
  expect(results.undersized_required_360.stderr).toContain(".loop-row input");

  // Also execute the actual AUDIT_JS in JS with a minimal DOM mock to confirm 43.5px fails and 44px passes.
  const auditFn = new Function("window", "document", `return (${results.baseline.audit_js});`);
  const runAuditJs = (width: number, height: number) => {
    const fakeEl = {
      tagName: "BUTTON",
      id: "btn",
      className: "action",
      innerText: "Guardar",
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width, height }),
      closest: () => null,
    };
    const fakeWindow = {
      getComputedStyle: () => ({
        display: "inline-flex",
        visibility: "visible",
        opacity: "1",
        fontSize: "16px",
      }),
    };
    const fakeDocument = {
      querySelectorAll: (sel: string) => (sel === ".search input" ? [] : [fakeEl]),
      documentElement: { scrollWidth: 360, clientWidth: 360 },
    };
    return auditFn(fakeWindow, fakeDocument)(results.baseline.min_touch_px) as {
      small: Array<{ w: number; h: number }>;
    };
  };

  expect(runAuditJs(43.5, 44).small).toHaveLength(1);
  expect(runAuditJs(44, 43.5).small).toHaveLength(1);
  expect(runAuditJs(44, 44).small).toHaveLength(0);
});

function extractMediaBlocks(css: string, query: string): string[] {
  const blocks: string[] = [];
  const token = `@media ${query}`;
  let index = css.indexOf(token);
  while (index !== -1) {
    const open = css.indexOf("{", index + token.length);
    if (open === -1) break;
    let depth = 1;
    let i = open + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
      i++;
    }
    blocks.push(css.slice(open + 1, i - 1));
    index = css.indexOf(token, i);
  }
  return blocks;
}

test("project cards use a two-column grid on tablets and scope the horizontal strip to phones", () => {
  const css = uiText("panel.css");
  const tabletCss = extractMediaBlocks(css, "(max-width: 900px)").join("\n");
  const phoneCss = extractMediaBlocks(css, "(max-width: 690px)").join("\n");

  expect(css).toMatch(
    /\.project-cards\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/,
  );
  expect(css).toMatch(/\.project-cards\s*>\s*:only-child\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);

  // Tablet (691px-900px): 2-column grid without horizontal flex strip.
  expect(tabletCss).toMatch(
    /\.project-cards\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)[^}]*gap:\s*8px/,
  );
  expect(tabletCss).not.toMatch(/\.project-cards\s*\{[^}]*display:\s*flex/);
  expect(tabletCss).not.toMatch(/\.project-cards\s*\{[^}]*overflow-x:\s*auto/);
  expect(tabletCss).not.toContain("flex: 0 0 47%");
  expect(tabletCss).toMatch(/#overview\s+\.board-sub\s*\{[^}]*flex-wrap:\s*wrap/);

  // Phone (<= 690px): horizontal snap-scrolling strip with subtle right-edge fade mask.
  expect(phoneCss).toMatch(
    /\.project-cards\s*\{[^}]*display:\s*flex[^}]*overflow-x:\s*auto[^}]*scroll-snap-type:\s*x\s+mandatory[^}]*scrollbar-width:\s*thin[^}]*padding-bottom:\s*4px/,
  );
  expect(phoneCss).toMatch(
    /\.project-cards:has\(>\s*:nth-child\(2\)\)\s*\{[^}]*mask-image:\s*linear-gradient\(/,
  );
  expect(phoneCss).toMatch(
    /\.project-cards\s*>\s*\*\s*\{[^}]*flex:\s*0\s+0\s+89%[^}]*scroll-snap-align:\s*start/,
  );
  expect(phoneCss).toMatch(/\.project-cards\s*>\s*:only-child\s*\{[^}]*flex-basis:\s*100%/);
});
