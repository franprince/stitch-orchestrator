import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { dashboardUI } from "./dashboard-ui";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { dashboardAssets, uiText } from "./ui/frame";
import { Worker } from "./worker";

const origin = "http://worker:3180";
const session = "a".repeat(64);
const token = "b".repeat(64);
const cookie = "__Host-stitch=" + session;
const request = (path = "/dashboard", method = "GET") =>
  new Request("https://stitch.franprince.dev" + path, {
    method,
    headers: {
      cookie: "other=test; " + cookie + "; __Host-stitch-oauth=unused",
      "x-forwarded-host": "untrusted.example",
    },
  });

function authenticatedDashboard() {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [],
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  panel.sessions.set(session, { csrf: token, expires: Date.now() + 60_000 });
  const render = dashboardUI(origin, async (url, options) => {
    expect(url.href).toBe(origin + "/dashboard/data");
    expect(options.redirect).toBe("error");
    expect(options.headers).toEqual({ cookie, accept: "application/json" });
    return panel.handle(new Request(url, options));
  });
  return { panel, render };
}

test("standalone UI uses only the worker session and matches the authenticated page", async () => {
  const { panel, render } = authenticatedDashboard();
  const response = await render(request("/dashboard?repo=ignored"));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  expect(response.headers.has("set-cookie")).toBeFalse();
  const html = await response.text();
  const csp = response.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("style-src 'self'");
  expect(csp).not.toContain("script-src 'self'");
  expect(csp).not.toContain("'unsafe-inline'");
  expect(html).toContain(
    `<link rel="stylesheet" href="${dashboardAssets.dashboardCss.queryPath}">`,
  );
  const nonce = html.match(
    new RegExp(
      `<script src="${dashboardAssets.dashboardJs.queryPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" nonce="([a-f0-9]{64})" defer><\\/script>`,
    ),
  )?.[1];
  expect(nonce).toBeDefined();
  expect(csp).toContain("script-src 'nonce-" + nonce + "'");
  expect(html).toContain('name="csrf" value="' + token + '"');
  const directRes = await panel.handle(request());
  const direct = await directRes.text();
  expect(direct).not.toContain('nonce="' + nonce + '"');
  const directNonce = direct.match(/nonce="([a-f0-9]{64})"/)?.[1];
  expect(directNonce).toBeDefined();
  expect(directRes.headers.get("content-security-policy")).toContain(
    "script-src 'nonce-" + directNonce + "'",
  );
  const normalize = (s: string) =>
    s
      .replace(dashboardAssets.dashboardCss.queryPath, dashboardAssets.dashboardCss.path)
      .replace(dashboardAssets.dashboardJs.queryPath, dashboardAssets.dashboardJs.path)
      .replace(/nonce="[a-f0-9]+"/, 'nonce=""');
  expect(normalize(html) === normalize(direct)).toBeTrue();
  const cssRes = await render(request(dashboardAssets.dashboardCss.queryPath));
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(cssRes.headers.get("content-type")).toContain("text/css");
  const jsRes = await render(request(dashboardAssets.dashboardJs.queryPath));
  expect(jsRes.status).toBe(200);
  expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(jsRes.headers.get("content-type")).toContain("text/javascript");
  panel.sessions.clear();
  const expired = await (await render(request())).text();
  expect(expired).toContain("/dashboard/login");
  expect(expired).not.toContain(token);
});

test("UI owns no API, action, OAuth or worker health routes", async () => {
  let calls = 0;
  const render = dashboardUI(origin, async () => {
    calls++;
    throw Error("unexpected");
  });
  for (const path of [
    "/",
    "/dashboard/data",
    "/dashboard/callback",
    "/dashboard/login",
    "/dashboard/prs",
  ])
    expect((await render(request(path))).status).toBe(404);
  expect((await render(request("/dashboard/logout", "POST"))).status).toBe(405);
  expect(await (await render(new Request(origin + "/dashboard"))).text()).toContain(
    "/dashboard/login",
  );
  expect(calls).toBe(0);
});

test("UI health requires a reachable worker that enforces login without forwarding cookies", async () => {
  for (const status of [401, 200, 503]) {
    const render = dashboardUI(origin, async (url, options) => {
      expect(url.pathname).toBe("/dashboard/data");
      expect(options.headers).toBeUndefined();
      return new Response(null, { status });
    });
    const response = await render(request("/health"));
    expect(response.status).toBe(status === 401 ? 200 : 503);
  }
});

