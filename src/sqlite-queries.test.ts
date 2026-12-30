import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { Dashboard, dashboardRelease } from "./dashboard";
import {
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { Dependencies } from "./dependabot";
import { publicStatus } from "./health";
import { ownRepo } from "./loop-api";
import { Loops } from "./loops";
import { loopFallback } from "./managed-ci";
import { batchSummaries, classify } from "./metrics";
import { GitHubLogin } from "./oauth";
import { pcWait } from "./pc-ci";
import { requests } from "./pc-queue";
import { processingFor } from "./processing";
import { Queue } from "./queue";
import { quota } from "./quota";
import { publishing, Releases } from "./releases";
import { apiQuotas } from "./review/api-quotas";
import { BlockResolutions } from "./review/block-resolution";
import { OrchestratorReviews } from "./review/orchestrator-reviews";
import { preliminaryWith } from "./review/review-report";
import { indexHistory, reviewTarget } from "./review/review-requests";
import { initFeedbackTable } from "./stitch";
import { type Batch, newerBatchLookup, type RetryCIContext, Worker } from "./worker";

const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
const workerInternal = {
  hasNewerBatchForPRs: "hasNewerBatchForPRs",
  resumeReviewed: "resumeReviewed",
  schedule: "schedule",
  reconcileHolds: "reconcileHolds",
} as const;
const panelInternal = {
  loadState: "loadState",
  reviewRows: "reviewRows",
} as const;

function explain(db: Queue["db"], sql: string, ...params: any[]) {
  return db
    .query<{ detail: string }, any[]>("EXPLAIN QUERY PLAN " + sql)
    .all(...params)
    .map((r) => r.detail);
}

test("EXPLAIN QUERY PLAN confirms SQLite uses indexes for all targeted queries", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const releases = new Releases(q.db);
  const panel = new Dashboard(
    worker,
    releases,
    repos,
    repos,
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
  );
  // Ensure feedback table exists for pending-feedback plan check.
  initFeedbackTable(q.db);
  expect(panel.metrics).toBeDefined();

  const activePlan = explain(
    q.db,
    `SELECT data FROM batches INDEXED BY idx_batches_active_pending
     WHERE json_extract(data, '$.state') IN ('awaiting','checking','merging','closing','retryQueued','requeued')
       AND json_extract(data, '$.state') IN ('awaiting','checking','merging','closing')
     ORDER BY rowid DESC`,
  );
  expect(activePlan.join(" ")).toContain("SEARCH batches USING INDEX idx_batches_active_pending");

  const byIdPlan = explain(q.db, "SELECT data FROM batches WHERE id = ?", "b1");
  expect(byIdPlan.join(" ")).toContain("SEARCH batches USING INDEX sqlite_autoindex_batches_1");

  const pendingPlan = explain(
    q.db,
    `SELECT data FROM batches INDEXED BY idx_batches_active_pending
     WHERE json_extract(data, '$.state') IN ('awaiting','checking','merging','closing','retryQueued','requeued')
       AND json_extract(data, '$.state') IN ('retryQueued','requeued')
       AND json_extract(data, '$.repo') = ?
     ORDER BY rowid DESC LIMIT 1`,
    "nihongo-renshuu",
  );
  expect(pendingPlan.join(" ")).toContain("SEARCH batches USING INDEX idx_batches_active_pending");

  const supersededPlan = explain(
    q.db,
    `SELECT json_extract(data, '$.pr') AS pr FROM batches
     WHERE json_extract(data, '$.repo') = ?
       AND json_extract(data, '$.state') = 'superseded'
       AND json_extract(data, '$.pr') IS NOT NULL`,
    "nihongo-renshuu",
  );
  expect(supersededPlan.join(" ")).toContain("SEARCH batches USING INDEX idx_batches_repo_state");

  const quotaRecentPlan = explain(
    q.db,
    `SELECT json_extract(data, '$.repo') AS repo, json_extract(data, '$.started') AS started
     FROM batches
     WHERE json_extract(data, '$.started') > ?`,
    1000,
  );
  expect(quotaRecentPlan.join(" ")).toContain(
    "SEARCH batches USING COVERING INDEX idx_batches_started",
  );

  const quotaLastPlan = explain(
    q.db,
    `SELECT json_extract(data, '$.started') AS started
     FROM batches
     WHERE json_extract(data, '$.repo') = ?
     ORDER BY json_extract(data, '$.started') DESC
     LIMIT 1`,
    "nihongo-renshuu",
  );
  expect(quotaLastPlan.join(" ")).toContain(
    "SEARCH batches USING COVERING INDEX idx_batches_repo_started",
  );

  const feedbackPlan = explain(
    q.db,
    `SELECT b.data, coalesce(f.attempts, 0) AS attempts
     FROM batches b
     LEFT JOIN feedback f ON f.id = b.id
     WHERE json_extract(b.data, '$.state') = 'done'
       AND json_extract(b.data, '$.pr') IS NOT NULL
       AND json_extract(b.data, '$.pr') != 0
       AND json_extract(b.data, '$.repo') IN (?,?)
       AND (f.id IS NULL OR (f.state = 'retry' AND f.next_retry <= ?))
     ORDER BY b.rowid DESC`,
    "nihongo-renshuu",
    "spoty-stats",
    Date.now(),
  );
  expect(feedbackPlan.join(" ")).toContain("SEARCH b USING INDEX idx_batches_repo_state");
  expect(feedbackPlan.join(" ")).toContain("SEARCH f USING INDEX sqlite_autoindex_feedback_1");

  const activeReleasesPlan = explain(
    q.db,
    `SELECT data FROM releases INDEXED BY idx_releases_active
     WHERE repo IN (?,?)
       AND json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
     ORDER BY rowid DESC`,
    "nihongo-renshuu",
    "spoty-stats",
  );
  expect(activeReleasesPlan.join(" ")).toContain("SEARCH releases USING INDEX idx_releases_active");

  const allActiveReleasesPlan = explain(
    q.db,
    `SELECT data FROM releases INDEXED BY idx_releases_active
     WHERE json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
     ORDER BY rowid DESC`,
  );
  expect(allActiveReleasesPlan.join(" ")).toContain("USING INDEX idx_releases_active");

  const recentReleasesPlan = explain(
    q.db,
    "SELECT data FROM releases WHERE repo = ? ORDER BY rowid DESC LIMIT ?",
    "nihongo-renshuu",
    12,
  );
  expect(recentReleasesPlan.join(" ")).toContain("SEARCH releases USING INDEX idx_releases_repo");
  expect(recentReleasesPlan.join(" ")).not.toContain("TEMP B-TREE");

  const singleMetricPlan = explain(
    q.db,
    `SELECT data FROM metrics INDEXED BY idx_metrics_repo_updated
     WHERE repo = ?
     ORDER BY json_extract(data, '$.updated') DESC`,
    "nihongo-renshuu",
  );
  expect(singleMetricPlan.join(" ")).toContain(
    "SEARCH metrics USING INDEX idx_metrics_repo_updated",
  );
  expect(singleMetricPlan.join(" ")).not.toContain("TEMP B-TREE");

  const multiMetricPlan = explain(
    q.db,
    `SELECT data FROM metrics INDEXED BY idx_metrics_updated
     WHERE repo IN (?,?)
     ORDER BY json_extract(data, '$.updated') DESC`,
    "nihongo-renshuu",
    "spoty-stats",
  );
  expect(multiMetricPlan.join(" ")).toContain("USING INDEX idx_metrics_updated");
  expect(multiMetricPlan.join(" ")).not.toContain("TEMP B-TREE");

  const eligibilityPlan = explain(
    q.db,
    "SELECT repo, num, sha, data FROM pr_eligibility WHERE updated >= ?",
    Date.now() - 5 * 60_000,
  );
  expect(eligibilityPlan.join(" ")).toContain(
    "SEARCH pr_eligibility USING INDEX idx_pr_eligibility_updated",
  );

  const closedKeyPlan = explain(
    q.db,
    `SELECT 1 AS ok FROM metrics
     WHERE repo = ? AND num = ?
       AND json_extract(data, '$.state') IN ('MERGED', 'CLOSED')`,
    "nihongo-renshuu",
    1,
  );
  expect(closedKeyPlan.join(" ")).toMatch(
    /SEARCH metrics USING (PRIMARY KEY|INDEX sqlite_autoindex_metrics_1) \(repo=\? AND num=\?\)/,
  );
  expect(closedKeyPlan.join(" ")).not.toContain("SCAN metrics");
  expect(closedKeyPlan.join(" ")).not.toContain("TEMP B-TREE");

  const astraBatchPlan = explain(
    q.db,
    `WITH targets(repo, num, head) AS (VALUES (?,?,?), (?,?,?))
     SELECT d.repo, d.num, d.head, d.started, d.rowid AS row_id,
       CASE WHEN s.verdict='sent' THEN 'error' ELSE s.verdict END AS verdict,
       d.base, d.model, d.reason, s.updated
     FROM targets t
     JOIN astra_scope_details d ON d.repo=t.repo AND d.num=t.num AND d.head=t.head
     JOIN astra_scope s ON s.id=d.id
     WHERE s.verdict!='sent' OR s.updated<=?`,
    "nihongo-renshuu",
    1,
    "a".repeat(40),
    "spoty-stats",
    2,
    "b".repeat(40),
    Date.now() - 5 * 60_000,
  );
  expect(astraBatchPlan.join(" ")).toContain(
    "SEARCH d USING INDEX astra_decision_pr (repo=? AND num=? AND head=?)",
  );
  expect(astraBatchPlan.join(" ")).toContain(
    "SEARCH s USING INDEX sqlite_autoindex_astra_scope_1 (id=?)",
  );
  expect(astraBatchPlan.join(" ")).not.toContain("SCAN d");
  expect(astraBatchPlan.join(" ")).not.toContain("TEMP B-TREE");

  const queueListPlan = explain(
    q.db,
    `SELECT * FROM jobs WHERE active=1 OR state IN ('starting','running','unknown')
     ORDER BY created,repo,num`,
  );
  expect(queueListPlan.join(" ")).toContain("USING INDEX idx_jobs_active_queue");
  expect(queueListPlan.join(" ")).not.toContain("TEMP B-TREE");

  const queueClaimPlan = explain(
    q.db,
    `UPDATE jobs SET state='starting'
     WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='queued'
     AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('starting','running','unknown'))`,
    "nihongo-renshuu",
    1,
    "a".repeat(40),
  );
  expect(queueClaimPlan.join(" ")).toContain("USING COVERING INDEX idx_jobs_in_flight");
  expect(queueClaimPlan.join(" ")).not.toMatch(/\bSCAN jobs\b/);
});

