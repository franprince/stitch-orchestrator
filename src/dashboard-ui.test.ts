import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { dashboardUI } from "./dashboard-ui";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { dashboardAssets } from "./ui/frame";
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

test("standalone UI uses only the worker session and matches the authenticated page", async () => {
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
