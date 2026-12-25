import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dashboard } from "./dashboard";
import { dashboardUI } from "./dashboard-ui";
import { statusResponse } from "./health";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import {
  createDashboardAssets,
  dashboardAssets,
  dashboardCssFiles,
  dashboardJsFiles,
} from "./ui/frame";
import { Worker } from "./worker";

function createTestPanel() {
  const queue = new Queue();
  const panel = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["nihongo-renshuu"],
    ["nihongo-renshuu"],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const sid = "a".repeat(64);
  const csrf = "b".repeat(64);
  panel.sessions.set(sid, { csrf, expires: Date.now() + 60_000 });
  return { panel, cookie: "__Host-stitch=" + sid, csrf };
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

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");

    const html = await res.text();
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(60 * 1024);

    // No inline <style>, no inline style="..." attributes, and no inline executable <script>.
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle="/i);
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
    expect(scriptTags.length).toBe(2);
    expect(scriptTags[0]).toContain('id="dashboard-data"');
    expect(scriptTags[0]).toContain('type="application/json"');
    expect(scriptTags[1]).toContain(`src="${dashboardAssets.dashboardJs.path}"`);

    const cssMatch = html.match(
      /<link rel="stylesheet" href="(\/assets\/dashboard\.[a-f0-9]+\.css)">/,
    );
    const jsMatch = html.match(
      /<script src="(\/assets\/dashboard\.[a-f0-9]+\.js)" defer><\/script>/,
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

    for (const [assetPath, expectedType] of [
      [dashboardAssets.commonCss.path, "text/css; charset=utf-8"],
      [dashboardAssets.dashboardCss.path, "text/css; charset=utf-8"],
      [dashboardAssets.dashboardJs.path, "text/javascript; charset=utf-8"],
    ]) {
      const assetRes = await fetch(new URL(assetPath, uiServer.url));
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe(expectedType);
      expect(assetRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await assetRes.text()).length).toBeGreaterThan(0);
    }

    // Unauthenticated login gate page also links versioned common CSS with strict CSP and no inline styles.
    const loginRes = await fetch(new URL("/dashboard", uiServer.url));
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("cache-control")).toBe("private, no-store");
    const loginCsp = loginRes.headers.get("content-security-policy") ?? "";
    expect(loginCsp).toContain("style-src 'self'");
    expect(loginCsp).toContain("script-src 'self'");
    expect(loginCsp).not.toContain("'unsafe-inline'");
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain(`<link rel="stylesheet" href="${dashboardAssets.commonCss.path}">`);
    expect(loginHtml).not.toMatch(/<style\b/i);
    expect(loginHtml).not.toMatch(/\sstyle="/i);
  } finally {
    uiServer.stop(true);
    workerServer.stop(true);
  }
});

test("versioned assets linked by standalone stitch-ui resolve identically when routed to stitch-worker", async () => {
  const { panel, cookie } = createTestPanel();
  const workerServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/dashboard")
        ? panel.handle(req)
        : statusResponse(req, Date.now(), { configured: true }),
  });
  const uiServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: dashboardUI(workerServer.url.origin),
  });

  try {
    const pageRes = await fetch(new URL("/dashboard", uiServer.url), { headers: { cookie } });
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    const cssPath = html.match(/<link rel="stylesheet" href="(\/assets\/[^"]+)">/)?.[1];
    const jsPath = html.match(/<script src="(\/assets\/[^"]+)" defer><\/script>/)?.[1];
    expect(cssPath).toBe(dashboardAssets.dashboardCss.path);
    expect(jsPath).toBe(dashboardAssets.dashboardJs.path);

    for (const [assetPath, expectedType] of [
      [cssPath!, "text/css; charset=utf-8"],
      [jsPath!, "text/javascript; charset=utf-8"],
    ]) {
      const [workerRes, uiRes] = await Promise.all([
        fetch(new URL(assetPath, workerServer.url)),
        fetch(new URL(assetPath, uiServer.url)),
      ]);
      expect(workerRes.status).toBe(200);
      expect(uiRes.status).toBe(200);
      expect(workerRes.headers.get("content-type")).toBe(expectedType);
      expect(workerRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(workerRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await workerRes.text()).toBe(await uiRes.text());
    }
  } finally {
    uiServer.stop(true);
    workerServer.stop(true);
  }
});

test("editing any UI CSS or JS file rotates the versioned asset URL on rebuild/restart", () => {
  expect(dashboardCssFiles.length + dashboardJsFiles.length).toBe(15);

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
