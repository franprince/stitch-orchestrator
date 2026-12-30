import { expect, test } from "bun:test";
import { ownRepo } from "./loop-api";
import type { LoopApps } from "./loop-apps";
import { createLoopTargets, type LoopTargetsDeps, wireLoopCoordination } from "./loop-targets";
import type { Loops } from "./loops";
import type { Row } from "./metrics";
import { Queue } from "./queue";
import { type Batch, Worker } from "./worker";

const repo = "nihongo-renshuu";
const sha1 = "a".repeat(40);
const sha2 = "b".repeat(40);

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    repo,
    num: 101,
    title: "Improve accessibility",
    sha: sha1,
    base: "develop",
    updated: "2026-12-20T00:00:00Z",
    state: "OPEN",
    draft: false,
    conflict: false,
    rejected: false,
    reviewed: false,
    modified: false,
    reviewDecision: undefined,
    scope: { status: "ok" },
    ...overrides,
  };
}

function makeDeps(overrides: Partial<LoopTargetsDeps> = {}): LoopTargetsDeps {
  const worker = new Worker(new Queue());
  return {
    isConfigured: () => true,
    acceptsBatches: (r) => r === repo,
    automaticPRs: () => new Set([101]),
    metrics: {
      openPullRows: () => [makeRow()],
    },
    worker,
    conflicts: {
      status: () => ({ result: "ready" }),
    },
    resolutions: {
      action: () => undefined,
    },
    ...overrides,
  };
}

test("createLoopTargets returns empty when unconfigured, ownRepo, non-batch repo, or unlinked", () => {
  const unconfigured = createLoopTargets(makeDeps({ isConfigured: () => false }));
  expect(unconfigured(repo)).toEqual([]);

  const targets = createLoopTargets(makeDeps());
  expect(targets(ownRepo)).toEqual([]);
  expect(targets("other-repo")).toEqual([]);

  const unlinked = createLoopTargets(makeDeps({ automaticPRs: () => new Set() }));
  expect(unlinked(repo)).toEqual([]);
});

test("createLoopTargets returns eligible PRs and attaches astraBatch for manual reassessment", () => {
  const worker = new Worker(new Queue());
  const batch: Batch = {
    id: "batch-101",
    repo,
    base_sha: sha2,
    items: [{ pr: 101, head_sha: sha1, paths: ["src/a.ts"] }],
    attempt: 1,
    started: 1,
    state: "hold",
  };
  worker.save({ ...batch }, "hold", "Manual");

  const targets = createLoopTargets(
    makeDeps({
      worker,
      resolutions: {
        action: () => ({ status: "manual", reassess: "manual", batch: "batch-101" }),
      },
    }),
  );

  expect(targets(repo)).toEqual([{ repo, num: 101, sha: sha1, astraBatch: "batch-101" }]);
});

test("createLoopTargets matches only ready conflictRepair targets without CHANGES_REQUESTED", () => {
  const conflictingRow = makeRow({ num: 102, sha: sha1, conflict: true });
  const deps = makeDeps({
    automaticPRs: () => new Set([102]),
    metrics: { openPullRows: () => [conflictingRow] },
  });
  const targets = createLoopTargets(deps);

  expect(targets(repo)).toEqual([]);
  expect(targets(repo, { num: 999, sha: sha1 })).toEqual([]);
  expect(targets(repo, { num: 102, sha: sha2 })).toEqual([]);
  expect(targets(repo, { num: 102, sha: sha1 })).toEqual([
    { repo, num: 102, sha: sha1, astraBatch: undefined },
  ]);

  const changesRequested = createLoopTargets(
    makeDeps({
      automaticPRs: () => new Set([102]),
      metrics: {
        openPullRows: () => [
          makeRow({ num: 102, sha: sha1, conflict: true, reviewDecision: "CHANGES_REQUESTED" }),
        ],
      },
    }),
  );
  expect(changesRequested(repo, { num: 102, sha: sha1 })).toEqual([]);

  const notReady = createLoopTargets(
    makeDeps({
      automaticPRs: () => new Set([102]),
      metrics: { openPullRows: () => [conflictingRow] },
      conflicts: { status: () => ({ result: "stale" }) },
    }),
  );
  expect(notReady(repo, { num: 102, sha: sha1 })).toEqual([]);
});

test("wireLoopCoordination connects dashboard, worker, loops, and loopApps explicitly", async () => {
  const worker = new Worker(new Queue());
  let refreshedWith: string[] = [];
  let allowedArgs: string[] = [];
  const dashboard: {
    loopTargetsDeps: () => LoopTargetsDeps;
    metrics: { refresh: (repos: string[], stopped: (r: string) => boolean) => Promise<void> };
    scopes: string[];
    loops?: Loops;
    loopApps?: LoopApps;
  } = {
    loopTargetsDeps: () => makeDeps({ worker }),
    metrics: {
      refresh: async (repos) => {
        refreshedWith = repos;
      },
    },
    scopes: [repo],
  };
  const loops = {
    allowsReview: (r: string, num: number, sha: string, base: string) => {
      allowedArgs = [r, String(num), sha, base];
      return true;
    },
  } as unknown as Loops;
  const loopApps = { repos: [repo] } as unknown as LoopApps;

  wireLoopCoordination({
    worker,
    dashboard: dashboard as Parameters<typeof wireLoopCoordination>[0]["dashboard"],
    loops,
    loopApps,
    stopped: () => false,
  });

  expect(dashboard.loopApps).toBe(loopApps);
  expect(dashboard.loops).toBe(loops);
  expect(loops.parallelProjects?.()).toBe(4);
  worker.controls.change(new URLSearchParams("action=save&revision=0&limit=0&parallelBatches=2"), [
    repo,
  ]);
  expect(loops.parallelProjects?.()).toBe(2);
  let wakes = 0;
  worker.onWake = () => {
    wakes++;
  };
  loops.onBatchReady?.();
  expect(wakes).toBe(1);
  expect(worker.loopTargets?.(repo)).toEqual([
    { repo, num: 101, sha: sha1, astraBatch: undefined },
  ]);
  expect(worker.loopAdmission?.(repo, 101, sha1, sha2)).toBe(true);
  expect(allowedArgs).toEqual([repo, "101", sha1, sha2]);
  await loops.refreshGitHub?.();
  expect(refreshedWith).toEqual([repo]);
});

test("a project offers eligible sources to the worker by creation date, then PR number", () => {
  const targets = createLoopTargets(
    makeDeps({
      automaticPRs: () => new Set([101, 102, 103, 104]),
      metrics: {
        openPullRows: () => [
          makeRow({ num: 101, createdAt: "2026-12-04T00:00:00Z" }),
          makeRow({ num: 103, createdAt: "2026-12-02T00:00:00Z" }),
          makeRow({ num: 102, createdAt: "2026-12-02T00:00:00Z" }),
          makeRow({ num: 104, createdAt: "2026-12-01T00:00:00Z", draft: true }),
        ],
      },
    }),
  );
  expect(targets(repo).map((r) => r.num)).toEqual([102, 103, 101]);
});