test("Dashboard.snapshot() and Worker.budget() match baseline byte-for-byte", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const releases = new Releases(q.db);
  const enabledRepos = ["nihongo-renshuu", "spoty-stats"];
  const panel = new Dashboard(
    worker,
    releases,
    enabledRepos,
    ["nihongo-renshuu"],
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
    enabledRepos,
  );
  panel.lastTick = Date.now();
  const now = Date.now();

  // Seed batches across enabled and non-enabled repos, both old (>24h) and recent (<24h).
  const batchFixtures: Batch[] = [
    {
      id: "old-nihongo",
      repo: "nihongo-renshuu",
      base_sha: "b0",
      items: [{ pr: 1, head_sha: "s1", paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 48 * 3600_000,
      state: "done",
      pr: 101,
    },
    {
      id: "old-spoty",
      repo: "spoty-stats",
      base_sha: "b1",
      items: [{ pr: 2, head_sha: "s2", paths: ["src/b.ts"] }],
      attempt: 1,
      started: now - 36 * 3600_000,
      state: "done",
      pr: 102,
    },
    {
      id: "recent-disabled",
      repo: "asaichi-coffee",
      base_sha: "b2",
      items: [{ pr: 3, head_sha: "s3", paths: ["src/c.ts"] }],
      attempt: 1,
      started: now - 2 * 3600_000,
      state: "done",
      pr: 103,
    },
    {
      id: "recent-superseded",
      repo: "nihongo-renshuu",
      base_sha: "b3",
      items: [{ pr: 4, head_sha: "s4", paths: ["src/d.ts"] }],
      attempt: 1,
      started: now - 3600_000,
      state: "superseded",
      pr: 104,
    },
    {
      id: "recent-hold",
      repo: "spoty-stats",
      base_sha: "b4",
      items: [{ pr: 5, head_sha: "s5", paths: ["src/e.ts"] }],
      attempt: 1,
      started: now - 1800_000,
      state: "hold",
      message: "Inputs changed",
    },
  ];
  for (const b of batchFixtures) worker.save({ ...b }, b.state, b.message);

  // Seed >12 releases per repo plus a disabled repo.
  for (let i = 0; i < 16; i++) {
    for (const r of ["nihongo-renshuu", "spoty-stats", "asaichi-coffee"]) {
      q.db.run("INSERT INTO releases VALUES(?,?,?)", [
        r,
        "v" + i,
        JSON.stringify({
          repo: r,
          version: "v" + i,
          state: i === 15 && r === "spoty-stats" ? "checking" : "done",
          start: now - (20 - i) * 1000,
          pr: i + 1,
          main: "m" + i,
          dev: "d" + i,
          sha: "s" + i,
        }),
      ]);
    }
  }

  // Seed metrics including tied updated timestamps and a disabled repo.
  const metricFixtures = [
    { repo: "nihongo-renshuu", num: 1, sha: "s1", updated: "2026-12-10T10:00:00Z" },
    { repo: "spoty-stats", num: 2, sha: "s2", updated: "2026-12-10T10:00:00Z" },
    { repo: "nihongo-renshuu", num: 4, sha: "s4", updated: "2026-12-11T10:00:00Z" },
    { repo: "asaichi-coffee", num: 3, sha: "s3", updated: "2026-12-12T10:00:00Z" },
  ];
  for (const m of metricFixtures) {
    q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
      m.repo,
      m.num,
      JSON.stringify({
        ...m,
        title: "PR " + m.num,
        base: "develop",
        state: "OPEN",
        draft: false,
        reviewed: false,
        modified: false,
        rejected: false,
      }),
    ]);
  }

  // Verify byte-identical Dashboard.snapshot() against baseline full-scan implementation.
  const prRepos = panel.scopes;
  const enabled = new Set<string>(enabledRepos);
  const baselineRecent = releases.list().filter((r) => enabled.has(r.repo));
  const baselineReleases = enabledRepos
    .flatMap((r) => baselineRecent.filter((x) => x.repo === r).slice(0, 12))
    .sort((a, b) => b.start - a.start)
    .map(dashboardRelease);
  const baselineHistory = worker.all().filter((b) => enabled.has(b.repo));
  const baselineSelectors = enabledRepos
    .filter((repo) => worker.selectors.configured(repo))
    .map((repo) => worker.selectors.view(repo));
  const baselineLimits = new Map(baselineSelectors.map((s) => [s.repo, s.settings]));
  const { paused, caps } = worker.controls.read();
  const allBatches = worker.all();
  const baselineQuota = {
    ...quota(allBatches, enabledRepos, now, worker.controls.read(), worker.controls.stops()),
    activeRepos: allBatches
      .filter((b) => ["awaiting", "checking", "merging", "closing"].includes(b.state))
      .map((b) => b.repo),
  };
  const baselineStopped = worker.controls.stops().filter((s) => s === "*" || prRepos.includes(s));
  const baselineResolutions = new BlockResolutions(worker, panel.metrics);
  const { processing: baselineProcessing, turns } = processingFor({
    history: baselineHistory,
    batchRepos: enabledRepos,
    quota: baselineQuota,
    stopped: baselineStopped,
    worker,
    publishing: baselineRecent.filter(publishing).map((r) => r.repo),
  });
  const baselineRows = classify(
    panel.metrics.rows().filter((r) => prRepos.includes(r.repo)),
    baselineHistory,
  ).map((row) => {
    const activeRow =
      row.state === "OPEN" &&
      !row.integrated &&
      !row.draft &&
      !row.rejected &&
      row.base === "develop";
    let reviewAction: { status: string; error?: string | null } | undefined;
    if (
      activeRow &&
      enabledRepos.includes(row.repo) &&
      row.scope?.status !== "sensitive" &&
      row.scope?.status !== "waiting"
    ) {
      const target = reviewTarget(baselineHistory, row);
      if (target) {
        const request = worker.requests.get(row);
        const recovery = target.parent?.recovery?.find((i) => i.pr === row.num);
        if (
          request?.error === null ||
          (recovery?.status === "queued" && recovery.sha === row.sha)
        ) {
          reviewAction = { status: "queued" };
        } else if (paused || worker.controls.stopped(row.repo) || caps[row.repo] === 0) {
          reviewAction = { status: "paused" };
        } else {
          reviewAction = { status: "ready", error: request?.error };
        }
      }
    }
    const canMerge =
      activeRow &&
      row.repo === ownRepo &&
      !row.conflict &&
      (row.codexReview === "CLEAN" || row.codexReview === "APPROVED") &&
      row.reviewDecision !== "REVIEW_REQUIRED" &&
      row.reviewDecision !== "CHANGES_REQUESTED" &&
      !paused &&
      !worker.controls.stopped(ownRepo);
    const enriched = {
      ...row,
      resolution:
        enabledRepos.includes(row.repo) && row.repo !== ownRepo
          ? baselineResolutions.action(baselineHistory, row)
          : undefined,
      reviewAction,
      canMerge,
    };
    const { scope, ...view } = enriched;
    return {
      ...view,
      processing: baselineProcessing(enriched),
      preliminary: preliminaryWith(row.preliminary, baselineLimits.get(row.repo)),
    };
  });
  const baselineStamps = panel.metrics.stamps().filter((r) => prRepos.includes(r.repo));
  const baselineRecordedSync = new Map(
    panel.metrics
      .syncStatuses()
      .filter((r) => prRepos.includes(r.repo))
      .map((r) => [r.repo, r]),
  );
  const baselineSync = prRepos.map((repo) => {
    const rec = baselineRecordedSync.get(repo);
    const fetchedStamp = baselineStamps.find((s) => s.repo === repo)?.stamp ?? null;
    if (worker.controls.stopped(repo)) {
      return {
        repo,
        state: "paused" as const,
        stamp: fetchedStamp,
        error: null,
      };
    }
    if (rec && rec.state !== "paused") return rec;
    return {
      repo,
      state: "ok" as const,
      stamp: fetchedStamp,
      error: null,
    };
  });

  const baselineBatches = batchSummaries(baselineHistory).map((batch, i) => ({
    ...batch,
    recoveryEligibility:
      batch.state === "hold" && enabledRepos.includes(batch.repo)
        ? worker.recoveryEligibility(baselineHistory[i])
        : undefined,
  }));
  const baselineCurrentBatches = queryBatches(
    baselineBatches,
    baselineRows,
    new URLSearchParams({ latest: "1" }),
  );
  const baselineInitialPRs = queryPRs(
    baselineRows,
    baselineBatches,
    new URLSearchParams({ integrated: "0", hideDiscarded: "1" }),
    new Set<string>(enabledRepos),
  );
  const baselineTurns = turns(baselineRows);
  const baselineIncludedBatchIds = new Set(baselineCurrentBatches.items.map((b) => b.id));
  const baselineBatchById = new Map(baselineBatches.map((b) => [b.id, b]));
  const baselineTurnBatches: Record<string, (typeof baselineBatches)[number]> = {};
  for (const turn of baselineTurns) {
    if (turn.batchId && !baselineIncludedBatchIds.has(turn.batchId)) {
      const b = baselineBatchById.get(turn.batchId);
      if (b) baselineTurnBatches[turn.batchId] = b;
    }
  }
  const baselineSnapshot = {
    prRepos,
    projectSettings: [
      { repo: "nihongo-renshuu", ci: "auto", workflows: [{ file: "ci.yml", jobs: ["Verify"] }] },
      {
        repo: "spoty-stats",
        ci: "auto",
        workflows: [{ file: "deployment-persistence.yml", jobs: ["verify"] }],
      },
    ],
    merges: { items: [], total: 0, page: 0, pageSize: 10, pages: 1, pending: prRepos },
    oldestPR: {
      "nihongo-renshuu": {
        num: 4,
        reason: "Faltan datos de archivos. Esperando la sincronización de GitHub.",
      },
    },
    rows: baselineInitialPRs.items,
    rowsTotal: baselineInitialPRs.total,
    unmergedTotal: baselineInitialPRs.unmergedTotal,
    integratedTotal: baselineInitialPRs.integratedTotal,
    prBatches: baselineInitialPRs.batches,
    turns: baselineTurns,
    turnBatches: baselineTurnBatches,
    batchProgress: [
      {
        repo: "spoty-stats",
        eligible: 0,
        waitingForLoop: 0,
        reason: "El proyecto está preparando una release.",
        blocked: true,
      },
    ],
    currentBatches: baselineCurrentBatches.items,
    currentBatchesTotal: baselineCurrentBatches.total,
    // This inventory has completed attempts and a hold, with no ongoing batch.
    projectMap: {
      items: [],
      total: 0,
      page: 0,
      pageSize: 4,
      pages: 1,
      unblockCount: 0,
      unblockTargets: [],
    },
    batchResults: {
      items: baselineCurrentBatches.items.filter((b) => b.state === "done"),
      total: baselineBatches.filter((b) => b.state === "done").length,
      failedCount: 1,
      waitingCount: 0,
    },
    unblockTargets: baselineCurrentBatches.unblockTargets,
    unblockCount: baselineCurrentBatches.unblockCount,
    summary: computeSummary(prRepos, baselineRows, baselineBatches),
    processingCounts: computeProcessingCounts(prRepos, baselineRows, baselineBatches),
    charts: computeCharts(prRepos, baselineRows),
    batchRepos: enabledRepos,
    selectors: baselineSelectors,
    quota: baselineQuota,
    stopped: baselineStopped,
    loopRepos: panel.loops?.repos ?? [],
    loopCapacity: panel.loops?.capacity(),
    onboarding: panel.onboarding,
    stamps: baselineStamps,
    sync: baselineSync,
    worker: publicStatus(panel.lastTick, {
      configured: panel.configured,
      paused: worker.controls.stopped("*"),
    }),
    repos: enabledRepos,
    publish: ["nihongo-renshuu"],
    releaseSettings: releases.policies.view(["nihongo-renshuu"]),
    releases: baselineReleases,
    githubOwner: "franprince",
    repoSlugs: { "brave-video-downloader": "video-downloader-plugin" },
    dependabot: { active: [], recent: [], deferredRepos: [] },
    apiQuotas: apiQuotas.snapshot(),
    githubRetryAt: 0,
    csrf: "csrf-token",
  };
  const actualSnapshot = panel.snapshot("csrf-token");
  expect(JSON.stringify(actualSnapshot)).toBe(JSON.stringify(baselineSnapshot));

  // Verify quota tie-breaking when neither repo has a recent batch in the 24h window.
  const futureNow = now + 72 * 3600_000;
  const expectedQuota = quota(
    worker.all(),
    enabledRepos,
    futureNow,
    worker.controls.read(),
    worker.controls.stops(),
  );
  const indexedQuota = quota(
    worker.quotaInputs(futureNow - 86_400_000, enabledRepos),
    enabledRepos,
    futureNow,
    worker.controls.read(),
    worker.controls.stops(),
  );
  expect(indexedQuota).toEqual(expectedQuota);
  // Also verify quotaInputs without explicit repos argument.
  expect(
    quota(
      worker.quotaInputs(futureNow - 86_400_000),
      enabledRepos,
      futureNow,
      worker.controls.read(),
      worker.controls.stops(),
    ),
  ).toEqual(expectedQuota);

  expect(worker.supersededPRs("nihongo-renshuu")).toEqual(new Set([104]));
  expect(releases.listActive(enabledRepos).map((r) => `${r.repo}:${r.version}`)).toEqual([
    "spoty-stats:v15",
  ]);
});

test("large dataset worker tick executes zero full-table scans and stays bounded", async () => {
  const q = new Queue();
  const api = () => async (path: string) => {
    if (path.startsWith("pulls?")) return [];
    if (path === "branches/develop") return { commit: { sha: "devsha" } };
    return [];
  };
  const worker = new Worker(q, api);
  const releases = new Releases(q.db, api);
  const now = Date.now();

  q.db.transaction(() => {
    const insBatch = q.db.prepare("INSERT INTO batches VALUES(?,?)");
    for (let i = 0; i < 5000; i++) {
      const repo = repos[i % repos.length];
      insBatch.run(
        "batch-" + i,
        JSON.stringify({
          id: "batch-" + i,
          repo,
          base_sha: "base" + i,
          items: [{ pr: i + 1, head_sha: "sha" + i, paths: ["src/a.ts"] }],
          attempt: 1,
          started: now - (5000 - i) * 3600_000,
          state: i % 100 === 0 ? "superseded" : "done",
          pr: 10000 + i,
        }),
      );
    }
    const insRel = q.db.prepare("INSERT INTO releases VALUES(?,?,?)");
    for (let i = 0; i < 2000; i++) {
      const repo = repos[i % repos.length];
      insRel.run(
        repo,
        "v" + i,
        JSON.stringify({
          repo,
          version: "v" + i,
          state: "done",
          start: now - (2000 - i) * 3600_000,
          pr: i + 1,
          main: "m" + i,
          dev: "d" + i,
          sha: "s" + i,
        }),
      );
    }
  })();

  // Spy on SQLite queries executed during a full 2-minute tick.
  const executedSql: string[] = [];
  let totalRowsReturned = 0;
  const origQuery = q.db.query.bind(q.db);
  const origPrepare = q.db.prepare.bind(q.db);
  const wrapStmt = <T extends ReturnType<typeof origQuery>>(sql: string, stmt: T): T => {
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = new Proxy(origAll, {
      apply(allTarget, allCtx, allArgs: SQLQueryBindings[]) {
        executedSql.push(sql);
        const res = Reflect.apply(allTarget, allCtx, allArgs);
        totalRowsReturned += res.length;
        return res;
      },
    });
    stmt.get = new Proxy(origGet, {
      apply(getTarget, getCtx, getArgs: SQLQueryBindings[]) {
        executedSql.push(sql);
        const res = Reflect.apply(getTarget, getCtx, getArgs);
        if (res) totalRowsReturned += 1;
        return res;
      },
    });
    return stmt;
  };
  q.db.query = new Proxy(origQuery, {
    apply(target, ctx, args: Parameters<typeof origQuery>) {
      return wrapStmt(args[0], target.apply(ctx, args));
    },
  });
  q.db.prepare = new Proxy(origPrepare, {
    apply(target, ctx, args: Parameters<typeof origPrepare>) {
      return wrapStmt(args[0], target.apply(ctx, args));
    },
  });

  let elapsedMs: number;
  try {
    const t0 = performance.now();
    await releases.tick(repos, new Date(now));
    releases.listActive();
    await worker.tick(repos, repos);
    worker.budget(repos);
    elapsedMs = performance.now() - t0;
  } finally {
    // Restore original methods before running EXPLAIN QUERY PLAN checks.
    q.db.query = origQuery;
    q.db.prepare = origPrepare;
  }

  // Every query against batches or releases must use an index (no full-table SCAN).
  const batchOrReleaseSql = executedSql.filter((sql) => /\bFROM\s+(batches|releases)\b/i.test(sql));
  expect(batchOrReleaseSql.length).toBeGreaterThan(0);
  expect(batchOrReleaseSql.length).toBeLessThan(40);
  for (const sql of new Set(batchOrReleaseSql)) {
    const paramCount = (sql.match(/\?/g) || []).length;
    const dummyParams = Array(paramCount).fill("nihongo-renshuu");
    const plan = explain(q.db, sql, ...dummyParams).join(" | ");
    expect(plan).not.toMatch(/\bSCAN\s+(batches|releases)\b(?!\s+USING\s+(?:COVERING\s+)?INDEX)/);
  }

  // Returned rows across the entire tick must be bounded well below the 7,000 stored rows.
  expect(totalRowsReturned).toBeLessThan(200);
  expect(elapsedMs).toBeLessThan(50);
});

