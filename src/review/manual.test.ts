import { expect, test } from "bun:test";
import type { Batch } from "../worker";
import { batchReviews } from "./batch-reviews";
import { resolutionSelector } from "./manual";
import { defaults } from "./review-model";

test("reassessment is scoped to a single attempt, preserving integration settings and saved preferences", () => {
  const saved = Object.freeze({ ...defaults, simple: "sonnet" as const });
  const remote = resolutionSelector(saved, "github", "manual");
  const local = resolutionSelector(saved, "codex", "manual");
  expect(remote).toEqual({ ...saved, simple: "astra", standard: "astra", complex: "astra" });
  expect(local).toEqual({ ...saved, simple: "opus", standard: "opus", complex: "opus" });
  expect(resolutionSelector(saved, "routine", "inspection")).toEqual(saved);
  expect(saved.simple).toBe("sonnet");
});

test("repair preparation binds a session to the selected project without exposing credentials to the worker", () => {
  const repo = "new-project";
  const env = {
    NEW_PROJECT_OPUS_ROUTINE_ID: "trig_1234567890",
    NEW_PROJECT_OPUS_ROUTINE_TOKEN: "secret",
  };
  const review = batchReviews(env);
  const batch: Batch = {
    id: "a".repeat(32),
    repo,
    base_sha: "b".repeat(40),
    items: [],
    started: 1,
    state: "awaiting",
    attempt: 1,
  };
  const plan = review.repairPlan(batch);
  expect(review.isRepair({ ...batch, review: plan })).toBe(true);
  const session = review.session(repo, plan);
  expect(Object.keys(session).sort()).toEqual(["id", "send"]);
  expect(() => review.session("other", plan)).toThrow();
});
