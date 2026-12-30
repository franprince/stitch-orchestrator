import { describe, expect, test } from "bun:test";
import {
  type BaseBatchSummary,
  type ClassifiedRow,
  canUnblock as queryCanUnblock,
  discardedSource as queryDiscardedSource,
  openPR as queryOpenPR,
  prStateCode as queryPrStateCode,
} from "./dashboard-query";
import {
  canUnblock,
  discardedSource,
  fixingCI,
  hasFeedback,
  matchesRevision,
  openPR,
  prStateCode,
  verdictKey,
} from "./review/ui/classification";
import { uiText } from "./ui/frame";

function loadClassicScript() {
  return new Function(
    "module",
    `${uiText("classification.js")}
    return {
      openPR,
      matchesRevision,
      discardedSource,
      canUnblock,
      prStateCode,
      fixingCI,
      hasFeedback,
      classifyVerdict,
    };`,
  )(undefined) as {
    openPR: typeof openPR;
    matchesRevision: typeof matchesRevision;
    discardedSource: typeof discardedSource;
    canUnblock: typeof canUnblock;
    prStateCode: typeof prStateCode;
    fixingCI: typeof fixingCI;
    hasFeedback: typeof hasFeedback;
    classifyVerdict: typeof verdictKey;
  };
}

const makeRow = (overrides: Partial<ClassifiedRow> = {}): ClassifiedRow =>
  ({
    repo: "demo-repo",
    num: 1,
    sha: "aaaa111",
    title: "Test PR",
    updated: "2026-01-01T00:00:00Z",
    state: "OPEN",
    base: "develop",
    reviewed: false,
    modified: false,
    rejected: false,
    integrated: false,
    draft: false,
    ...overrides,
  }) as ClassifiedRow;

const makeBatch = (overrides: Partial<BaseBatchSummary> = {}): BaseBatchSummary =>
  ({
    id: "batch-1",
    repo: "demo-repo",
    state: "awaiting",
    started: "2026-01-01T00:00:00Z",
    items: [],
    ...overrides,
  }) as BaseBatchSummary;

