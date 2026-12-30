import {
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  queryBatches,
  queryPRs,
} from "../dashboard-query";
import { standardIntegration } from "../review/contract";
import { options } from "../review/providers";
import type { Worker } from "../worker";

const repo = "nihongo-renshuu";

export function sampleSnapshot(overrides: Record<string, any> = {}) {
  const now = Date.now();
  const baseRows = overrides.rows ?? [
    {
      repo,
      num: 101,
      sha: "aaaa111",
      title: "Add kanji practice filter",
      updated: new Date(now - 2 * 3600000).toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
      modified: false,
      rejected: false,
      integrated: false,
      draft: false,
      batchId: "batch-1",
      batch: 201,
      preliminary: { level: "standard", reasons: [] },
    },
    {
      repo: "spoty-stats",
      num: 102,
      sha: "bbbb222",
      title: "Optimize artist chart",
      updated: new Date(now - 40 * 86400000).toISOString(),
      state: "CLOSED",
      base: "main",
      reviewed: true,
      modified: true,
      rejected: false,
      integrated: true,
      draft: false,
      preliminary: { level: "complex", reasons: ["large-diff"] },
    },
  ];
  const baseBatches = overrides.batches ?? [
    {
      id: "batch-1",
      repo,
      state: "checking",
      attempt: 1,
      started: now - 3600000,
      pr: 201,
      verdict: "ok",
      review: { model: standardIntegration, reasons: [], lines: 40, files: 2 },
      items: [
        {
          pr: 101,
          sha: "aaaa111",
          files: 2,
          classification: { level: "standard", reasons: [], lines: 40 },
        },
      ],
    },
  ];
  const prRepos = overrides.prRepos ?? [repo, "spoty-stats"];
  const repos = overrides.repos ?? [repo, "spoty-stats"];
  const stopped = overrides.stopped ?? [];
  const initialBatches = queryBatches(baseBatches, baseRows, new URLSearchParams(), stopped);
  const currentBatches = queryBatches(
    baseBatches,
    baseRows,
    new URLSearchParams({ latest: "1" }),
    stopped,
  );
  const initialPRs = queryPRs(
    baseRows,
    baseBatches,
    new URLSearchParams({ integrated: "0" }),
    new Set<string>(repos),
  );
  return {
    _allRows: baseRows,
    merges: { items: [], total: 0, pending: [], page: 0, pages: 1, pageSize: 10 },
    reviewProviders: options,
    _allBatches: baseBatches,
    rowsTotal: initialPRs.total,
    unmergedTotal: initialPRs.unmergedTotal,
    integratedTotal: initialPRs.integratedTotal,
    prBatches: initialPRs.batches,
    batchesTotal: initialBatches.total,
    currentBatches: currentBatches.items,
    currentBatchesTotal: currentBatches.total,
    unblockTargets: currentBatches.unblockTargets,
    unblockCount: currentBatches.unblockCount,
    summary: computeSummary(prRepos, baseRows, baseBatches),
    processingCounts: computeProcessingCounts(prRepos, baseRows, baseBatches),
    charts: computeCharts(prRepos, baseRows, now),
    batchRepos: [repo, "spoty-stats"],
    quota: {
      limit: 50,
      used: 2,
      remaining: 48,
      paused: false,
      revision: 1,
      batchSize: 5,
      maxBatchSize: 15,
      parallelBatches: 2,
      activeRepos: [],
      caps: {},
      counts: {},
    },
    stopped,
    onboarding: {},
    stamps: [
      { repo, stamp: new Date(now - 120000).toISOString() },
      { repo: "spoty-stats", stamp: new Date(now - 120000).toISOString() },
    ],
    worker: { healthy: true, updated: now - 60000 },
    repos,
    prRepos,
    loopRepos: [],
    publish: [repo],
    releases: [],
    csrf: "csrf-token-1",
    ...overrides,
    rows: initialPRs.items,
    batches: initialBatches.items,
  };
}

export function seedBatchOutcomes(worker: Worker) {
  const batch = {
    id: "current",
    repo,
    started: 1,
    attempt: 1,
    base_sha: "base",
    state: "checking",
    items: [{ pr: 41, head_sha: "a".repeat(40), paths: ["src/a.ts"] }],
  };
  worker.save(batch, "checking");
  for (let i = 0; i < 8; i++)
    worker.save(
      {
        ...batch,
        id: "past-" + i,
        started: 2 + i,
        items: [{ ...batch.items[0], pr: 100 + i }],
      },
      "done",
    );
  const save = (id: string, pr: number, state: string) =>
    worker.save(
      {
        ...batch,
        id,
        started: 15 + pr,
        items: [{ ...batch.items[0], pr }],
      },
      state,
    );
  save("failure", 200, "hold");
  save("queued", 201, "recovering");
  return batch;
}
