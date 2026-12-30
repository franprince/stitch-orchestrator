import { expect, test } from "bun:test";
import { ApiQuotas } from "./review/api-quotas";

test("a model refusal without rate headers reports only status and never assumes a balance", () => {
  const q = new ApiQuotas();
  q.observe("Anthropic", new Response("private", { status: 400 }), 55);
  const reading = q.snapshot().find((r) => r.provider === "Anthropic");
  expect(reading).toEqual({
    provider: "Anthropic",
    at: 55,
    limits: [],
    limited: false,
    status: 400,
  });
  q.observe("OpenAI", new Response("private", { status: 429 }), 56);
  expect(q.snapshot().find((r) => r.provider === "OpenAI")).toMatchObject({
    limited: true,
    status: 429,
    limits: [],
  });
});

test("passive API counters separate provider units and disclose only allowlisted values", () => {
  const q = new ApiQuotas();
  const observe = (headers: Record<string, string>) => new Response("", { headers });
  q.observe(
    "GitHub REST",
    observe({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1797991225",
      authorization: "secret",
    }),
    123,
  );
  q.observe(
    "OpenAI",
    observe({
      "x-ratelimit-limit-tokens": "1200",
      "x-ratelimit-remaining-tokens": "400",
      "x-ratelimit-reset-tokens": "1m2.5s",
      "x-ratelimit-remaining-requests": "secret",
    }),
    1,
  );
  q.observe(
    "Anthropic",
    observe({
      "anthropic-ratelimit-requests-remaining": "2",
      "anthropic-ratelimit-requests-limit": "4",
      "anthropic-ratelimit-requests-reset": "2026-12-21T01:00:00Z",
    }),
  );
  q.observe("Stitch", new Response("", { status: 429 }));
  const rows = q.snapshot();
  expect(JSON.stringify(rows)).not.toContain("secret");
  expect(rows.find((r) => r.provider === "GitHub REST")).toMatchObject({
    at: 123,
    limits: [{ limit: 5000, remaining: 0, reset: 1797991225000 }],
  });
  expect(rows.find((r) => r.provider === "GitHub GraphQL")?.limits).toEqual([]);
  expect(rows.find((r) => r.provider === "OpenAI")?.limits).toEqual([
    { limit: 1200, unit: "tokens", remaining: 400, reset: 62501 },
  ]);
  expect(rows.find((r) => r.provider === "Anthropic")?.limits[0].reset).toBe(
    Date.parse("2026-12-21T01:00:00Z"),
  );
  expect(rows.find((r) => r.provider === "Stitch")).toMatchObject({ limited: true, limits: [] });
  expect(rows.find((r) => r.provider === "Codex")?.at).toBe(0);
});