test("invalid origins, missing snapshots and unsafe form values fail closed", async () => {
  for (const bad of ["file:///tmp", "https://a:b@example.org", "http://worker/unexpected"])
    expect(() => dashboardUI(bad)).toThrow();
  for (const read of [
    async () => {
      throw Error("private detail");
    },
    async () => new Response("private detail", { status: 503 }),
    async () => new Response("private detail"),
    async () => Response.json({ csrf: token }),
    async () =>
      Response.json({
        csrf: '"><script>private detail</script>',
        prRepos: [],
        rows: [],
        currentBatches: [],
        worker: {},
        quota: {},
      }),
  ]) {
    const response = await dashboardUI(origin, read)(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private detail");
  }
});

test("bundled dashboard UI separates HTTP 400 validation errors from HTTP 409 stale locks and normalizes leading zeros", async () => {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    ["demo"],
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  panel.sessions.set(session, { csrf: token, expires: Date.now() + 60_000 });
  const render = dashboardUI(origin, async (url, options) =>
    panel.handle(new Request(url, options)),
  );

  const jsRes = await render(request(dashboardAssets.dashboardJs.queryPath));
  expect(jsRes.status).toBe(200);
  const js = await jsRes.text();
  expect(js).toContain('outcome: "validation_error"');
  expect(js).toContain("staleStatuses: [409]");
  expect(js).not.toContain('if (form.dataset.busy === "1" || mutation.isLocked()) return;');

  const postWorker = (fields: Record<string, string>) =>
    panel.handle(
      new Request("https://stitch.franprince.dev/dashboard/worker", {
        method: "POST",
        headers: {
          cookie,
          origin: "https://stitch.franprince.dev",
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: token, ...fields }),
      }),
    );

  // Leading zero "05" normalizes cleanly to 5 without HTTP 400.
  const okRes = await postWorker({ action: "save", revision: "0", limit: "05" });
  expect(okRes.status).toBe(200);
  expect((await okRes.json()).snapshot.quota.limit).toBe(5);

  // Out-of-range value returns HTTP 400 with inline validation message.
  const badRes = await postWorker({ action: "save", revision: "1", limit: "10000" });
  expect(badRes.status).toBe(400);
  expect(await badRes.json()).toMatchObject({ result: "invalid", error: "Límites inválidos" });

  // Stale revision still returns HTTP 409.
  const staleRes = await postWorker({ action: "save", revision: "0", limit: "6" });
  expect(staleRes.status).toBe(409);
  expect(await staleRes.json()).toMatchObject({ result: "stale" });
});

test("dashboard markup unifies unassigned toggle, decouples sort from filters, and renders chip container", async () => {
  const { render } = authenticatedDashboard();
  const html = await (await render(request())).text();
  expect(html).not.toContain('id="unassigned"');
  expect(html).toContain('id="map-current"');
  expect(html).toContain('id="loose"');
  expect(html).toContain('id="search-clear"');
  expect(html).toContain('id="filter-chips"');
  const orderIdx = html.indexOf('id="order"');
  const filtersIdx = html.indexOf('id="filters"');
  expect(orderIdx).toBeGreaterThan(-1);
  expect(filtersIdx).toBeGreaterThan(orderIdx);
});

test("mobile filter bottom sheet markup, styles, and Loop search parity controls are rendered", async () => {
  const { render } = authenticatedDashboard();
  const html = await (await render(request())).text();
  expect(html).toContain('id="filters-backdrop"');
  expect(html).toContain('id="filters-sheet"');
  expect(html).toContain('id="filters-title"');
  expect(html).toContain('id="filters-close"');
  expect(html).toContain('id="filters-apply"');
  expect(html).toContain(">Aplicar<");
  expect(html).toContain('id="loop-search-clear"');
  expect(html).toContain(
    'id="loop-search" placeholder="Buscar en loops" aria-label="Buscar en loops" aria-keyshortcuts="/"',
  );
  const css = uiText("panel.css");
  expect(css).toContain("@media (max-width: 760px)");
  expect(css).toContain("#filters[open] .filter-backdrop");
  expect(css).toContain("#filters[open] .popover");
});