test("repo-filtered batch queries handle empty lists, deduplicate repos, and preserve index plans", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const now = Date.now();

  const fixtures: Batch[] = [
    {
      id: "nihongo-done",
      repo: "nihongo-renshuu",
      base_sha: "b1",
      items: [{ pr: 1, head_sha: "s1", paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 4000,
      state: "done",
      pr: 11,
    },
    {
      id: "nihongo-hold",
      repo: "nihongo-renshuu",
      base_sha: "b2",
      items: [{ pr: 2, head_sha: "s2", paths: ["src/b.ts"] }],
      attempt: 1,
      started: now - 3000,
      state: "hold",
    },
    {
      id: "spoty-waiting",
      repo: "spoty-stats",
      base_sha: "b3",
      items: [{ pr: 3, head_sha: "s3", paths: ["src/c.ts"] }],
      attempt: 1,
      started: now - 2000,
      state: "waiting",
    },
    {
      id: "spoty-done",
      repo: "spoty-stats",
      base_sha: "b4",
      items: [{ pr: 4, head_sha: "s4", paths: ["src/d.ts"] }],
      attempt: 1,
      started: now - 1000,
      state: "done",
      pr: 14,
    },
    {
      id: "other-waiting",
      repo: "asaichi-coffee",
      base_sha: "b5",
      items: [{ pr: 5, head_sha: "s5", paths: ["src/e.ts"] }],
      attempt: 1,
      started: now - 500,
      state: "waiting",
    },
  ];
  for (const b of fixtures) worker.save({ ...b }, b.state);

  // Empty repo arrays must short-circuit without querying.
  expect(worker.listForRepos([])).toEqual([]);
  expect(worker.findHeld([])).toEqual([]);
  expect(worker.findWaiting([])).toEqual([]);

  // Duplicate repo entries must deduplicate parameters and preserve exact results and ordering.
  const executed: { sql: string; params: SQLQueryBindings[] }[] = [];
  const origQuery = q.db.query.bind(q.db);
  q.db.query = new Proxy(origQuery, {
    apply(target, ctx, args: Parameters<typeof origQuery>) {
      const [sql] = args;
      const stmt = target.apply(ctx, args);
      const origAll = stmt.all.bind(stmt);
      stmt.all = new Proxy(origAll, {
        apply(allTarget, allCtx, allArgs: SQLQueryBindings[]) {
          executed.push({ sql, params: allArgs });
          return Reflect.apply(allTarget, allCtx, allArgs);
        },
      });
      return stmt;
    },
  });

  const dupRepos = ["nihongo-renshuu", "spoty-stats", "nihongo-renshuu", "spoty-stats"];
  try {
    expect(worker.listForRepos(dupRepos).map((b) => b.id)).toEqual([
      "spoty-done",
      "spoty-waiting",
      "nihongo-hold",
      "nihongo-done",
    ]);
    expect(worker.findHeld(dupRepos).map((b) => b.id)).toEqual(["spoty-waiting", "nihongo-hold"]);
    expect(worker.findWaiting(dupRepos).map((b) => b.id)).toEqual(["spoty-waiting"]);
  } finally {
    q.db.query = origQuery;
  }

  // Each query bound only the 2 deduplicated repos and used SQLite expression indexes.
  expect(executed).toHaveLength(3);
  const expectedIndexes = [
    "idx_batches_repo (",
    "idx_batches_repo_state",
    "idx_batches_repo_state",
  ];
  for (const [index, { sql, params }] of executed.entries()) {
    expect(params).toEqual(["nihongo-renshuu", "spoty-stats"]);
    expect((sql.match(/\?/g) || []).length).toBe(2);
    const plan = explain(q.db, sql, ...params).join(" | ");
    expect(plan).toContain(`USING INDEX ${expectedIndexes[index]}`);
  }
});

test("Dashboard.snapshot() executes O(1) SQLite queries as open PR count scales and skips unused tables", () => {
  const countSnapshotQueries = (openBatchPRs: number, openCodexPRs: number) => {
    const q = new Queue();
    const worker = new Worker(q);
    const releases = new Releases(q.db);
    const allRepos = [...repos, ownRepo];
    const panel = new Dashboard(
      worker,
      releases,
      allRepos,
      repos,
      new GitHubLogin({ client: "c", key: "k", owner: "1" }),
      repos,
    );
    panel.lastTick = Date.now();
    const now = Date.now();

    q.db.transaction(() => {
      const insBatch = q.db.prepare("INSERT INTO batches VALUES(?,?)");
      for (let i = 0; i < 40; i++) {
        const repo = repos[i % repos.length];
        insBatch.run(
          "b-" + i,
          JSON.stringify({
            id: "b-" + i,
            repo,
            base_sha: "base" + i,
            items: [{ pr: i + 1, head_sha: "sha" + i, paths: ["src/a.ts"] }],
            attempt: 1,
            started: now - (40 - i) * 60_000,
            state: i % 3 === 0 ? "hold" : "done",
            pr: i % 3 === 0 ? undefined : 1000 + i,
            message: i % 3 === 0 ? "Inputs changed" : undefined,
          }),
        );
      }
      const insMetric = q.db.prepare("INSERT INTO metrics VALUES(?,?,?)");
      for (let i = 0; i < openBatchPRs; i++) {
        const repo = repos[i % repos.length];
        const num = i + 1;
        const sha = "a".repeat(36) + String(i).padStart(4, "0");
        insMetric.run(
          repo,
          num,
          JSON.stringify({
            repo,
            num,
            title: "PR " + num,
            sha,
            base: "develop",
            updated: new Date(now - i * 1000).toISOString(),
            state: "OPEN",
            draft: false,
            conflict: i % 4 === 0,
            scope: { status: "ok" },
            reviewed: false,
            modified: false,
            rejected: false,
          }),
        );
      }
      for (let i = 0; i < openCodexPRs; i++) {
        const num = 500 + i;
        const sha = "b".repeat(36) + String(i).padStart(4, "0");
        insMetric.run(
          ownRepo,
          num,
          JSON.stringify({
            repo: ownRepo,
            num,
            title: "Orchestrator PR " + num,
            sha,
            base: "develop",
            updated: new Date(now - i * 1000).toISOString(),
            state: "OPEN",
            draft: false,
            conflict: false,
            scope: { status: "ok" },
            reviewed: false,
            modified: false,
            rejected: false,
          }),
        );
      }
    })();

    const executedSql: string[] = [];
    const wrapped = new WeakSet<object>();
    const origQuery = q.db.query.bind(q.db);
    const origPrepare = q.db.prepare.bind(q.db);
    const wrapStmt = <T extends ReturnType<typeof origQuery>>(sql: string, stmt: T): T => {
      if (wrapped.has(stmt)) return stmt;
      wrapped.add(stmt);
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      stmt.all = new Proxy(origAll, {
        apply(allTarget, allCtx, allArgs: SQLQueryBindings[]) {
          executedSql.push(sql);
          return Reflect.apply(allTarget, allCtx, allArgs);
        },
      });
      stmt.get = new Proxy(origGet, {
        apply(getTarget, getCtx, getArgs: SQLQueryBindings[]) {
          executedSql.push(sql);
          return Reflect.apply(getTarget, getCtx, getArgs);
        },
      });
      return stmt;
    };
    q.db.query = new Proxy(origQuery, {
      apply(target, ctx, args: Parameters<typeof origQuery>) {
        return wrapStmt(args[0], target.apply(ctx, args));
      },
    });
    q.db.prepare = new Proxy(origPrepare, {
      apply(target, ctx, args: Parameters<typeof origPrepare>) {
        return wrapStmt(args[0], target.apply(ctx, args));
      },
    });

    try {
      panel.snapshot("csrf");
    } finally {
      q.db.query = origQuery;
      q.db.prepare = origPrepare;
    }
    return executedSql;
  };

  const small = countSnapshotQueries(10, 5);
  const large = countSnapshotQueries(100, 25);
  expect(large.length).toBe(small.length);
  // The history reads a scoped count, one page and the import cursors, regardless of PR count.
  const history = large.filter((s) => /\bgithub_merge(s|_history)\b/i.test(s));
  expect(history).toHaveLength(3);
  expect(large.length - history.length).toBeLessThan(30);
  expect(large.filter((s) => /\brelease_settings\b/i.test(s))).toHaveLength(1);
  expect(large.filter((s) => /\breview_requests\b/i.test(s)).length).toBe(1);
  expect(large.filter((s) => /\borchestrator_reviews\b/i.test(s)).length).toBe(1);
  expect(large.filter((s) => /\bpauses\b/i.test(s)).length).toBeLessThanOrEqual(2);

  // Skip loading review_requests and orchestrator_reviews when no open row needs them.
  const noCodex = countSnapshotQueries(10, 0);
  expect(noCodex.filter((s) => /\borchestrator_reviews\b/i.test(s)).length).toBe(0);
  expect(noCodex.filter((s) => /\breview_requests\b/i.test(s)).length).toBe(1);

  const noBatch = countSnapshotQueries(0, 5);
  expect(noBatch.filter((s) => /\breview_requests\b/i.test(s)).length).toBe(0);
  expect(noBatch.filter((s) => /\borchestrator_reviews\b/i.test(s)).length).toBe(1);
});

test("reviewRows() pre-indexed and batched output matches unindexed baseline across edge cases", () => {
  const runCase = (pauseScope?: string) => {
    const q = new Queue();
    const worker = new Worker(q);
    const releases = new Releases(q.db);
    const enabledRepos = ["nihongo-renshuu", "spoty-stats", ownRepo];
    const batchRepos = ["nihongo-renshuu", "spoty-stats"];
    const panel = new Dashboard(
      worker,
      releases,
      enabledRepos,
      ["nihongo-renshuu"],
      new GitHubLogin({ client: "c", key: "k", owner: "1" }),
      batchRepos,
    );
    panel.lastTick = Date.now();
    const now = Date.now();

    if (pauseScope) {
      q.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [pauseScope, now - 1000]);
    }

    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);
    const sha3 = "3".repeat(40);
    const sha4 = "4".repeat(40);
    const sha5 = "5".repeat(40);
    const shaOld = "0".repeat(40);
    const shaOlder = "9".repeat(40);

    const batches: Batch[] = [
      {
        id: "b-dup-pr",
        repo: "nihongo-renshuu",
        base_sha: "base1",
        // Same PR listed twice in one batch to verify deduplication in indexHistory().
        items: [
          { pr: 11, head_sha: sha1, paths: ["src/a.ts"] },
          { pr: 11, head_sha: sha1, paths: ["src/b.ts"] },
        ],
        attempt: 1,
        started: now - 300_000,
        state: "hold",
        message: "Blocked",
        reviewVerdict: "blocked",
        primaryReviews: [
          {
            pr: 11,
            head_sha: sha1,
            reviewer: "opus",
            reasons: [],
            verdict: "blocked",
            sha256: "test",
            primary: {
              model: "opus",
              durationMs: 1,
              verdict: "block",
              path: "src/a.ts",
              reason: "test",
            },
            validation: {
              model: "opus",
              durationMs: 1,
              verdict: "confirm",
              path: "src/a.ts",
              reason: "test",
            },
          },
        ],
      },
      {
        id: "b-obs",
        repo: "spoty-stats",
        base_sha: "base2",
        items: [{ pr: 12, head_sha: sha2, paths: ["src/c.ts"] }],
        attempt: 1,
        started: now - 200_000,
        state: "hold",
        message: "Observing",
        recovery: [
          {
            pr: 12,
            sha: sha2,
            status: "observing",
            reason: "observing",
          },
        ],
      },
      {
        id: "b-queued-conflict",
        repo: "nihongo-renshuu",
        base_sha: "base3",
        items: [{ pr: 13, head_sha: sha3, paths: ["src/d.ts"] }],
        attempt: 1,
        started: now - 100_000,
        state: "hold",
        message: "Blocked",
        reviewVerdict: "blocked",
        recovery: [
          {
            pr: 13,
            sha: sha3,
            status: "queued",
            reason: "queued",
          },
        ],
        primaryReviews: [
          {
            pr: 13,
            head_sha: sha3,
            reviewer: "opus",
            reasons: [],
            verdict: "blocked",
            sha256: "test",
            primary: {
              model: "opus",
              durationMs: 1,
              verdict: "block",
              path: "src/a.ts",
              reason: "test",
            },
            validation: {
              model: "opus",
              durationMs: 1,
              verdict: "confirm",
              path: "src/a.ts",
              reason: "test",
            },
          },
        ],
      },
    ];
    for (const b of batches) worker.save({ ...b }, b.state, b.message);

    // Seed review_requests (one queued, one errored).
    q.db.run("INSERT INTO review_requests(repo,num,sha,error,astraBatch) VALUES(?,?,?,?,?)", [
      "nihongo-renshuu",
      11,
      sha1,
      "Previous failure",
      "b-dup-pr",
    ]);
    q.db.run("INSERT INTO review_requests(repo,num,sha,error,astraBatch) VALUES(?,?,?,?,?)", [
      "spoty-stats",
      14,
      sha4,
      null,
      null,
    ]);

    // Seed orchestrator_reviews (exact match, older receipts with different requested timestamps, unknown receipt).
    q.db.run("INSERT INTO orchestrator_reviews(num,sha,requested,comment_id) VALUES(?,?,?,?)", [
      21,
      shaOlder,
      now - 5000,
      100,
    ]);
    q.db.run("INSERT INTO orchestrator_reviews(num,sha,requested,comment_id) VALUES(?,?,?,?)", [
      21,
      shaOld,
      now - 2000,
      200,
    ]);
    q.db.run("INSERT INTO orchestrator_reviews(num,sha,requested,comment_id) VALUES(?,?,?,?)", [
      22,
      sha5,
      now - 1000,
      null,
    ]);
    q.db.run("INSERT INTO orchestrator_reviews(num,sha,requested,comment_id) VALUES(?,?,?,?)", [
      22,
      shaOld,
      now - 500,
      300,
    ]);

    const rows = [
      {
        repo: "nihongo-renshuu",
        num: 11,
        title: "Blocked conflict PR",
        sha: sha1,
        base: "develop",
        updated: "2026-12-18T10:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: true,
        scope: { status: "ok" },
        reviewed: false,
        modified: false,
        rejected: false,
      },
      {
        repo: "spoty-stats",
        num: 12,
        title: "Observing PR",
        sha: sha2,
        base: "develop",
        updated: "2026-12-18T09:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: false,
        scope: { status: "ok" },
        reviewed: false,
        modified: false,
        rejected: false,
      },
      {
        repo: "nihongo-renshuu",
        num: 13,
        title: "Queued recovery conflict PR",
        sha: sha3,
        base: "develop",
        updated: "2026-12-18T08:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: true,
        scope: { status: "ok" },
        reviewed: false,
        modified: false,
        rejected: false,
      },
      {
        repo: "spoty-stats",
        num: 14,
        title: "Queued request PR",
        sha: sha4,
        base: "develop",
        updated: "2026-12-18T07:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: false,
        scope: { status: "ok" },
        reviewed: false,
        modified: false,
        rejected: false,
      },
      {
        repo: ownRepo,
        num: 21,
        title: "Orchestrator PR with prior receipts",
        sha: sha5,
        base: "develop",
        updated: "2026-12-18T06:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: false,
        scope: { status: "ok" },
        reviewed: false,
        modified: false,
        rejected: false,
      },
      {
        repo: ownRepo,
        num: 22,
        title: "Orchestrator PR with exact unknown receipt and newer other SHA",
        sha: sha5,
        base: "develop",
        updated: "2026-12-18T05:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: false,
        scope: { status: "ok" },
        reviewed: false,
        modified: false,
        rejected: false,
      },
      {
        repo: ownRepo,
        num: 23,
        title: "Orchestrator clean PR",
        sha: sha5,
        base: "develop",
        updated: "2026-12-18T04:00:00Z",
        state: "OPEN",
        draft: false,
        conflict: false,
        scope: { status: "ok" },
        codexReview: "CLEAN",
        reviewed: true,
        modified: false,
        rejected: false,
      },
    ];
    for (const r of rows) {
      q.db.run("INSERT INTO metrics VALUES(?,?,?)", [r.repo, r.num, JSON.stringify(r)]);
    }

    // Verify indexHistory deduplicates per batch and matches history.filter().
    const history = worker.all().filter((b) => enabledRepos.includes(b.repo));
    const idx = indexHistory(history);
    expect(idx.byPr.get("nihongo-renshuu:11")).toEqual(
      history.filter((b) => b.repo === "nihongo-renshuu" && b.items.some((i) => i.pr === 11)),
    );

    // Compute unindexed baseline rows using the original per-row SQLite + history.find/filter logic.
    const { paused, caps } = worker.controls.read();
    const baselineResolutions = new BlockResolutions(worker, panel.metrics);
    const baselineCodex = new OrchestratorReviews(q.db, worker.controls);
    const metricRows = panel.metrics.rowsForRepos(panel.scopes);
    const expectedRows = classify(metricRows, history).map((row) => {
      const active =
        row.state === "OPEN" &&
        !row.integrated &&
        !row.draft &&
        !row.rejected &&
        row.base === "develop";
      const canMerge =
        active &&
        row.repo === ownRepo &&
        !row.conflict &&
        (row.codexReview === "CLEAN" || row.codexReview === "APPROVED") &&
        row.reviewDecision !== "REVIEW_REQUIRED" &&
        row.reviewDecision !== "CHANGES_REQUESTED" &&
        !paused &&
        !worker.controls.stopped(ownRepo);
      let reviewAction: any;
      if (active) {
        if (row.repo === ownRepo) {
          reviewAction = baselineCodex.action(row);
        } else if (
          batchRepos.includes(row.repo) &&
          row.scope?.status !== "sensitive" &&
          row.scope?.status !== "waiting"
        ) {
          const target = reviewTarget(history, row);
          if (target) {
            const request = worker.requests.get(row);
            const recovery = target.parent?.recovery?.find((i) => i.pr === row.num);
            if (
              request?.error === null ||
              (recovery?.status === "queued" && recovery.sha === row.sha)
            )
              reviewAction = { status: "queued" };
            else if (paused || worker.controls.stopped(row.repo) || caps[row.repo] === 0)
              reviewAction = { status: "paused" };
            else reviewAction = { status: "ready", error: request?.error };
          }
        }
      }
      const resolution =
        batchRepos.includes(row.repo) && row.repo !== ownRepo
          ? baselineResolutions.action(history, row)
          : undefined;
      const blockedConflict =
        row.conflict &&
        !reviewAction &&
        (resolution?.status === "blocked" || resolution?.status === "manual") &&
        caps[row.repo] !== 0 &&
        !history
          .find((b) => b.id === resolution.batch)
          ?.recovery?.some((i) => i.pr === row.num && i.status === "queued");
      const canFix =
        active &&
        row.conflict &&
        row.scope?.status === "ok" &&
        !paused &&
        !worker.controls.stopped(row.repo) &&
        row.reviewDecision !== "CHANGES_REQUESTED" &&
        (row.repo === ownRepo || reviewAction?.status === "ready" || blockedConflict);
      const conflictFix = canFix
        ? {
            ...panel.conflicts.status(row),
            models: worker.conflictModels.options(row.repo),
          }
        : undefined;
      const updating =
        conflictFix && ["applying", "applied", "unknown"].includes(conflictFix.result);
      return {
        ...row,
        conflictFix,
        resolution:
          updating || (row.conflict && resolution?.status === "manual") ? undefined : resolution,
        reviewAction: updating ? undefined : reviewAction,
        canMerge,
      };
    });

    const actualRows = (panel as any).reviewRows(history, metricRows);
    expect(JSON.stringify(actualRows)).toBe(JSON.stringify(expectedRows));

    // Also verify exact SHA precedence over newer requested timestamp on PR #22,
    // and latest requested fallback on PR #21.
    const pr21 = actualRows.find((r: any) => r.num === 21);
    expect(pr21.reviewAction).toEqual({
      kind: "codex",
      status: pauseScope === "*" || pauseScope === ownRepo ? "paused" : "ready",
      previous: { sha: shaOld, commentId: 200, requested: now - 2000 },
    });
    const pr22 = actualRows.find((r: any) => r.num === 22);
    expect(pr22.reviewAction).toEqual({
      kind: "codex",
      status: "unknown",
      commentId: undefined,
      requested: now - 1000,
    });
  };

  runCase();
  runCase("nihongo-renshuu");
  runCase("*");
});

