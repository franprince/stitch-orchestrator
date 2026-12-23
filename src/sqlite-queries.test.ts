import { expect, test } from "bun:test";
import { apiQuotas } from "./api-quotas";
import { BlockResolutions } from "./block-resolution";
import { Dashboard } from "./dashboard";
import {
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { publicStatus } from "./health";
import { ownRepo } from "./loop-api";
import { batchSummaries, classify } from "./metrics";
import { GitHubLogin } from "./oauth";
import { OrchestratorReviews } from "./orchestrator-reviews";
import { pcWait } from "./pc-ci";
import { processingFor } from "./processing";
import { Queue } from "./queue";
import { quota } from "./quota";
import { publishing, Releases } from "./releases";
import { preliminaryWith } from "./review-report";
import { indexHistory, reviewTarget } from "./review-requests";
import { initFeedbackTable } from "./stitch";
import { type Batch, newerBatchLookup, type RetryCIContext, Worker } from "./worker";

const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];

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
    .sort((a, b) => b.start - a.start);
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
    rows: baselineInitialPRs.items,
    rowsTotal: baselineInitialPRs.total,
    unmergedTotal: baselineInitialPRs.unmergedTotal,
    integratedTotal: baselineInitialPRs.integratedTotal,
    prBatches: baselineInitialPRs.batches,
    turns: baselineTurns,
    turnBatches: baselineTurnBatches,
    currentBatches: baselineCurrentBatches.items,
    currentBatchesTotal: baselineCurrentBatches.total,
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
    releases: baselineReleases,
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
  const wrapStmt = (sql: string, stmt: any) => {
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = (...args: any[]) => {
      executedSql.push(sql);
      const res = origAll(...args);
      totalRowsReturned += res.length;
      return res;
    };
    stmt.get = (...args: any[]) => {
      executedSql.push(sql);
      const res = origGet(...args);
      if (res) totalRowsReturned += 1;
      return res;
    };
    return stmt;
  };
  (q.db as any).query = (sql: string) => wrapStmt(sql, origQuery(sql));
  (q.db as any).prepare = (sql: string) => wrapStmt(sql, origPrepare(sql));

  const t0 = performance.now();
  await releases.tick(repos, new Date(now));
  releases.listActive();
  await worker.tick(repos, repos);
  worker.budget(repos);
  const elapsedMs = performance.now() - t0;

  // Restore original methods before running EXPLAIN QUERY PLAN checks.
  (q.db as any).query = origQuery;
  (q.db as any).prepare = origPrepare;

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
  const executed: { sql: string; params: any[] }[] = [];
  const origQuery = q.db.query.bind(q.db);
  (q.db as any).query = (sql: string) => {
    const stmt = origQuery(sql);
    const origAll = stmt.all.bind(stmt);
    stmt.all = (...args: any[]) => {
      executed.push({ sql, params: args });
      return origAll(...args);
    };
    return stmt;
  };

  const dupRepos = ["nihongo-renshuu", "spoty-stats", "nihongo-renshuu", "spoty-stats"];
  expect(worker.listForRepos(dupRepos).map((b) => b.id)).toEqual([
    "spoty-done",
    "spoty-waiting",
    "nihongo-hold",
    "nihongo-done",
  ]);
  expect(worker.findHeld(dupRepos).map((b) => b.id)).toEqual(["spoty-waiting", "nihongo-hold"]);
  expect(worker.findWaiting(dupRepos).map((b) => b.id)).toEqual(["spoty-waiting"]);

  (q.db as any).query = origQuery;

  // Each query bound only the 2 deduplicated repos and used SQLite expression indexes.
  expect(executed).toHaveLength(3);
  const expectedIndexes = [
    "idx_batches_repo_started",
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
    const wrapStmt = (sql: string, stmt: any) => {
      if (wrapped.has(stmt)) return stmt;
      wrapped.add(stmt);
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      stmt.all = (...args: any[]) => {
        executedSql.push(sql);
        return origAll(...args);
      };
      stmt.get = (...args: any[]) => {
        executedSql.push(sql);
        return origGet(...args);
      };
      return stmt;
    };
    (q.db as any).query = (sql: string) => wrapStmt(sql, origQuery(sql));
    (q.db as any).prepare = (sql: string) => wrapStmt(sql, origPrepare(sql));

    panel.snapshot("csrf");

    (q.db as any).query = origQuery;
    (q.db as any).prepare = origPrepare;
    return executedSql;
  };

  const small = countSnapshotQueries(10, 5);
  const large = countSnapshotQueries(100, 25);
  expect(large.length).toBe(small.length);
  expect(large.length).toBeLessThan(30);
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
      expect(hasNewerBatch(b)).toBe(worker["hasNewerBatchForPRs"](b));
      expect(worker.canRetryCI(b, ctx)).toBe(worker.canRetryCI(b));
    }

    // Batch not present in history must return false, matching SQLite rowid > NULL.
    const unknownBatch = makeRetryable("not-in-db", "nihongo-renshuu", [10]);
    expect(hasNewerBatch(unknownBatch)).toBe(worker["hasNewerBatchForPRs"](unknownBatch));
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
    const state = panel["loadState"]();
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
    const origHasNewer = worker["hasNewerBatchForPRs"].bind(worker);
    let liveCalls = 0;
    worker["hasNewerBatchForPRs"] = (...args) => {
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
    const origHasNewer = worker["hasNewerBatchForPRs"].bind(worker);
    let listCalls = 0;
    let liveHasNewerCalls = 0;
    worker.listForRepos = (...args) => {
      listCalls++;
      return origListForRepos(...args);
    };
    worker["hasNewerBatchForPRs"] = (...args) => {
      liveHasNewerCalls++;
      return origHasNewer(...args);
    };

    await worker["resumeReviewed"](enabledRepos);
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

    await worker["resumeReviewed"](enabledRepos);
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
    const origHasNewer = worker["hasNewerBatchForPRs"].bind(worker);
    let listCalls = 0;
    let liveHasNewerCalls = 0;
    worker.listForRepos = (...args) => {
      listCalls++;
      return origListForRepos(...args);
    };
    worker["hasNewerBatchForPRs"] = (...args) => {
      liveHasNewerCalls++;
      return origHasNewer(...args);
    };

    await worker["schedule"](enabledRepos, enabledRepos);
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

    await worker["schedule"](enabledRepos, enabledRepos);
    expect(listCalls).toBe(1);
    expect(liveHasNewerCalls).toBe(0);
    q.db.close();
  }
});
