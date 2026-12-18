import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { defaults, integrationReview, primaryTier } from "./review-model";
import { astraKey, ReviewSelectors } from "./review-selector";
import { reviewAstra } from "./astra-review";
import { classifyPR, preliminaryWith } from "./review-report";
import type { Batch } from "./worker";

const repo = "nihongo-renshuu";
const env = {
  NIHONGO_RENSHUU_REVIEW_MODE: "github",
  NIHONGO_RENSHUU_ROUTINE_ID: "trig_s",
  NIHONGO_RENSHUU_ROUTINE_TOKEN: "private-s",
  NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_o",
  NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "private-o",
  NIHONGO_RENSHUU_HAIKU_REVIEW_ROUTINE_ID: "trig_h",
  NIHONGO_RENSHUU_HAIKU_REVIEW_ROUTINE_TOKEN: "private-h",
};
const form = (overrides = {}) =>
  new URLSearchParams({
    repo,
    mode: "github",
    action: "save",
    revision: "0",
    ...defaults,
    lines: "700",
    files: "12",
    ...overrides,
  });
const standard = {
  items: [
    { pr: 1, head_sha: "a".repeat(40), paths: ["src/page.ts"], lines: 100 },
  ],
  attempt: 1,
};
const large = { ...standard, items: [{ ...standard.items[0], lines: 562 }] };
test("independent selector per project and mode, with optimistic concurrency", () => {
  const q = new Queue();
  const selectors = new ReviewSelectors(q.db, env);
  expect(selectors.read(repo).settings).toEqual(defaults);
  expect(selectors.change(form({ standard: "haiku" }), [repo]).result).toBe(
    "saved",
  );
  expect(selectors.change(form(), [repo]).result).toBe("stale");
  const reopened = new ReviewSelectors(q.db, env);
  expect(reopened.read(repo).settings).toMatchObject({
    standard: "haiku",
    lines: 700,
    files: 12,
  });
  expect(reopened.read("spoty-stats").settings).toEqual(defaults);
  expect(new ReviewSelectors(q.db, {}).read(repo).settings).toEqual(defaults);
  expect(JSON.stringify(reopened.view(repo))).not.toContain("private");
  expect(reopened.change(form({ revision: "1" }), [repo]).result).toBe("saved");
});
test("reject missing credentials, incorrect modes, unsupported tiers and invalid thresholds", () => {
  const selectors = new ReviewSelectors(new Queue().db, {
    ...env,
    OPENAI_API_KEY: "   ",
    NIHONGO_RENSHUU_OPUS_REVIEW_ROUTINE_ID: "trig_o",
    NIHONGO_RENSHUU_OPUS_REVIEW_ROUTINE_TOKEN: "private",
  });
  for (const changes of [
    { complex: "astra", metered: "yes" },
    { lines: "0" },
    { lines: "2501" },
    { files: "301" },
    { files: "5.5" },
    { simple: "opus" },
    { standard: "toString" },
    { complex: "sonnet" },
    { standardBatch: "haiku" },
    { action: "set" },
    { repo: "other" },
  ])
    expect(selectors.change(form(changes), [repo]).result).toBe("invalid");
  expect(selectors.change(form({ mode: "routine" }), [repo]).result).toBe(
    "stale",
  );
  expect(selectors.read(repo).revision).toBe(0);
  const api = new ReviewSelectors(new Queue().db, {
    ...env,
    OPENAI_API_KEY: "private",
  });
  expect(api.change(form({ complex: "astra" }), [repo]).result).toBe("invalid");
  expect(
    api.change(form({ complex: "astra", metered: "yes" }), [repo]).result,
  ).toBe("saved");
  expect(JSON.stringify(api.view(repo))).not.toContain("private");
});
test("Astra prefers the server key and supports existing per-repository credentials", () => {
  const legacy = { NIHONGO_RENSHUU_ASTRA_API_KEY: "legacy" };
  expect(astraKey(repo, { ...legacy, OPENAI_API_KEY: " server " })).toBe("server");
  expect(astraKey(repo, legacy)).toBe("legacy");
  expect(() => astraKey("spoty-stats", legacy)).toThrow("OPENAI_API_KEY");
});
test("simulation is scoped and read-only and applies the same forced Opus decisions", () => {
  const selectors = new ReviewSelectors(new Queue().db, env);
  const items = [standard, large, { ...large, isolatedFrom: "batch" }];
  const history = items.map((b, i) => ({
    ...b,
    repo,
    base_sha: "b",
    id: String(i),
    started: i,
    state: "done",
    review: integrationReview(b),
  })) as Batch[];
  history.push({ ...history[0], repo: "other" });
  const r = selectors.change(form({ action: "preview" }), [repo], history);
  expect(r).toEqual({
    result: "preview",
    counts: { sonnet: 2, opus: 1, changed: 1, forced: 1 },
  });
  expect(selectors.read(repo).revision).toBe(0);
  expect(history[1].review?.model).toBe("opus");
});
test("configurable thresholds and integration models preserve backend, CI and recovery", () => {
  const custom = {
    ...defaults,
    lines: 100,
    files: 2,
    standardBatch: "opus",
    complexBatch: "sonnet",
  } as const;
  expect(primaryTier(["style", "mechanical"])).toBe("simple");
  expect(primaryTier(["code"])).toBe("standard");
  expect(primaryTier(["concurrent", "code"])).toBe("complex");
  expect(integrationReview(standard, custom)).toMatchObject({
    model: "sonnet",
    reasons: ["large-diff"],
  });
  const small = { ...standard, items: [{ paths: ["src/a.ts"], lines: 99 }] };
  expect(integrationReview(small, custom).model).toBe("opus");
  expect(
    integrationReview(
      { ...small, items: [...small.items, { paths: ["src/b.ts"], lines: 0 }] },
      custom,
    ).reasons,
  ).toEqual(["many-files"]);
  for (const protectedBatch of [
    { ...standard, attempt: 2 },
    { ...standard, sourceFailures: [{}] },
    { ...standard, isolatedFrom: "x" },
    { ...standard, items: [{ paths: ["src/server/app.ts"], lines: 30 }] },
  ])
    expect(integrationReview(protectedBatch, custom).model).toBe("opus");
  const historical = classifyPR(standard.items[0]);
  expect(preliminaryWith(historical, custom)?.level).toBe("complex");
  expect(historical?.level).toBe("standard");
});
test("Astra refuses a substitute model, incomplete results, duplicate outputs and untrusted paths", async () => {
  const part = {
    type: "output_text",
    text: '{"verdict":"ok","path":"","reason":"Verificado"}',
  };
  const message = {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [part],
  };
  const run = (data: object) =>
    reviewAstra(
      (async () =>
        Response.json({
          status: "completed",
          model: "gpt-6.3-astra",
          output: [message],
          ...data,
        })) as unknown as typeof fetch,
      "key",
      "{}",
      ["src/app.ts"],
    );
  expect((await run({})).verdict).toBe("ok");
  for (const options of [
    { model: "other" },
    { status: "incomplete" },
    { output: [] },
    { output: [message, message] },
    {
      output: [
        {
          ...message,
          content: [
            {
              ...part,
              text: '{"verdict":"block","path":"other","reason":"x"}',
            },
          ],
        },
      ],
    },
    { output: [{ ...message, content: [{ type: "refusal" }] }] },
  ])
    await expect(run(options)).rejects.toThrow();
});