test("#help renders search, four topic tabs, plain-language default copy, and collapsed Detalles técnicos disclosures", async () => {
  const { render } = authenticatedDashboard();
  const page = await (await render(request())).text();

  const helpButtons = page.match(/<button[^>]*data-help[^>]*>/g) ?? [];
  expect(helpButtons.length).toBeGreaterThanOrEqual(4);
  for (const tag of helpButtons) {
    expect(tag).toContain('aria-haspopup="dialog"');
    expect(tag).toMatch(/data-help-topic="(resumen|loops|lotes|metricas|auto)"/);
  }
  expect(page).toContain('data-help data-help-topic="lotes"');
  expect(page).toContain('data-help data-help-topic="resumen"');

  const helpMatch = page.match(/<dialog id="help"[\s\S]*?<\/dialog>/);
  expect(helpMatch).toBeTruthy();
  const helpHtml = helpMatch![0];

  expect(helpHtml).toContain('id="help-search"');
  expect(helpHtml).toContain('id="help-clear"');
  expect(helpHtml).toContain('id="help-empty"');
  expect(helpHtml).toContain('id="batch-rule"');
  expect(helpHtml).toContain('<ol class="steps">');
  expect(helpHtml.match(/<dl class="guide">/g)?.length).toBe(2);

  for (const topic of ["resumen", "loops", "lotes", "metricas"]) {
    expect(helpHtml).toContain(`data-topic="${topic}"`);
    expect(helpHtml).toContain(`data-help-panel="${topic}"`);
  }

  // Inaccurate UI claim and internal Python AST heuristics are completely removed
  expect(helpHtml).not.toContain("reintentar descartes");
  expect(helpHtml).not.toContain("EXPECTED_");
  expect(helpHtml).not.toContain("pytest.raises");
  expect(helpHtml).toContain("Reintentar consulta");
  expect(helpHtml).toContain("Errores de carga y reintentos");
  expect(helpHtml).toContain("vuelve a aplicar y consultar el cambio que falló");
  expect(helpHtml).toContain("refresca el alcance visible");

  // Technical disclosures are native <details> collapsed by default
  const detailsBlocks = helpHtml.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  expect(detailsBlocks.length).toBeGreaterThanOrEqual(4);
  for (const block of detailsBlocks) {
    expect(block).not.toMatch(/<details\b[^>]*\bopen\b/);
    expect(block).toContain("Detalles técnicos");
  }

  // Default visible HTML keeps closed <details> summaries and omits only collapsible bodies
  const defaultVisibleHtml = helpHtml.replace(
    /<details\b[^>]*>[\s\S]*?<\/details>/g,
    (block) => block.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? "",
  );
  expect(defaultVisibleHtml).toContain("Detalles técnicos");
  expect(defaultVisibleHtml).not.toContain("HTTP 429");
  expect(defaultVisibleHtml).not.toContain("Retry-After");
  expect(defaultVisibleHtml).not.toContain("80 °C");
  expect(defaultVisibleHtml).not.toContain("stitch-ci");
  expect(defaultVisibleHtml).not.toContain("<code>advice</code>");
  expect(defaultVisibleHtml).not.toContain("<code>history</code>");

  // Technical specs remain searchable inside collapsed Detalles técnicos bodies
  const collapsedDetailsBodies = detailsBlocks
    .map((block) => block.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/, ""))
    .join("\n");
  expect(collapsedDetailsBodies).toContain("HTTP 429");
  expect(collapsedDetailsBodies).toContain("Retry-After");
  expect(collapsedDetailsBodies).toContain("80 °C");
  expect(collapsedDetailsBodies).toContain("stitch-ci");
  expect(collapsedDetailsBodies).toContain("<code>repo</code>");
  expect(collapsedDetailsBodies).toContain("<code>page</code>");
});

test("panel.css applies flex layout to .hero .intro and aligns .hero #refresh across all tabs without requiring .overview", async () => {
  const css = await Bun.file(new URL("./ui/panel.css", import.meta.url)).text();
  expect(css).toMatch(
    /\.hero\s+\.intro\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*5px 18px;/s,
  );
  expect(css).toMatch(
    /\.hero\s+\.intro\s+\.btn\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/s,
  );
  expect(css).toMatch(/\.hero\s+#refresh\s*\{[^}]*margin-top:\s*0;/s);
  expect(css).not.toMatch(/\.overview\s+\.intro\b/);
  expect(css).not.toMatch(/\.overview\s+#refresh\b/);

  const tabletBlock = css.match(/@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\n\}/);
  expect(tabletBlock).not.toBeNull();
  expect(tabletBlock?.[0] ?? "").toMatch(/\.hero\s+\.intro\s*\{[^}]*flex-basis:\s*100%;/s);

  const narrowBlock = css.match(/@media\s*\(max-width:\s*540px\)\s*\{[\s\S]*?\n\}/);
  expect(narrowBlock).not.toBeNull();
  expect(narrowBlock?.[0] ?? "").toMatch(/\.hero\s+#refresh\s*\{[^}]*margin-left:\s*0;/s);
});
