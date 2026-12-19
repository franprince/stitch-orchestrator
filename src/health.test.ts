import { test, expect } from "bun:test";
import { publicStatus, statusResponse } from "./health";
test("only recent completed ticks indicate activity", async () => {
  const req = new Request("https://stitch.franprince.dev/health");
  const missing = statusResponse(req, 0);
  expect(missing.status).toBe(503);
  expect(await missing.json()).toEqual({
    healthy: false,
    state: "stale",
    updated: null,
  });
  const stale = statusResponse(req, Date.now() - 300001);
  expect(stale.status).toBe(503);
  expect((await stale.json()).state).toBe("stale");
  const now = Date.now();
  const res = statusResponse(req, now);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    healthy: true,
    state: "active",
    updated: new Date(now).toISOString(),
  });
});
test("global pause and missing configuration report explicit states and HTTP codes", async () => {
  const healthReq = new Request("https://stitch.franprince.dev/health");
  const pageReq = new Request("https://stitch.franprince.dev/");
  const oldTick = Date.now() - 3_600_000;

  const pausedHealth = statusResponse(healthReq, oldTick, {
    configured: true,
    paused: true,
  });
  expect(pausedHealth.status).toBe(200);
  expect(await pausedHealth.json()).toEqual({
    healthy: true,
    state: "paused",
    updated: new Date(oldTick).toISOString(),
  });
  const pausedHtml = await statusResponse(pageReq, oldTick, {
    configured: true,
    paused: true,
  }).text();
  expect(pausedHtml).toContain("En pausa global");
  expect(pausedHtml).toContain('class="flex paused"');

  const unconfiguredHealth = statusResponse(healthReq, 0, {
    configured: false,
    paused: false,
  });
  expect(unconfiguredHealth.status).toBe(503);
  expect(await unconfiguredHealth.json()).toEqual({
    healthy: false,
    state: "unconfigured",
    updated: null,
  });
  const unconfiguredHtml = await statusResponse(pageReq, 0, {
    configured: false,
    paused: false,
  }).text();
  expect(unconfiguredHtml).toContain("Sin configuración");
  expect(unconfiguredHtml).toContain('class="flex offline"');

  const staleHtml = await statusResponse(pageReq, oldTick, {
    configured: true,
    paused: false,
  }).text();
  expect(staleHtml).toContain("Sin actividad reciente");
  expect(staleHtml).toContain('class="flex offline"');

  expect(publicStatus(oldTick, { configured: false, paused: true })).toEqual({
    healthy: false,
    state: "unconfigured",
    updated: new Date(oldTick).toISOString(),
  });
});
test("no public queue or writes", async () => {
  for (const path of ["queue", "release", "status", ".env"])
    expect(
      statusResponse(new Request("https://example.org/" + path), Date.now())
        .status,
    ).toBe(404);
  expect(
    statusResponse(
      new Request("https://example.org/", { method: "POST" }),
      Date.now(),
    ).status,
  ).toBe(405);
  expect(
    await statusResponse(
      new Request("https://example.org/"),
      Date.now(),
    ).text(),
  ).toContain("En actividad");
});

test("only the public illustration and font are served outside the dashboard", async () => {
  const get = (path: string, method = "GET") =>
    statusResponse(
      new Request("https://example.org" + path, { method }),
      Date.now(),
    );
  for (const [file, type] of [
    ["observatory.png", "image/png"],
    ["inter.woff2", "font/woff2"],
  ]) {
    const res = get("/assets/" + file);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(type);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(get("/assets/" + file, "POST").status).toBe(405);
  }
  for (const path of [
    "/assets/panel.js",
    "/assets/../src/metrics.ts",
    "/assets/.env",
  ])
    expect(get(path).status).toBe(404);
  const html = await get("/").text();
  expect(html).not.toContain("nihongo-renshuu");
  expect(html).not.toContain("<script");
});