test("newerBatchLookup and canRetryCI(b, ctx) match live SQLite queries across edge cases", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const now = Date.now();

  const makeRetryable = (id: string, repo: string, prs: number[]): Batch => ({
    id,
    repo,
    base_sha: shaA,
    head: shaB,
    pr: 500 + prs[0],
    session: `sess-${id}`,
    reviewVerdict: "ok",
    items: prs.map((pr) => ({ pr, head_sha: shaB, paths: ["src/a.ts"] })),
    attempt: 1,
    started: now - 600_000,
    state: "hold",
    message: "CI timeout",
  });

  const runScenario = (opts: { paused?: boolean; stopScope?: string }) => {
    const q = new Queue();
    const worker = new Worker(q);
    const batches: Batch[] = [
      // Empty items batch (oldest)
      {
        id: "empty-items",
        repo: "nihongo-renshuu",
        base_sha: shaA,
        head: shaB,
        items: [],
        attempt: 1,
        started: now - 900_000,
        state: "hold",
        message: "CI timeout",
      },
      // Duplicate PRs inside one batch, later superseded
      makeRetryable("dup-superseded", "nihongo-renshuu", [10, 10]),
      // Multi-item batch where only one PR (12) is superseded
      makeRetryable("partial-superseded", "nihongo-renshuu", [11, 12]),
      // Same PR number (10) in another repo - must NOT be superseded by nihongo-renshuu
      makeRetryable("other-repo-same-pr", "spoty-stats", [10]),
      // Batch blocked by pending review request
      makeRetryable("pending-req", "nihongo-renshuu", [20]),
      // Batch with rejected review request (error IS NOT NULL) - still retryable
      makeRetryable("rejected-req", "nihongo-renshuu", [21]),
      // Eligible batch with duplicate PRs that is newest
      makeRetryable("dup-newest", "nihongo-renshuu", [30, 30]),
      // Newer batch that supersedes PR 10 and PR 12 on nihongo-renshuu
      {
        id: "newer-nihongo",
        repo: "nihongo-renshuu",
        base_sha: shaA,
        head: shaB,
        pr: 999,
        items: [
          { pr: 10, head_sha: shaB, paths: ["src/a.ts"] },
          { pr: 12, head_sha: shaB, paths: ["src/b.ts"] },
        ],
        attempt: 1,
        started: now - 100_000,
        state: "done",
      },
    ];
    for (const b of batches) worker.save({ ...b }, b.state, b.message);

    worker.requests.enqueue({ repo: "nihongo-renshuu", num: 20, sha: shaB });
    worker.requests.enqueue({ repo: "nihongo-renshuu", num: 21, sha: shaB });
    worker.requests.reject({ repo: "nihongo-renshuu", num: 21, sha: shaB }, "stale");

    if (opts.paused) {
      const cur = worker.controls.read();
      worker.controls.change(
        new URLSearchParams({ action: "pause", revision: String(cur.revision) }),
        repos,
      );
    }
    if (opts.stopScope) {
      const cur = worker.controls.read();
      worker.controls.change(
        new URLSearchParams({
          action: "stop",
          scope: opts.stopScope,
          revision: String(cur.revision),
        }),
        repos,
      );
    }

    const history = worker.all();
    const hasNewerBatch = newerBatchLookup(history);
    const controlState = worker.controls.read();
    const stopSet = new Set(worker.controls.stops());
    const pendingKeys = worker.requests.pendingKeys();
    const ctx: RetryCIContext = {
      paused: controlState.paused,
      isStopped: (repo) => stopSet.has("*") || stopSet.has(repo),
      hasNewerBatch,
      hasPendingRequest: (repo, pr) => pendingKeys.has(`${repo}:${pr}`),
    };

    for (const b of history) {
      expect(hasNewerBatch(b)).toBe(worker[workerInternal.hasNewerBatchForPRs](b));
      expect(worker.canRetryCI(b, ctx)).toBe(worker.canRetryCI(b));
    }

    // Batch not present in history must return false, matching SQLite rowid > NULL.
    const unknownBatch = makeRetryable("not-in-db", "nihongo-renshuu", [10]);
    expect(hasNewerBatch(unknownBatch)).toBe(
      worker[workerInternal.hasNewerBatchForPRs](unknownBatch),
    );
    expect(hasNewerBatch(unknownBatch)).toBe(false);

    if (!opts.paused && !opts.stopScope) {
      const byId = new Map(history.map((b) => [b.id, b]));
      expect(worker.canRetryCI(byId.get("empty-items")!, ctx)).toBe(false);
      expect(worker.canRetryCI(byId.get("dup-superseded")!, ctx)).toBe(false);
      expect(worker.canRetryCI(byId.get("partial-superseded")!, ctx)).toBe(false);
      expect(worker.canRetryCI(byId.get("other-repo-same-pr")!, ctx)).toBe(true);
      expect(worker.canRetryCI(byId.get("pending-req")!, ctx)).toBe(false);
      expect(worker.canRetryCI(byId.get("rejected-req")!, ctx)).toBe(true);
      expect(worker.canRetryCI(byId.get("dup-newest")!, ctx)).toBe(true);
    }
    q.db.close();
  };

  runScenario({});
  runScenario({ paused: true });
  runScenario({ stopScope: "nihongo-renshuu" });
  runScenario({ stopScope: "*" });
});

test("Dashboard.loadState() keeps SQLite query count and JSON.parse count constant as retryable batches grow", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const enabledRepos = ["nihongo-renshuu", "spoty-stats"];
  const H = 200;

  const measure = (K: number) => {
    const q = new Queue();
    const worker = new Worker(q);
    const releases = new Releases(q.db);
    const panel = new Dashboard(
      worker,
      releases,
      enabledRepos,
      enabledRepos,
      new GitHubLogin({ client: "c", key: "k", owner: "1" }),
      enabledRepos,
    );
    const now = Date.now();
    q.db.transaction(() => {
      q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
        enabledRepos[0],
        1,
        JSON.stringify({
          repo: enabledRepos[0],
          num: 1,
          title: "Open PR",
          sha: shaB,
          base: "develop",
          updated: "2026-12-18T10:00:00Z",
          state: "OPEN",
          draft: false,
          conflict: false,
          scope: { status: "ok" },
          reviewed: false,
          modified: false,
          rejected: false,
        }),
      ]);
      for (let i = 0; i < H; i++) {
        const repo = enabledRepos[i % enabledRepos.length];
        const b: Batch =
          i < K
            ? {
                id: `b-${i}`,
                repo,
                base_sha: shaA,
                head: shaB,
                pr: 1000 + i,
                session: `sess-${i}`,
                reviewVerdict: "ok",
                items: [{ pr: 1000 + i, head_sha: shaB, paths: ["src/a.ts"] }],
                attempt: 1,
                started: now - (H - i) * 1000,
                state: "hold",
                message: "CI timeout",
              }
            : {
                id: `b-${i}`,
                repo,
                base_sha: shaA,
                head: shaB,
                pr: 1000 + i,
                items: [{ pr: 1000 + i, head_sha: shaB, paths: ["src/a.ts"] }],
                attempt: 1,
                started: now - (H - i) * 1000,
                state: "done",
              };
        q.db.run("INSERT INTO batches VALUES(?,?)", [b.id, JSON.stringify(b)]);
      }
    })();

    const origQuery = q.db.query.bind(q.db);
    const origPrepare = q.db.prepare.bind(q.db);
    const origParse = JSON.parse;
    let queries = 0;
    let parses = 0;
    q.db.query = new Proxy(origQuery, {
      apply(target, ctx, args) {
        queries++;
        return Reflect.apply(target, ctx, args);
      },
    });
    q.db.prepare = new Proxy(origPrepare, {
      apply(target, ctx, args) {
        queries++;
        return Reflect.apply(target, ctx, args);
      },
    });
    JSON.parse = (...args) => {
      parses++;
      return origParse(...args);
    };

    try {
      panel.listBatches(new URLSearchParams());
    } finally {
      q.db.query = origQuery;
      q.db.prepare = origPrepare;
      JSON.parse = origParse;
    }

    // Verify retryHead on every batch in loadState() matches uncached Worker.canRetryCI().
    const state = panel[panelInternal.loadState]();
    const byId = new Map(worker.all().map((b) => [b.id, b]));
    let retryableCount = 0;
    for (const item of state.batches) {
      const raw = byId.get(item.id)!;
      const expected = worker.canRetryCI(raw) ? raw.head : undefined;
      expect(item.retryHead).toBe(expected);
      if (item.retryHead) retryableCount++;
    }
    expect(state.batches.length).toBe(H);
    expect(retryableCount).toBe(K);
    q.db.close();
    return { queries, parses };
  };

  const r0 = measure(0);
  const r10 = measure(10);
  const r50 = measure(50);
  const r100 = measure(100);

  expect(r10.queries).toBe(r0.queries);
  expect(r50.queries).toBe(r0.queries);
  expect(r100.queries).toBe(r0.queries);

  expect(r10.parses).toBe(r0.parses);
  expect(r50.parses).toBe(r0.parses);
  expect(r100.parses).toBe(r0.parses);
});