describe("shared classification module", () => {
  test("dashboard-query re-exports the exact functions from src/review/ui/classification.js", () => {
    expect(queryOpenPR).toBe(openPR);
    expect(queryDiscardedSource).toBe(discardedSource);
    expect(queryCanUnblock).toBe(canUnblock);
    expect(queryPrStateCode).toBe(prStateCode);
  });

  test("classic script execution without module matches Bun module exports", () => {
    const classic = loadClassicScript();

    const resolution = { batch: "test", reassess: undefined, astra: undefined, error: undefined };
    const rows = [
      makeRow({ state: "OPEN", integrated: false }),
      makeRow({ state: "OPEN", integrated: true }),
      makeRow({ state: "CLOSED", integrated: false }),
      makeRow({ state: "OPEN", conflict: true, conflictFix: { result: "ready" } }),
      makeRow({ state: "OPEN", conflict: true, conflictFix: { result: "applied" } }),
      makeRow({ state: "OPEN", draft: true }),
      makeRow({
        state: "OPEN",
        resolution: { ...resolution, status: "manual", reassess: "manual", stopped: false },
      }),
      makeRow({
        state: "OPEN",
        resolution: {
          ...resolution,
          status: "manual",
          reassess: "manual",
          stopped: false,
          astra: "running",
        },
      }),
      makeRow({ state: "OPEN", resolution: { ...resolution, status: "blocked", stopped: false } }),
      makeRow({ state: "OPEN", resolution: { ...resolution, status: "blocked", stopped: true } }),
    ];

    for (const row of rows) {
      expect(classic.openPR(row)).toBe(openPR(row));
      expect(classic.canUnblock(row)).toBe(canUnblock(row));
      expect(classic.prStateCode(row)).toBe(prStateCode(row));
    }

    expect(classic.prStateCode(makeRow({ integrated: true, conflict: true, draft: true }))).toBe(
      "merged",
    );
    expect(classic.prStateCode(makeRow({ state: "CLOSED", conflict: true, draft: true }))).toBe(
      "closed",
    );
    expect(classic.prStateCode(makeRow({ conflict: true, draft: true }))).toBe("conflict");
    expect(classic.prStateCode(makeRow({ draft: true }))).toBe("draft");
    expect(classic.prStateCode(makeRow())).toBe("open");
  });

  test("boolean helpers always return strict booleans", () => {
    const classic = loadClassicScript();

    expect(matchesRevision({ sha: "abc" }, "abc")).toBe(true);
    expect(matchesRevision({ sha: "abc", finalSha: "def" }, "def")).toBe(true);
    expect(matchesRevision({ sha: "abc" }, "def")).toBe(false);
    expect(classic.matchesRevision({ sha: "abc" }, "def")).toBe(false);

    const batchWithDiscard = makeBatch({
      recovery: [{ pr: 7, sha: "abc", status: "discarded", reason: "stale" }],
    });
    expect(discardedSource(batchWithDiscard, 7)).toBe(true);
    expect(discardedSource(batchWithDiscard, 8)).toBe(false);
    expect(discardedSource(undefined, 7)).toBe(false);
    expect(classic.discardedSource(undefined, 7)).toBe(false);

    expect(fixingCI(makeBatch({ state: "awaiting", previous_pr: 42 }))).toBe(true);
    expect(
      fixingCI(
        makeBatch({
          state: "awaiting",
          review: {
            model: "opus",
            reasons: ["source-ci-failure"],
            files: 1,
            lines: 1,
            thresholds: { files: 5, lines: 100 },
          },
        }),
      ),
    ).toBe(true);
    expect(fixingCI(makeBatch({ state: "awaiting" }))).toBe(false);
    expect(fixingCI(undefined)).toBe(false);
    expect(classic.fixingCI(makeBatch({ state: "awaiting", previous_pr: 42 }))).toBe(true);

    expect(hasFeedback({ codexReview: "CLEAN" })).toBe(true);
    expect(hasFeedback({ reviewAction: { status: "sent" } })).toBe(true);
    expect(hasFeedback({ reviewAction: { status: "idle" } })).toBe(false);
    expect(hasFeedback(undefined)).toBe(false);
    expect(classic.hasFeedback({ codexReview: "CLEAN" })).toBe(true);
  });

  test("verdictKey shares one decision tree across server Set and browser Array + validKeys", () => {
    const classic = loadClassicScript();
    const knownVerdicts = {
      fixing: true,
      failed: true,
      manual: true,
      ok: true,
      blocked: true,
      pending: true,
      unknown: true,
    };

    expect(verdictKey(makeBatch({ astra: "manual" }), undefined)).toBe("manual");
    expect(verdictKey(undefined, { codexReview: "RUNNING" })).toBe("pending");

    // Outside-worker repo with CLEAN/APPROVED codexReview works with both Set and Array
    const externalItem = { repo: "external-repo", codexReview: "CLEAN" };
    expect(verdictKey(undefined, externalItem, new Set(["demo-repo"]))).toBe("ok");
    expect(classic.classifyVerdict(undefined, externalItem, ["demo-repo"], knownVerdicts)).toBe(
      "ok",
    );
    expect(verdictKey(undefined, externalItem, new Set(["external-repo"]))).toBe("unknown");
    expect(classic.classifyVerdict(undefined, externalItem, ["external-repo"], knownVerdicts)).toBe(
      "unknown",
    );

    // CI fixing and failure precedence
    expect(verdictKey(makeBatch({ state: "awaiting", previous_pr: 9 }), undefined)).toBe("fixing");
    expect(verdictKey(makeBatch({ state: "retryQueued" }), undefined)).toBe("failed");
    expect(
      verdictKey(makeBatch({ state: "hold", message: "CI failed twice · logs" }), undefined),
    ).toBe("failed");

    // CLI/cloud item verdict with and without validKeys normalization
    const cliBatch = makeBatch({ cli: true, state: "hold" });
    expect(verdictKey(cliBatch, { primary: { verdict: "custom" } })).toBe("custom");
    expect(
      classic.classifyVerdict(cliBatch, { primary: { verdict: "custom" } }, [], knownVerdicts),
    ).toBe("unknown");
    expect(verdictKey(makeBatch({ cloud: true, state: "awaiting" }), {})).toBe("pending");
    expect(verdictKey(makeBatch({ cloud: true, state: "hold" }), {})).toBe("unknown");

    // Batch-level verdict with and without validKeys normalization
    expect(verdictKey(makeBatch({ state: "hold", verdict: "unexpected" }), undefined)).toBe(
      "unexpected",
    );
    expect(
      classic.classifyVerdict(
        makeBatch({ state: "hold", verdict: "unexpected" }),
        undefined,
        [],
        knownVerdicts,
      ),
    ).toBe("unknown");
    expect(
      classic.classifyVerdict(
        makeBatch({ state: "hold", verdict: "blocked" }),
        undefined,
        [],
        knownVerdicts,
      ),
    ).toBe("blocked");
  });
});
