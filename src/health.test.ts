import { test, expect } from "bun:test";
import { statusResponse } from "./health";
test("only recent completed ticks indicate activity", async () => {
  const req = new Request("https://stitch.franprince.dev/health");
  expect(statusResponse(req, 0).status).toBe(503);
  expect(statusResponse(req, Date.now() - 300001).status).toBe(503);
  const now = Date.now();
  const res = statusResponse(req, now);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    healthy: true,
    updated: new Date(now).toISOString(),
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
