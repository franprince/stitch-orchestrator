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