test("projectCIWait, resumeReviewed, and schedule precompute newer-batch checks without N+1 queries", async () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const now = Date.now();
  const enabledRepos = ["nihongo-renshuu", "spoty-stats"];

  // 1. projectCIWait with preloaded hasNewerBatch matches live query and avoids hasNewerBatchForPRs.
  {
    const q = new Queue();
    const worker = new Worker(q);
    const pcSuperseded: Batch = {
      id: "pc-old",
      repo: "nihongo-renshuu",
      base_sha: shaA,
      head: shaB,
      pr: 101,
      items: [{ pr: 101, head_sha: shaB, paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 300_000,
      state: "waiting",
      message: pcWait,
      pc: { run: 1, attempt: 1, checkIds: [1] },
      direct: {
        branch: "stitch/pr-101",
        result: shaB,
        tree: shaA,
        ci: { after: 1, start: now - 300_000, pending: false },
      },
    };
    const pcActive: Batch = {
      id: "pc-active",
      repo: "spoty-stats",
      base_sha: shaA,
      head: shaB,
      pr: 202,
      items: [{ pr: 202, head_sha: shaB, paths: ["src/b.ts"] }],
      attempt: 1,
      started: now - 200_000,
      state: "waiting",
      message: pcWait,
      pc: { run: 2, attempt: 1, checkIds: [2] },
      direct: {
        branch: "stitch/pr-202",
        result: shaB,
        tree: shaA,
        ci: { after: 1, start: now - 200_000, pending: false },
      },
    };
    const newerNihongo: Batch = {
      id: "newer-101",
      repo: "nihongo-renshuu",
      base_sha: shaA,
      head: shaB,
      pr: 101,
      items: [{ pr: 101, head_sha: shaB, paths: ["src/a.ts"] }],
      attempt: 2,
      started: now - 100_000,
      state: "done",
    };
    for (const b of [pcSuperseded, pcActive, newerNihongo])
      worker.save({ ...b }, b.state, b.message);

    const history = worker.all();
    const hasNewerBatch = newerBatchLookup(history);
    const origHasNewer = worker[workerInternal.hasNewerBatchForPRs].bind(worker);
    let liveCalls = 0;
    worker[workerInternal.hasNewerBatchForPRs] = (...args) => {
      liveCalls++;
      return origHasNewer(...args);
    };

    const preloadedNihongo = worker.projectCIWait(
      "nihongo-renshuu",
      history.filter((b) => b.repo === "nihongo-renshuu"),
      hasNewerBatch,
    );
    const preloadedSpoty = worker.projectCIWait(
      "spoty-stats",
      history.filter((b) => b.repo === "spoty-stats"),
      hasNewerBatch,
    );
    expect(liveCalls).toBe(0);
    expect(preloadedNihongo).toBeUndefined();
    expect(preloadedSpoty?.batchId).toBe("pc-active");
    expect(preloadedSpoty?.pr).toBe(202);

    // Zero-arg default still calls live hasNewerBatchForPRs and matches.
    const liveNihongo = worker.projectCIWait("nihongo-renshuu");
    const liveSpoty = worker.projectCIWait("spoty-stats");
    expect(liveCalls).toBe(2);
    expect(liveNihongo).toBeUndefined();
    expect(liveSpoty?.batchId).toBe("pc-active");
    q.db.close();
  }

  // 2. resumeReviewed skips listForRepos when no held batches pass cheaper in-memory filters,
  //    and loads history at most once when multiple held candidates exist.
  {
    const q = new Queue();
    const worker = new Worker(q);
    worker.save(
      {
        id: "hold-other-msg",
        repo: "nihongo-renshuu",
        base_sha: shaA,
        head: shaB,
        items: [{ pr: 1, head_sha: shaB, paths: ["src/a.ts"] }],
        attempt: 1,
        started: now - 60_000,
        state: "hold",
      },
      "hold",
      "CI timeout",
    );

    const origListForRepos = worker.listForRepos.bind(worker);
    const origHasNewer = worker[workerInternal.hasNewerBatchForPRs].bind(worker);
    let listCalls = 0;
    let liveHasNewerCalls = 0;
    worker.listForRepos = (...args) => {
      listCalls++;
      return origListForRepos(...args);
    };
    worker[workerInternal.hasNewerBatchForPRs] = (...args) => {
      liveHasNewerCalls++;
      return origHasNewer(...args);
    };

    await worker[workerInternal.resumeReviewed](enabledRepos);
    expect(listCalls).toBe(0);
    expect(liveHasNewerCalls).toBe(0);

    // Now seed 20 matching held candidates that are all expired (so no GitHub calls occur)
    // and verify listForRepos is called once and hasNewerBatchForPRs is never called.
    for (let i = 0; i < 20; i++) {
      worker.save(
        {
          id: `resume-cand-${i}`,
          repo: enabledRepos[i % enabledRepos.length],
          base_sha: shaA,
          head: shaB,
          session: `sess-${i}`,
          reviewVerdict: "ok",
          items: [{ pr: 500 + i, head_sha: shaB, paths: ["src/a.ts"] }],
          attempt: 1,
          started: now - 8_000_000,
          state: "hold",
        },
        "hold",
        "Inputs changed",
      );
    }

    await worker[workerInternal.resumeReviewed](enabledRepos);
    expect(listCalls).toBe(1);
    expect(liveHasNewerCalls).toBe(0);
    q.db.close();
  }

  // 3. schedule() skips listForRepos when no waiting batches pass cheaper in-memory filters,
  //    and loads history at most once when multiple waiting candidates pass.
  {
    const q = new Queue();
    const worker = new Worker(q);
    // Pause and stop repos so reconcileHolds, waiting step(), and dispatch() make no GitHub calls,
    // while schedule()'s waiting-batch precomputation still runs in full.
    let cur = worker.controls.read();
    worker.controls.change(
      new URLSearchParams({ action: "stop", scope: "*", revision: String(cur.revision) }),
      enabledRepos,
    );
    cur = worker.controls.read();
    worker.controls.change(
      new URLSearchParams({ action: "pause", revision: String(cur.revision) }),
      enabledRepos,
    );

    // Waiting batch whose recoveryChecked is too recent to pass the cheaper time filter.
    worker.save(
      {
        id: "wait-recent",
        repo: "nihongo-renshuu",
        base_sha: shaA,
        head: shaB,
        pr: 700,
        items: [{ pr: 700, head_sha: shaB, paths: ["src/a.ts"] }],
        attempt: 1,
        started: now - 60_000,
        state: "waiting",
        recoveryChecked: now,
      },
      "waiting",
      pcWait,
    );

    const origListForRepos = worker.listForRepos.bind(worker);
    const origHasNewer = worker[workerInternal.hasNewerBatchForPRs].bind(worker);
    let listCalls = 0;
    let liveHasNewerCalls = 0;
    worker.listForRepos = (...args) => {
      listCalls++;
      return origListForRepos(...args);
    };
    worker[workerInternal.hasNewerBatchForPRs] = (...args) => {
      liveHasNewerCalls++;
      return origHasNewer(...args);
    };

    await worker[workerInternal.schedule](enabledRepos, enabledRepos);
    expect(listCalls).toBe(0);
    expect(liveHasNewerCalls).toBe(0);

    // Now seed 20 due waiting batches across both repos.
    for (let i = 0; i < 20; i++) {
      worker.save(
        {
          id: `wait-due-${i}`,
          repo: enabledRepos[i % enabledRepos.length],
          base_sha: shaA,
          head: shaB,
          pr: 800 + i,
          items: [{ pr: 800 + i, head_sha: shaB, paths: ["src/a.ts"] }],
          attempt: 1,
          started: now - 600_000,
          state: "waiting",
          recoveryChecked: now - 600_000,
        },
        "waiting",
        pcWait,
      );
    }

    await worker[workerInternal.schedule](enabledRepos, enabledRepos);
    expect(listCalls).toBe(1);
    expect(liveHasNewerCalls).toBe(0);
    q.db.close();
  }
});

test("EXPLAIN QUERY PLAN confirms openPullRows and listForPRs use indexes without table scans", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const releases = new Releases(q.db);
  const panel = new Dashboard(
    worker,
    releases,
    repos,
    repos,
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
  );
  expect(panel.metrics).toBeDefined();

  const openSinglePlan = explain(
    q.db,
    `SELECT data FROM metrics INDEXED BY idx_metrics_repo_open
     WHERE repo = ?
       AND num = ?
       AND json_extract(data, '$.state') = 'OPEN'`,
    "nihongo-renshuu",
    42,
  );
  expect(openSinglePlan.join(" ")).toContain(
    "SEARCH metrics USING INDEX idx_metrics_repo_open (repo=? AND num=?)",
  );
  expect(openSinglePlan.join(" ")).not.toContain("SCAN metrics");

  const openInPlan = explain(
    q.db,
    `SELECT data FROM metrics INDEXED BY idx_metrics_repo_open
     WHERE repo = ?
       AND num IN (?, ?, ?)
       AND json_extract(data, '$.state') = 'OPEN'`,
    "nihongo-renshuu",
    10,
    20,
    30,
  );
  expect(openInPlan.join(" ")).toContain(
    "SEARCH metrics USING INDEX idx_metrics_repo_open (repo=? AND num=?)",
  );
  expect(openInPlan.join(" ")).not.toContain("SCAN metrics");

  const listPrsPlan = explain(
    q.db,
    `SELECT b.data
     FROM batches b
     WHERE json_extract(b.data, '$.repo') = ?
       AND json_type(b.data, '$.items') = 'array'
       AND EXISTS (
         SELECT 1
         FROM json_each(b.data, '$.items') AS j
         WHERE j.type = 'object'
           AND json_extract(j.value, '$.pr') IN (?, ?)
       )
     ORDER BY b.rowid DESC`,
    "nihongo-renshuu",
    10,
    20,
  );
  expect(listPrsPlan.join(" ")).toMatch(/SEARCH b USING INDEX idx_batches_repo \(/);
  expect(listPrsPlan.join(" ")).not.toContain("SCAN batches");
  expect(listPrsPlan.join(" ")).not.toContain("SCAN b ");
  q.db.close();
});

test("listForPRs filters by repo and items without adding batch_prs table or triggers", () => {
  const q = new Queue();
  // Simulate pre-existing database with legacy batches before Worker initialization.
  q.db.run("CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  const preExisting: Batch = {
    id: "legacy-1",
    repo: "nihongo-renshuu",
    base_sha: "a".repeat(40),
    items: [
      { pr: 11, head_sha: "b".repeat(40), paths: ["src/a.ts"] },
      { pr: 12, head_sha: "c".repeat(40), paths: ["src/b.ts"] },
    ],
    attempt: 1,
    started: 1000,
    state: "done",
    pr: 500,
  };
  q.db.run("INSERT INTO batches VALUES(?,?)", [preExisting.id, JSON.stringify(preExisting)]);

  const worker = new Worker(q);

  // Worker must not create any batch_prs table, index, or triggers.
  const schemaObjects = q.db
    .query<{ type: string; name: string }, []>(
      `SELECT type, name FROM sqlite_master
       WHERE name LIKE '%batch_prs%' OR name LIKE 'trg_batches_%'`,
    )
    .all();
  expect(schemaObjects).toEqual([]);

  // Empty PR list short-circuits.
  expect(worker.listForPRs("nihongo-renshuu", [])).toEqual([]);

  // Pre-existing batches are returned immediately without any backfill.
  expect(worker.listForPRs("nihongo-renshuu", [11]).map((b) => b.id)).toEqual(["legacy-1"]);
  expect(worker.listForPRs("nihongo-renshuu", [11, 12]).map((b) => b.id)).toEqual(["legacy-1"]);
  expect(worker.listForPRs("spoty-stats", [11])).toEqual([]);

  // Worker.save inserts and updates.
  const saved: Batch = {
    id: "saved-2",
    repo: "nihongo-renshuu",
    base_sha: "a".repeat(40),
    items: [{ pr: 12, head_sha: "d".repeat(40), paths: ["src/b.ts"] }],
    attempt: 1,
    started: 2000,
    state: "hold",
  };
  worker.save(saved, "hold", "Paused");
  // Descending rowid order: saved-2 before legacy-1.
  expect(worker.listForPRs("nihongo-renshuu", [12]).map((b) => b.id)).toEqual([
    "saved-2",
    "legacy-1",
  ]);

  // Direct SQL INSERT.
  const direct: Batch = {
    id: "direct-3",
    repo: "nihongo-renshuu",
    base_sha: "a".repeat(40),
    items: [{ pr: 13, head_sha: "e".repeat(40), paths: ["src/c.ts"] }],
    attempt: 1,
    started: 3000,
    state: "hold",
  };
  q.db.run("INSERT INTO batches VALUES(?,?)", [direct.id, JSON.stringify(direct)]);
  expect(worker.listForPRs("nihongo-renshuu", [13]).map((b) => b.id)).toEqual(["direct-3"]);

  // Direct SQL UPDATE changing items from PR 13 to PR 14.
  const updated = { ...direct, items: [{ pr: 14, head_sha: "e".repeat(40), paths: ["src/c.ts"] }] };
  q.db.run("UPDATE batches SET data = ? WHERE id = ?", [JSON.stringify(updated), direct.id]);
  expect(worker.listForPRs("nihongo-renshuu", [13])).toEqual([]);
  expect(worker.listForPRs("nihongo-renshuu", [14]).map((b) => b.id)).toEqual(["direct-3"]);

  // Direct SQL INSERT OR REPLACE changing items from PR 14 to PR 15.
  const replaced = {
    ...direct,
    items: [{ pr: 15, head_sha: "e".repeat(40), paths: ["src/c.ts"] }],
  };
  q.db.run("INSERT OR REPLACE INTO batches VALUES(?,?)", [direct.id, JSON.stringify(replaced)]);
  expect(worker.listForPRs("nihongo-renshuu", [14])).toEqual([]);
  expect(worker.listForPRs("nihongo-renshuu", [15]).map((b) => b.id)).toEqual(["direct-3"]);

  // Non-array or malformed items rows are safely skipped without throwing.
  q.db.run("INSERT INTO batches VALUES(?,?)", [
    "malformed-null",
    JSON.stringify({ id: "malformed-null", repo: "nihongo-renshuu", items: null }),
  ]);
  q.db.run("INSERT INTO batches VALUES(?,?)", [
    "malformed-str",
    JSON.stringify({ id: "malformed-str", repo: "nihongo-renshuu", items: "invalid" }),
  ]);
  q.db.run("INSERT INTO batches VALUES(?,?)", [
    "malformed-elem",
    JSON.stringify({ id: "malformed-elem", repo: "nihongo-renshuu", items: ["bad", { pr: 16 }] }),
  ]);
  expect(worker.listForPRs("nihongo-renshuu", [16]).map((b) => b.id)).toEqual(["malformed-elem"]);

  // Chunked lookup (>500 PRs) preserves descending rowid order and deduplicates batches across chunks.
  const crossChunk: Batch = {
    id: "cross-chunk",
    repo: "nihongo-renshuu",
    base_sha: "a".repeat(40),
    items: [
      { pr: 11, head_sha: "f".repeat(40), paths: ["src/a.ts"] },
      { pr: 525, head_sha: "0".repeat(40), paths: ["src/d.ts"] },
    ],
    attempt: 1,
    started: 4000,
    state: "hold",
  };
  q.db.run("INSERT INTO batches VALUES(?,?)", [crossChunk.id, JSON.stringify(crossChunk)]);
  const manyPRs = Array.from({ length: 550 }, (_, i) => i + 1);
  expect(worker.listForPRs("nihongo-renshuu", manyPRs).map((b) => b.id)).toEqual([
    "cross-chunk",
    "malformed-elem",
    "direct-3",
    "saved-2",
    "legacy-1",
  ]);

  // Direct SQL DELETE removes batch from results.
  q.db.run("DELETE FROM batches WHERE id = ?", [direct.id]);
  expect(worker.listForPRs("nihongo-renshuu", [15])).toEqual([]);

  // Full table DELETE leaves no batches.
  q.db.run("DELETE FROM batches");
  expect(worker.listForPRs("nihongo-renshuu", [11, 12, 16])).toEqual([]);
  q.db.close();
});

test("loopTargets matches reviewRows-derived output across open, draft, conflicting, conflictRepair, integrated, observing, astraBatch, and CHANGES_REQUESTED PRs", async () => {
  const repo = "nihongo-renshuu";
  const q = new Queue();
  const worker = new Worker(q, undefined, undefined, {
    OPENAI_API_KEY: "test-key",
    NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_opus",
    NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "tok_opus",
  });
  const releases = new Releases(q.db);
  const panel = new Dashboard(
    worker,
    releases,
    [repo, ownRepo],
    [repo],
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
    [repo, ownRepo],
  );
  const now = Date.now();
  const sha = (n: number) => n.toString(16).padStart(40, "1");
  q.db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date(now).toISOString()]);

  const prRows = [
    // 101: plain open linked PR
    { num: 101, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T10:00:00Z" },
    // 102: draft PR
    { num: 102, state: "OPEN", draft: true, base: "develop", updated: "2026-12-20T09:59:00Z" },
    // 103: conflicting PR (ready for conflictRepair)
    {
      num: 103,
      state: "OPEN",
      draft: false,
      base: "develop",
      conflict: true,
      updated: "2026-12-20T09:58:00Z",
    },
    // 104: conflicting PR with CHANGES_REQUESTED
    {
      num: 104,
      state: "OPEN",
      draft: false,
      base: "develop",
      conflict: true,
      reviewDecision: "CHANGES_REQUESTED" as const,
      updated: "2026-12-20T09:57:00Z",
    },
    // 105: integrated via done batch
    { num: 105, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T09:56:00Z" },
    // 106: observing batch PR (still non-integrated, but not astraBatch)
    { num: 106, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T09:55:00Z" },
    // 107: astraBatch manual reassessment candidate
    { num: 107, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T09:54:00Z" },
    // 108: manual reassessment candidate with existing review_request (must NOT set astraBatch)
    { num: 108, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T09:53:00Z" },
    // 109: manual reassessment candidate whose batch already has astra (must NOT set astraBatch)
    { num: 109, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T09:52:00Z" },
    // 110: rejected PR (CHANGES_REQUESTED sets rejected=true)
    {
      num: 110,
      state: "OPEN",
      draft: false,
      base: "develop",
      reviewDecision: "CHANGES_REQUESTED" as const,
      rejected: true,
      updated: "2026-12-20T09:51:00Z",
    },
    // 111: MERGED PR
    { num: 111, state: "MERGED", draft: false, base: "develop", updated: "2026-12-20T09:50:00Z" },
    // 112: open PR with sensitive scope
    {
      num: 112,
      state: "OPEN",
      draft: false,
      base: "develop",
      scope: { status: "sensitive" as const, reason: "protected" },
      updated: "2026-12-20T09:49:00Z",
    },
    // 113: unlinked open PR
    { num: 113, state: "OPEN", draft: false, base: "develop", updated: "2026-12-20T09:48:00Z" },
  ];

  for (const r of prRows) {
    q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
      repo,
      r.num,
      JSON.stringify({
        repo,
        num: r.num,
        title: `PR #${r.num}`,
        sha: sha(r.num),
        base: r.base,
        updated: r.updated,
        state: r.state,
        draft: r.draft,
        scope: r.scope ?? { status: "ok" },
        conflict: r.conflict ?? false,
        reviewed: false,
        reviewDecision: r.reviewDecision ?? null,
        modified: false,
        rejected: r.rejected ?? false,
      }),
    ]);
  }

  const batchFixtures: Batch[] = [
    {
      id: "b-done-105",
      repo,
      base_sha: sha(900),
      head: sha(105),
      items: [{ pr: 105, head_sha: sha(105), paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 50_000,
      state: "done",
      pr: 901,
    },
    {
      id: "b-obs-106",
      repo,
      base_sha: sha(900),
      items: [{ pr: 106, head_sha: sha(106), paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 40_000,
      state: "observing",
      primaryReviews: [
        {
          pr: 106,
          head_sha: sha(106),
          sha256: "h106",
          reviewer: "sonnet",
          reasons: [],
          primary: {
            verdict: "uncertain",
            reason: "manual",
            path: "src/a.ts",
            model: "sonnet",
            durationMs: 100,
          },
          validation: undefined,
          verdict: "manual",
        },
      ],
      recovery: [{ pr: 106, sha: sha(106), status: "observing", reason: "Pause" }],
    },
    {
      id: "b-manual-107",
      repo,
      base_sha: sha(900),
      items: [{ pr: 107, head_sha: sha(107), paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 30_000,
      state: "hold",
      primaryReviews: [
        {
          pr: 107,
          head_sha: sha(107),
          sha256: "h107",
          reviewer: "sonnet",
          reasons: [],
          primary: {
            verdict: "uncertain",
            reason: "manual",
            path: "src/a.ts",
            model: "sonnet",
            durationMs: 100,
          },
          validation: undefined,
          verdict: "manual",
        },
      ],
      recovery: [{ pr: 107, sha: sha(107), status: "waiting", reason: "Waiting" }],
    },
    {
      id: "b-manual-108",
      repo,
      base_sha: sha(900),
      items: [{ pr: 108, head_sha: sha(108), paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 20_000,
      state: "hold",
      primaryReviews: [
        {
          pr: 108,
          head_sha: sha(108),
          sha256: "h108",
          reviewer: "sonnet",
          reasons: [],
          primary: {
            verdict: "uncertain",
            reason: "manual",
            path: "src/a.ts",
            model: "sonnet",
            durationMs: 100,
          },
          validation: undefined,
          verdict: "manual",
        },
      ],
      recovery: [{ pr: 108, sha: sha(108), status: "waiting", reason: "Waiting" }],
    },
    {
      id: "b-astra-109",
      repo,
      base_sha: sha(900),
      items: [{ pr: 109, head_sha: sha(109), paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 10_000,
      state: "hold",
      astra: { reassess: "manual", interrupted: true },
      recovery: [{ pr: 109, sha: sha(109), status: "waiting", reason: "Waiting" }],
    },
  ];
  for (const b of batchFixtures) worker.save({ ...b }, b.state);
  worker.requests.enqueue({ repo, num: 108, sha: sha(108), astraBatch: "b-manual-108" });

  // Link PRs 101..112 (leaving 113 unlinked).
  const tasks = prRows
    .filter((r) => r.num !== 113)
    .map((r) => ({
      id: `t-${r.num}`,
      title: `Task ${r.num}`,
      goals: ["g"],
      insights: ["i"],
      updated: now,
      state: "COMPLETED",
      pr: r.num,
    }));
  const loops = new Loops(
    q.db,
    [repo],
    {
      read: async () => ({ workspace: "w", goals: [], solutions: [], tasks }),
      check: async () => false,
      start: async () => {
        throw Error("unexpected");
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [repo] },
  );
  panel.loops = loops;
  await loops.tick();

  const legacyLoopTargets = (targetRepo: string, conflictRepair?: { num: number; sha: string }) => {
    if (!panel.configured || !panel.batchRepos.includes(targetRepo) || targetRepo === ownRepo)
      return [];
    const linked = panel.loops?.automaticPRs(targetRepo);
    if (!linked?.size) return [];
    const open = panel.metrics
      .rowsForRepos([targetRepo])
      .filter(
        (r) =>
          linked.has(r.num) &&
          r.state === "OPEN" &&
          !r.draft &&
          r.base === "develop" &&
          !r.rejected &&
          (conflictRepair
            ? conflictRepair.num === r.num &&
              conflictRepair.sha === r.sha &&
              r.reviewDecision !== "CHANGES_REQUESTED" &&
              panel.conflicts.status(r).result === "ready"
            : !r.conflict) &&
          r.scope?.status === "ok",
      );
    const rows = panel[panelInternal.reviewRows](worker.listForRepos([targetRepo]), open);
    return rows
      .filter((r) => !r.integrated)
      .map((r) => ({
        repo: targetRepo,
        num: r.num,
        sha: r.sha,
        astraBatch: r.loopReassess ? r.batchId : undefined,
      }));
  };

  // Normal mode parity
  const normalActual = worker.loopTargets!(repo);
  const normalExpected = legacyLoopTargets(repo);
  expect(normalActual).toEqual(normalExpected);
  expect(normalActual).toEqual([
    { repo, num: 101, sha: sha(101), astraBatch: undefined },
    { repo, num: 106, sha: sha(106), astraBatch: undefined },
    { repo, num: 107, sha: sha(107), astraBatch: "b-manual-107" },
    { repo, num: 108, sha: sha(108), astraBatch: undefined },
    { repo, num: 109, sha: sha(109), astraBatch: undefined },
  ]);

  // conflictRepair cases
  for (const repair of [
    { num: 103, sha: sha(103) },
    { num: 103, sha: sha(999) },
    { num: 104, sha: sha(104) },
    { num: 105, sha: sha(105) },
    { num: 107, sha: sha(107) },
    { num: 113, sha: sha(113) },
  ]) {
    expect(worker.loopTargets!(repo, repair)).toEqual(legacyLoopTargets(repo, repair));
  }

  // Own repo & unconfigured guards
  expect(worker.loopTargets!(ownRepo)).toEqual([]);
  panel.configured = false;
  expect(worker.loopTargets!(repo)).toEqual([]);
  panel.configured = true;

  // Global pause disables astraBatch reassessment identically
  const cur = worker.controls.read();
  worker.controls.change(new URLSearchParams({ action: "pause", revision: String(cur.revision) }), [
    repo,
  ]);
  expect(worker.loopTargets!(repo)).toEqual(legacyLoopTargets(repo));
  expect(worker.loopTargets!(repo).find((r) => r.num === 107)?.astraBatch).toBeUndefined();

  q.db.close();
});

test("reconcileHolds invokes loopTargets at most once per repository across multiple observing batches and scope-failure recovery rows", async () => {
  const repoA = "nihongo-renshuu";
  const repoB = "spoty-stats";
  const q = new Queue();
  const worker = new Worker(q);
  const oldSha = (n: number) => n.toString(16).padStart(40, "2");
  const reason = "Astra requiere revisión manual del diff.";

  // Seed 3 observing batches per repo, each with 2 scope-failure recovery rows
  // whose jobs row still holds the old SHA (forcing changedScopeHeads to consult loopTargets).
  for (const [repoIdx, repo] of [repoA, repoB].entries()) {
    for (let bIdx = 0; bIdx < 3; bIdx++) {
      const pr1 = (repoIdx + 1) * 100 + bIdx * 10 + 1;
      const pr2 = pr1 + 1;
      const batchId = `obs-${repo}-${bIdx}`;
      const b: Batch = {
        id: batchId,
        repo,
        base_sha: oldSha(900),
        items: [
          { pr: pr1, head_sha: oldSha(pr1), paths: ["src/a.ts"] },
          { pr: pr2, head_sha: oldSha(pr2), paths: ["src/b.ts"] },
        ],
        attempt: 1,
        started: Date.now() - 600_000,
        state: "observing",
        recovery: [
          { pr: pr1, sha: oldSha(pr1), status: "observing", reason },
          { pr: pr2, sha: oldSha(pr2), status: "observing", reason },
        ],
      };
      worker.save(b, "observing", reason);
      for (const pr of [pr1, pr2]) {
        const s = oldSha(pr);
        q.db.run(
          `INSERT INTO jobs(repo,num,sha,title,created,draft,active,state,session)
           VALUES(?,?,?,?,?,0,1,'hold',NULL)`,
          [repo, pr, s, `PR #${pr}`, new Date().toISOString()],
        );
        q.db.run("INSERT INTO review_requests(repo,num,sha,error,astraBatch) VALUES(?,?,?,?,?)", [
          repo,
          pr,
          s,
          reason,
          batchId,
        ]);
      }
    }
  }

  const callsByRepo = new Map<string, number>();
  worker.loopTargets = (repo) => {
    callsByRepo.set(repo, (callsByRepo.get(repo) ?? 0) + 1);
    return [];
  };

  await worker[workerInternal.reconcileHolds]([repoA, repoB]);

  // 3 batches * 2 recovery rows = 6 lookups per repo, hoisted to exactly 1 loopTargets call per repo.
  expect(callsByRepo.get(repoA)).toBe(1);
  expect(callsByRepo.get(repoB)).toBe(1);
  q.db.close();
});

test("loopTargets scans and parses O(active) rows regardless of 2,000 closed PRs and 2,000 unrelated batches", async () => {
  const repo = "nihongo-renshuu";
  const q = new Queue();
  const worker = new Worker(q, undefined, undefined, {
    OPENAI_API_KEY: "test-key",
    NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_opus",
    NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "tok_opus",
  });
  const releases = new Releases(q.db);
  const panel = new Dashboard(
    worker,
    releases,
    [repo],
    [repo],
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
    [repo],
  );
  const now = Date.now();
  const sha = (n: number) => n.toString(16).padStart(40, "3");
  const baseTs = new Date(now).toISOString();
  q.db.run("INSERT INTO fetched VALUES(?,?)", [repo, baseTs]);

  // Seed 3 active open linked PRs + 1 batch touching PR 9001.
  for (const num of [9001, 9002, 9003]) {
    q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
      repo,
      num,
      JSON.stringify({
        repo,
        num,
        title: `Active #${num}`,
        sha: sha(num),
        base: "develop",
        updated: baseTs,
        state: "OPEN",
        draft: false,
        scope: { status: "ok" },
        conflict: num === 9003,
        reviewed: false,
        modified: false,
        rejected: false,
      }),
    ]);
  }
  worker.save(
    {
      id: "active-batch-9001",
      repo,
      base_sha: sha(8000),
      items: [{ pr: 9001, head_sha: sha(9001), paths: ["src/a.ts"] }],
      attempt: 1,
      started: now - 10_000,
      state: "hold",
      primaryReviews: [
        {
          pr: 9001,
          head_sha: sha(9001),
          sha256: "h9001",
          reviewer: "sonnet",
          reasons: [],
          primary: {
            verdict: "uncertain",
            reason: "manual",
            path: "src/a.ts",
            model: "sonnet",
            durationMs: 100,
          },
          validation: undefined,
          verdict: "manual",
        },
      ],
      recovery: [{ pr: 9001, sha: sha(9001), status: "waiting", reason: "Waiting" }],
    },
    "hold",
  );

  const loops = new Loops(
    q.db,
    [repo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: [9001, 9002, 9003].map((pr) => ({
          id: `t-${pr}`,
          title: `Task ${pr}`,
          goals: ["g"],
          insights: ["i"],
          updated: now,
          state: "COMPLETED",
          pr,
        })),
      }),
      check: async () => false,
      start: async () => {
        throw Error("unexpected");
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [repo] },
  );
  panel.loops = loops;
  await loops.tick();

  // Spy on forbidden full-history / unused dashboard helpers.
  let rowsForReposCalls = 0;
  let listForReposCalls = 0;
  let eligibilityCalls = 0;
  let codexReceiptsCalls = 0;
  let allByKeyCalls = 0;
  const origRowsForRepos = panel.metrics.rowsForRepos.bind(panel.metrics);
  const origListForRepos = worker.listForRepos.bind(worker);
  const origEligibility = worker.eligibility.bind(worker);
  const origCodexReceipts = panel.protectedReviews.allReceipts.bind(panel.protectedReviews);
  const origAllByKey = worker.requests.allByKey.bind(worker.requests);
  panel.metrics.rowsForRepos = (...args) => {
    rowsForReposCalls++;
    return origRowsForRepos(...args);
  };
  worker.listForRepos = (...args) => {
    listForReposCalls++;
    return origListForRepos(...args);
  };
  worker.eligibility = (...args) => {
    eligibilityCalls++;
    return origEligibility(...args);
  };
  panel.protectedReviews.allReceipts = (...args) => {
    codexReceiptsCalls++;
    return origCodexReceipts(...args);
  };
  worker.requests.allByKey = (...args) => {
    allByKeyCalls++;
    return origAllByKey(...args);
  };

  let openRowsLoaded = 0;
  let batchesLoaded = 0;
  const origOpenPullRows = panel.metrics.openPullRows.bind(panel.metrics);
  const origListForPRs = worker.listForPRs.bind(worker);
  panel.metrics.openPullRows = (...args) => {
    const res = origOpenPullRows(...args);
    openRowsLoaded += res.length;
    return res;
  };
  worker.listForPRs = (...args) => {
    const res = origListForPRs(...args);
    batchesLoaded += res.length;
    return res;
  };

  const countParses = (fn: () => unknown) => {
    let parses = 0;
    const origParse = JSON.parse;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parses++;
      return origParse(...args);
    }) as typeof JSON.parse;
    try {
      fn();
    } finally {
      JSON.parse = origParse;
    }
    return parses;
  };

  const parsesSmall = countParses(() => worker.loopTargets!(repo));
  const openSmall = openRowsLoaded;
  const batchesSmall = batchesLoaded;
  expect(openSmall).toBe(3);
  expect(batchesSmall).toBe(1);

  // Now insert 2,000 closed historical PRs, 2,000 unrelated historical batches, and 2,000 review requests.
  q.db.transaction(() => {
    const insMetric = q.db.prepare("INSERT INTO metrics VALUES(?,?,?)");
    const insBatch = q.db.prepare("INSERT INTO batches VALUES(?,?)");
    const insReq = q.db.prepare("INSERT INTO review_requests VALUES(?,?,?,?,?)");
    for (let i = 1; i <= 2000; i++) {
      const s = sha(i);
      insMetric.run(
        repo,
        i,
        JSON.stringify({
          repo,
          num: i,
          title: `Hist #${i}`,
          sha: s,
          base: "develop",
          updated: baseTs,
          state: i % 2 === 0 ? "MERGED" : "CLOSED",
          draft: false,
          reviewed: true,
          modified: false,
          rejected: false,
        }),
      );
      insBatch.run(
        `hist-b-${i}`,
        JSON.stringify({
          id: `hist-b-${i}`,
          repo,
          base_sha: sha(50000 + i),
          head: s,
          items: [{ pr: i, head_sha: s, paths: [`src/f-${i}.ts`] }],
          attempt: 1,
          started: now - i * 1000,
          state: "done",
          pr: 20000 + i,
        }),
      );
      insReq.run(repo, i, s, null, null);
    }
  })();

  openRowsLoaded = 0;
  batchesLoaded = 0;
  const parsesLarge = countParses(() => worker.loopTargets!(repo));
  expect(openRowsLoaded).toBe(openSmall);
  expect(batchesLoaded).toBe(batchesSmall);
  expect(parsesLarge).toBe(parsesSmall);

  // conflictRepair loads only the single target PR and 0 unrelated batches.
  openRowsLoaded = 0;
  batchesLoaded = 0;
  const repairTargets = worker.loopTargets!(repo, { num: 9003, sha: sha(9003) });
  expect(repairTargets).toEqual([{ repo, num: 9003, sha: sha(9003), astraBatch: undefined }]);
  expect(openRowsLoaded).toBe(1);
  expect(batchesLoaded).toBe(0);

  // None of the full-history or unused dashboard helpers were ever called.
  expect(rowsForReposCalls).toBe(0);
  expect(listForReposCalls).toBe(0);
  expect(eligibilityCalls).toBe(0);
  expect(codexReceiptsCalls).toBe(0);
  expect(allByKeyCalls).toBe(0);
  q.db.close();
});

test("pc-queue requests() and fallback tables use indexes without temp B-trees and preserve superseding semantics", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const deps = new Dependencies(q.db, repos);
  const importedRepo = "imported-app";
  const importedDepRepo = "imported-dep-app";
  const now = Date.now();

  // Initialize loop_pc table and its index via writer path.
  loopFallback(q.db, importedRepo, 99, "stitch/loop-99", "a".repeat(40), "b".repeat(40)).save({
    run: 77,
    attempt: 1,
    checkIds: [101],
  });

  // Register imported project in review_controls and registry so managedProjects() includes it.
  q.db.run("INSERT OR REPLACE INTO review_controls VALUES(1,?)", [
    JSON.stringify({ paused: false, caps: {} }),
  ]);
  q.db.run(
    "CREATE TABLE IF NOT EXISTS projects(repo TEXT PRIMARY KEY, owner TEXT, base TEXT, imported INTEGER)",
  );
  q.db.run("INSERT OR REPLACE INTO projects VALUES(?,?,?,?)", [
    importedRepo,
    "franprince",
    "develop",
    now,
  ]);
  q.db.run("INSERT OR REPLACE INTO projects VALUES(?,?,?,?)", [
    importedDepRepo,
    "franprince",
    "develop",
    now,
  ]);

  // Seed historical completed batches and fallback PR rows so SQLite statistics are non-trivial.
  q.db.transaction(() => {
    const insBatch = q.db.prepare("INSERT INTO batches VALUES(?,?)");
    for (let i = 0; i < 500; i++) {
      const repo = repos[i % repos.length];
      insBatch.run(
        `hist-${i}`,
        JSON.stringify({
          id: `hist-${i}`,
          repo,
          base_sha: "b".repeat(40),
          head: "c".repeat(40),
          items: [{ pr: 1000 + i, head_sha: "c".repeat(40), paths: ["src/a.ts"] }],
          attempt: 1,
          started: now - (600 - i) * 1000,
          state: "done",
          pr: 2000 + i,
        }),
      );
    }
    const insDep = q.db.prepare("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)");
    for (let i = 0; i < 200; i++) {
      insDep.run(
        importedDepRepo,
        100 + i,
        `dependabot/npm-${i}`,
        "b".repeat(40),
        "d".repeat(40),
        i === 199 ? "waiting" : "merged",
        now - 3600_000,
        i === 199 ? now - 10_000 : now - (300 - i) * 60_000,
        i === 199 ? JSON.stringify({ run: 88, attempt: 1, checkIds: [202] }) : null,
      );
    }
  })();

  // Seed waiting-on-PC batches and a newer awaiting batch that supersedes the first hold batch.
  const makeWaitingBatch = (
    id: string,
    repo: string,
    pr: number,
    itemPrs: number[],
    state: "hold" | "waiting",
  ) => ({
    id,
    repo,
    base_sha: "1".repeat(40),
    head: "2".repeat(40),
    items: itemPrs.map((p) => ({ pr: p, head_sha: "2".repeat(40), paths: ["src/x.ts"] })),
    attempt: 1,
    started: now,
    state,
    message: pcWait,
    reviewVerdict: "ok" as const,
    session: `sess-${id}`,
    pr,
    pc: { run: pr * 10, attempt: 1, checkIds: [pr] },
  });

  const holdSuperseded = makeWaitingBatch("hold-old", "asaichi-coffee", 11, [1, 2], "hold");
  const waitingKeptFirst = makeWaitingBatch("wait-kept-1", "asaichi-coffee", 12, [3], "waiting");
  const waitingSupersededByWaiting = makeWaitingBatch(
    "wait-old",
    "nihongo-renshuu",
    13,
    [4],
    "waiting",
  );
  const waitingKeptSecond = makeWaitingBatch("wait-new", "nihongo-renshuu", 14, [4, 5], "waiting");

  worker.save(holdSuperseded, "hold", pcWait);
  worker.save(waitingKeptFirst, "waiting", pcWait);
  worker.save(waitingSupersededByWaiting, "waiting", pcWait);
  // Newer awaiting batch covering PR #2 must supersede hold-old.
  worker.save(
    {
      ...holdSuperseded,
      id: "awaiting-newer",
      items: [{ pr: 2, head_sha: "3".repeat(40), paths: ["src/x.ts"] }],
      pc: undefined,
    },
    "awaiting",
  );
  worker.save(waitingKeptSecond, "waiting", pcWait);

  // Spy on SQLite queries executed by requests() and deps.busy() via Proxy to preserve
  // Database["query"] generic typing without loose `any` casts.
  const executed: { sql: string; params: SQLQueryBindings[] }[] = [];
  const origQuery = q.db.query.bind(q.db);
  q.db.query = new Proxy(origQuery, {
    apply(target, ctx, args: Parameters<typeof origQuery>) {
      const [sql] = args;
      const stmt = target.apply(ctx, args);
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      stmt.all = new Proxy(origAll, {
        apply(allTarget, allCtx, allArgs: SQLQueryBindings[]) {
          executed.push({ sql, params: allArgs });
          return Reflect.apply(allTarget, allCtx, allArgs);
        },
      });
      stmt.get = new Proxy(origGet, {
        apply(getTarget, getCtx, getArgs: SQLQueryBindings[]) {
          executed.push({ sql, params: getArgs });
          return Reflect.apply(getTarget, getCtx, getArgs);
        },
      });
      return stmt;
    },
  });

  let result: ReturnType<typeof requests>;
  try {
    const typedProbe: { ok: number } | null = q.db
      .query<{ ok: number }, [number]>("SELECT ? AS ok")
      .get(1);
    expect(typedProbe?.ok).toBe(1);
    result = requests(
      q.db,
      ["asaichi-coffee", "nihongo-renshuu"],
      [],
      ["asaichi-coffee", "nihongo-renshuu", importedRepo, importedDepRepo],
    );
    expect(deps.busy(importedDepRepo)).toBe(true);
  } finally {
    q.db.query = origQuery;
  }

  // Verify exact superseding semantics and ascending rowid ordering for batch items,
  // followed by dependency_prs and loop_pc fallback items.
  expect(result.map((r) => ({ repo: r.repo, pr: r.pr, run: r.run }))).toEqual([
    { repo: "franprince/asaichi-coffee", pr: 12, run: 120 },
    { repo: "franprince/nihongo-renshuu", pr: 14, run: 140 },
    { repo: "franprince/imported-app", pr: 99, run: 77 },
    { repo: "franprince/imported-dep-app", pr: 299, run: 88 },
  ]);

  // Verify EXPLAIN QUERY PLAN for the batches CTE query (candidates + superseding check),
  // dependency_prs, loop_pc, and deps.busy().
  const batchesQueries = executed.filter((e) => /\bFROM\s+batches\b/i.test(e.sql));
  expect(batchesQueries).toHaveLength(1);

  const batchesPlan = explain(q.db, batchesQueries[0].sql, ...batchesQueries[0].params).join(" | ");
  expect(batchesPlan).toContain("SEARCH batches USING INDEX idx_batches_repo_state");
  expect(batchesPlan).toContain("SEARCH b USING INDEX idx_batches_repo (");
  expect(batchesPlan).not.toMatch(/\bSCAN batches\b/);
  expect(batchesPlan).not.toMatch(/\bSCAN b\b/);

  const depQueueQuery = executed.find(
    (e) => /\bFROM\s+dependency_prs\b/i.test(e.sql) && e.sql.includes("ORDER BY updated DESC"),
  );
  expect(depQueueQuery).toBeDefined();
  const depQueuePlan = explain(q.db, depQueueQuery!.sql, ...depQueueQuery!.params).join(" | ");
  expect(depQueuePlan).toContain(
    "SEARCH dependency_prs USING INDEX idx_dependency_prs_repo_updated",
  );
  expect(depQueuePlan).not.toContain("TEMP B-TREE");

  const depBusyQuery = executed.find(
    (e) => /\bFROM\s+dependency_prs\b/i.test(e.sql) && e.sql.includes("SELECT 1"),
  );
  expect(depBusyQuery).toBeDefined();
  const depBusyPlan = explain(q.db, depBusyQuery!.sql, ...depBusyQuery!.params).join(" | ");
  expect(depBusyPlan).toContain(
    "SEARCH dependency_prs USING INDEX idx_dependency_prs_repo_updated",
  );
  expect(depBusyPlan).not.toContain("TEMP B-TREE");

  const loopPcQuery = executed.find((e) => /\bFROM\s+loop_pc\b/i.test(e.sql));
  expect(loopPcQuery).toBeDefined();
  const loopPcPlan = explain(q.db, loopPcQuery!.sql, ...loopPcQuery!.params).join(" | ");
  expect(loopPcPlan).toContain("SEARCH loop_pc USING INDEX idx_loop_pc_repo_updated");
  expect(loopPcPlan).not.toContain("TEMP B-TREE");

  // Verify read-only compatibility against a database that has none of the new/expression indexes.
  const dir = mkdtempSync(join(tmpdir(), "pc-queue-ro-"));
  try {
    const dbPath = join(dir, "queue.sqlite");
    const writerDb = new Database(dbPath);
    writerDb.run("CREATE TABLE pauses(scope TEXT, started INTEGER, ended INTEGER)");
    writerDb.run("CREATE TABLE review_controls(id INTEGER PRIMARY KEY, data TEXT)");
    writerDb.run("INSERT INTO review_controls VALUES(1,?)", [
      JSON.stringify({ paused: false, caps: {} }),
    ]);
    writerDb.run("CREATE TABLE batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    writerDb.run("INSERT INTO batches VALUES(?,?)", [
      waitingKeptFirst.id,
      JSON.stringify(waitingKeptFirst),
    ]);
    writerDb.close();

    const roDb = new Database(dbPath, { readonly: true });
    try {
      expect(requests(roDb, ["asaichi-coffee"])).toMatchObject([
        { repo: "franprince/asaichi-coffee", pr: 12, run: 120 },
      ]);
    } finally {
      roDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  q.db.close();
});

test("pc-queue requests() skips superseding query when idle and includes custom PC batches for imported repos", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const importedRepo = "imported-app";
  const now = Date.now();

  q.db.run("INSERT OR REPLACE INTO review_controls VALUES(1,?)", [
    JSON.stringify({ paused: false, caps: {} }),
  ]);
  q.db.run(
    "CREATE TABLE IF NOT EXISTS projects(repo TEXT PRIMARY KEY, owner TEXT, base TEXT, imported INTEGER)",
  );
  q.db.run("INSERT OR REPLACE INTO projects VALUES(?,?,?,?)", [
    importedRepo,
    "franprince",
    "develop",
    now,
  ]);

  q.db.transaction(() => {
    const insBatch = q.db.prepare("INSERT INTO batches VALUES(?,?)");
    for (let i = 0; i < 500; i++) {
      const repo = repos[i % repos.length];
      insBatch.run(
        `idle-hist-${i}`,
        JSON.stringify({
          id: `idle-hist-${i}`,
          repo,
          base_sha: "b".repeat(40),
          head: "c".repeat(40),
          items: [{ pr: 1000 + i, head_sha: "c".repeat(40), paths: ["src/a.ts"] }],
          attempt: 1,
          started: now - (600 - i) * 1000,
          state: "done",
          pr: 2000 + i,
        }),
      );
    }
  })();

  const executed: { sql: string; params: SQLQueryBindings[] }[] = [];
  const origQuery = q.db.query.bind(q.db);
  q.db.query = new Proxy(origQuery, {
    apply(target, ctx, args: Parameters<typeof origQuery>) {
      const [sql] = args;
      const stmt = target.apply(ctx, args);
      const origAll = stmt.all.bind(stmt);
      stmt.all = new Proxy(origAll, {
        apply(allTarget, allCtx, allArgs: SQLQueryBindings[]) {
          executed.push({ sql, params: allArgs });
          return Reflect.apply(allTarget, allCtx, allArgs);
        },
      });
      return stmt;
    },
  });

  let idleResult: ReturnType<typeof requests>;
  try {
    idleResult = requests(
      q.db,
      ["asaichi-coffee", importedRepo],
      [],
      ["asaichi-coffee", importedRepo],
    );
  } finally {
    q.db.query = origQuery;
  }

  expect(idleResult).toEqual([]);
  const idleBatchQueries = executed.filter((e) => /\bFROM\s+batches\b/i.test(e.sql));
  expect(idleBatchQueries).toHaveLength(1);
  const idlePlan = explain(q.db, idleBatchQueries[0].sql, ...idleBatchQueries[0].params).join(
    " | ",
  );
  expect(idlePlan).toContain("SEARCH batches USING INDEX idx_batches_repo_state");
  expect(idlePlan).not.toMatch(/\bSCAN batches\b/);

  // Non-builtin batch without pc.custom is ignored; non-builtin batch with pc.custom is returned.
  worker.save(
    {
      id: "imported-no-custom",
      repo: importedRepo,
      base_sha: "1".repeat(40),
      head: "2".repeat(40),
      items: [{ pr: 31, head_sha: "2".repeat(40), paths: ["src/x.ts"] }],
      attempt: 1,
      started: now,
      state: "waiting",
      message: pcWait,
      reviewVerdict: "ok",
      session: "sess-imported-no-custom",
      pr: 31,
      pc: { run: 310, attempt: 1, checkIds: [31] },
    },
    "waiting",
    pcWait,
  );
  worker.save(
    {
      id: "imported-custom",
      repo: importedRepo,
      base_sha: "1".repeat(40),
      head: "2".repeat(40),
      items: [{ pr: 32, head_sha: "2".repeat(40), paths: ["src/x.ts"] }],
      attempt: 1,
      started: now,
      state: "waiting",
      message: pcWait,
      reviewVerdict: "ok",
      session: "sess-imported-custom",
      pr: 32,
      pc: {
        run: 320,
        attempt: 1,
        checkIds: [32],
        custom: [
          {
            workflow: ".github/workflows/ci.yml",
            jobs: ["test"],
            run: 320,
            attempt: 1,
            checkIds: [32],
          },
        ],
      },
    },
    "waiting",
    pcWait,
  );

  const customResult = requests(
    q.db,
    ["asaichi-coffee", importedRepo],
    [],
    ["asaichi-coffee", importedRepo],
  );
  expect(customResult).toMatchObject([
    {
      repo: "franprince/imported-app",
      pr: 32,
      run: 320,
      workflow: ".github/workflows/ci.yml",
      jobs: ["test"],
      batch: true,
    },
  ]);
  q.db.close();
});

function assignedDbMethod(
  left: ts.Expression,
): { receiver: ts.Expression; name: "query" | "prepare" } | null {
  if (
    ts.isPropertyAccessExpression(left) &&
    (left.name.text === "query" || left.name.text === "prepare")
  ) {
    return { receiver: left.expression, name: left.name.text };
  }
  if (
    ts.isElementAccessExpression(left) &&
    ts.isStringLiteralLike(left.argumentExpression) &&
    (left.argumentExpression.text === "query" || left.argumentExpression.text === "prepare")
  ) {
    return { receiver: left.expression, name: left.argumentExpression.text };
  }
  return null;
}

function isInsideFinallyBlock(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isTryStatement(cur) && cur.finallyBlock) {
      if (node.pos >= cur.finallyBlock.pos && node.end <= cur.finallyBlock.end) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function hasTypeAssertionNode(node: ts.Node): boolean {
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (hasTypeAssertionNode(child)) found = true;
  });
  return found;
}

function hasAnyKeywordNode(node: ts.Node): boolean {
  if (node.kind === ts.SyntaxKind.AnyKeyword) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (hasAnyKeywordNode(child)) found = true;
  });
  return found;
}

function findUntypedDbQuerySpies(sourceText: string, fileName: string) {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  let proxySpyAssignments = 0;
  let finallySpyRestorations = 0;

  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = assignedDbMethod(node.left);
      if (target) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        if (hasTypeAssertionNode(target.receiver)) {
          violations.push(
            `${fileName}:${line + 1} casts receiver before assigning .${target.name}`,
          );
        }
        if (hasAnyKeywordNode(node.right)) {
          violations.push(
            `${fileName}:${line + 1} uses explicit any when assigning .${target.name}`,
          );
        }
        if (
          ts.isNewExpression(node.right) &&
          ts.isIdentifier(node.right.expression) &&
          node.right.expression.text === "Proxy"
        ) {
          proxySpyAssignments++;
        } else if (ts.isIdentifier(node.right) && isInsideFinallyBlock(node)) {
          finallySpyRestorations++;
        } else {
          violations.push(
            `${fileName}:${line + 1} assigns .${target.name} without a type-preserving Proxy or finally restoration`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { violations, proxySpyAssignments, finallySpyRestorations };
}

function findLooseTypeBypasses(sourceText: string, fileName: string, onlyPcQueueTests: boolean) {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  let proxyQueryAssignments = 0;
  let finallyQueryRestorations = 0;

  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${fileName}:${line + 1} uses explicit any`);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = assignedDbMethod(node.left);
      if (target) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        if (hasTypeAssertionNode(target.receiver)) {
          violations.push(
            `${fileName}:${line + 1} casts receiver before assigning .${target.name}`,
          );
        }
        if (
          ts.isNewExpression(node.right) &&
          ts.isIdentifier(node.right.expression) &&
          node.right.expression.text === "Proxy"
        ) {
          proxyQueryAssignments++;
        } else if (ts.isIdentifier(node.right) && isInsideFinallyBlock(node)) {
          finallyQueryRestorations++;
        } else {
          violations.push(
            `${fileName}:${line + 1} assigns .${target.name} without a type-preserving Proxy or finally restoration`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  const checkDirectives = (text: string, baseOffset: number) => {
    const directiveRe = /@ts-(?:ignore|nocheck|expect-error)\b/g;
    for (const match of text.matchAll(directiveRe)) {
      const { line } = sf.getLineAndCharacterOfPosition(baseOffset + (match.index ?? 0));
      violations.push(`${fileName}:${line + 1} uses ${match[0]}`);
    }
  };

  if (!onlyPcQueueTests) {
    checkDirectives(sourceText, 0);
    visit(sf);
    return { violations, matchedTests: 0, proxyQueryAssignments, finallyQueryRestorations };
  }

  let matchedTests = 0;
  for (const stmt of sf.statements) {
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isCallExpression(stmt.expression) &&
      ts.isIdentifier(stmt.expression.expression) &&
      stmt.expression.expression.text === "test" &&
      stmt.expression.arguments.length >= 2 &&
      ts.isStringLiteral(stmt.expression.arguments[0]) &&
      stmt.expression.arguments[0].text.startsWith("pc-queue requests()") &&
      !stmt.expression.arguments[0].text.includes("preserves Database.query typing")
    ) {
      matchedTests++;
      const blockText = sourceText.slice(stmt.getStart(sf), stmt.getEnd());
      checkDirectives(blockText, stmt.getStart(sf));
      visit(stmt);
    }
  }
  return { violations, matchedTests, proxyQueryAssignments, finallyQueryRestorations };
}

test("pc-queue requests() test preserves Database.query typing without loose any casts", () => {
  const testPath = join(import.meta.dir, "sqlite-queries.test.ts");
  const testSource = readFileSync(testPath, "utf8");

  // Enforce type-preserving Proxy spies and finally restoration across the entire test file.
  const wholeFileSpyResult = findUntypedDbQuerySpies(testSource, "src/sqlite-queries.test.ts");
  expect(wholeFileSpyResult.proxySpyAssignments).toBeGreaterThanOrEqual(9);
  expect(wholeFileSpyResult.finallySpyRestorations).toBeGreaterThanOrEqual(9);
  expect(wholeFileSpyResult.violations).toEqual([]);

  const testResult = findLooseTypeBypasses(testSource, "src/sqlite-queries.test.ts", true);
  expect(testResult.matchedTests).toBeGreaterThanOrEqual(2);
  expect(testResult.proxyQueryAssignments).toBeGreaterThanOrEqual(2);
  expect(testResult.finallyQueryRestorations).toBeGreaterThanOrEqual(2);
  expect(testResult.violations).toEqual([]);

  const prodPath = join(import.meta.dir, "pc-queue.ts");
  const prodResult = findLooseTypeBypasses(
    readFileSync(prodPath, "utf8"),
    "src/pc-queue.ts",
    false,
  );
  expect(prodResult.violations).toEqual([]);

  // Self-check: verify the AST validators catch the original regression patterns
  // across both pc-queue tests and other tests in the file (loose `as any` / `as unknown`
  // receiver casts on `.query`/`.prepare`, non-Proxy overrides, and missing `finally`).
  const regressionFixture = [
    'test("other sqlite test regression fixture", () => {',
    "  (q.db as any).query = (sql: string) => wrapStmt(sql, origQuery(sql));",
    "  (q.db as any).prepare = (sql: string) => wrapStmt(sql, origPrepare(sql));",
    "  (q.db as any).query = origQuery;",
    "  (q.db as any).prepare = origPrepare;",
    "});",
    'test("pc-queue requests() regression fixture", () => {',
    "  const executed: { sql: string; params: any[] }[] = [];",
    "  (q.db as any).query = (sql: string) => origQuery(sql);",
    "  (q.db as unknown as { query: unknown }).query = origQuery;",
    "});",
  ].join("\n");
  const wholeFileFixtureResult = findUntypedDbQuerySpies(regressionFixture, "fixture.ts");
  expect(
    wholeFileFixtureResult.violations.some((v) =>
      v.includes("casts receiver before assigning .query"),
    ),
  ).toBe(true);
  expect(
    wholeFileFixtureResult.violations.some((v) =>
      v.includes("casts receiver before assigning .prepare"),
    ),
  ).toBe(true);
  expect(
    wholeFileFixtureResult.violations.some((v) =>
      v.includes("assigns .prepare without a type-preserving Proxy or finally restoration"),
    ),
  ).toBe(true);

  const fixtureResult = findLooseTypeBypasses(regressionFixture, "fixture.ts", true);
  expect(fixtureResult.matchedTests).toBe(1);
  expect(fixtureResult.violations.some((v) => v.includes("uses explicit any"))).toBe(true);
  expect(
    fixtureResult.violations.some((v) => v.includes("casts receiver before assigning .query")),
  ).toBe(true);
  expect(
    fixtureResult.violations.some((v) =>
      v.includes("assigns .query without a type-preserving Proxy or finally restoration"),
    ),
  ).toBe(true);
});
