import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { Worker, type Batch } from "./worker";
import { Releases, publishing } from "./releases";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { classify, batchSummaries } from "./metrics";
import { processingFor } from "./processing";
import { BlockResolutions } from "./block-resolution";
import { preliminaryWith } from "./review-report";
import { ownRepo } from "./loop-api";
import { reviewTarget } from "./review-requests";
import { quota } from "./quota";
import { publicStatus } from "./health";

const repos = [
  "nihongo-renshuu",
  "asaichi-coffee",
  "spoty-stats",
  "brave-video-downloader",
];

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
  worker.findPendingFeedback(repos);
  expect(panel.metrics).toBeDefined();

  const activePlan = explain(
    q.db,
    `SELECT data FROM batches INDEXED BY idx_batches_active_pending
     WHERE json_extract(data, '$.state') IN ('awaiting','checking','merging','closing','retryQueued','requeued')
       AND json_extract(data, '$.state') IN ('awaiting','checking','merging','closing')
     ORDER BY rowid DESC`,
  );
  expect(activePlan.join(" ")).toContain(
    "SEARCH batches USING INDEX idx_batches_active_pending",
  );

  const byIdPlan = explain(
    q.db,
    "SELECT data FROM batches WHERE id = ?",
    "b1",
  );
  expect(byIdPlan.join(" ")).toContain(
    "SEARCH batches USING INDEX sqlite_autoindex_batches_1",
  );

  const pendingPlan = explain(
    q.db,
    `SELECT data FROM batches INDEXED BY idx_batches_active_pending
     WHERE json_extract(data, '$.state') IN ('awaiting','checking','merging','closing','retryQueued','requeued')
       AND json_extract(data, '$.state') IN ('retryQueued','requeued')
       AND json_extract(data, '$.repo') = ?
     ORDER BY rowid DESC LIMIT 1`,
    "nihongo-renshuu",
  );
  expect(pendingPlan.join(" ")).toContain(
    "SEARCH batches USING INDEX idx_batches_active_pending",
  );

  const supersededPlan = explain(
    q.db,
    `SELECT json_extract(data, '$.pr') AS pr FROM batches
     WHERE json_extract(data, '$.repo') = ?
       AND json_extract(data, '$.state') = 'superseded'
       AND json_extract(data, '$.pr') IS NOT NULL`,
    "nihongo-renshuu",
  );
  expect(supersededPlan.join(" ")).toContain(
    "SEARCH batches USING INDEX idx_batches_repo_state",
  );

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
    `SELECT b.data FROM batches b
     WHERE json_extract(b.data, '$.repo') IN (?,?)
       AND json_extract(b.data, '$.state') = 'done'
       AND json_extract(b.data, '$.pr') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.id = b.id)
     ORDER BY b.rowid DESC`,
    "nihongo-renshuu",
    "spoty-stats",
  );
  expect(feedbackPlan.join(" ")).toContain(
    "SEARCH b USING INDEX idx_batches_repo_state",
  );
  expect(feedbackPlan.join(" ")).toContain(
    "SEARCH f USING COVERING INDEX sqlite_autoindex_feedback_1",
  );

  const activeReleasesPlan = explain(
    q.db,
    `SELECT data FROM releases INDEXED BY idx_releases_active
     WHERE repo IN (?,?)
       AND json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
     ORDER BY rowid DESC`,
    "nihongo-renshuu",
    "spoty-stats",
  );
  expect(activeReleasesPlan.join(" ")).toContain(
    "SEARCH releases USING INDEX idx_releases_active",
  );

  const allActiveReleasesPlan = explain(
    q.db,
    `SELECT data FROM releases INDEXED BY idx_releases_active
     WHERE json_extract(data, '$.state') NOT IN ('done','skipped','failed','blocked')
     ORDER BY rowid DESC`,
  );
  expect(allActiveReleasesPlan.join(" ")).toContain(
    "USING INDEX idx_releases_active",
  );

  const recentReleasesPlan = explain(
    q.db,
    "SELECT data FROM releases WHERE repo = ? ORDER BY rowid DESC LIMIT ?",
    "nihongo-renshuu",
    12,
  );
  expect(recentReleasesPlan.join(" ")).toContain(
    "SEARCH releases USING INDEX idx_releases_repo",
  );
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
  expect(multiMetricPlan.join(" ")).toContain(
    "USING INDEX idx_metrics_updated",
  );
  expect(multiMetricPlan.join(" ")).not.toContain("TEMP B-TREE");
});

test("Dashboard.snapshot(), Worker.budget(), and findPendingFeedback() match baseline byte-for-byte", () => {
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

  // Mark one done batch as already having feedback sent.
  q.db.exec(
    "CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY,state TEXT)",
  );
  q.db.run("INSERT INTO feedback VALUES(?,?)", ["old-nihongo", "sent"]);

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
  const baselineLimits = new Map(
    baselineSelectors.map((s) => [s.repo, s.settings]),
  );
  const { paused, caps } = worker.controls.read();
  const allBatches = worker.all();
  const baselineQuota = {
    ...quota(
      allBatches,
      enabledRepos,
      now,
      worker.controls.read(),
      worker.controls.stops(),
    ),
    activeRepos: allBatches
      .filter((b) => ["awaiting", "checking", "merging", "closing"].includes(b.state))
      .map((b) => b.repo),
  };
  const baselineStopped = worker.controls
    .stops()
    .filter((s) => s === "*" || prRepos.includes(s));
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
    let reviewAction:
      | { status: string; error?: string | null }
      | undefined;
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
        } else if (
          paused ||
          worker.controls.stopped(row.repo) ||
          caps[row.repo] === 0
        ) {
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
  const baselineSnapshot = {
    prRepos,
    rows: baselineRows,
    turns: turns(baselineRows),
    batches: batchSummaries(baselineHistory),
    batchRepos: enabledRepos,
    selectors: baselineSelectors,
    quota: baselineQuota,
    stopped: baselineStopped,
    loopRepos: panel.loops?.repos ?? [],
    loopCapacity: panel.loops?.capacity(),
    onboarding: panel.onboarding,
    stamps: panel.metrics.stamps().filter((r) => prRepos.includes(r.repo)),
    worker: publicStatus(panel.lastTick),
    repos: enabledRepos,
    publish: ["nihongo-renshuu"],
    releases: baselineReleases,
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

  // Verify findPendingFeedback returns only enabled, done batches without feedback rows.
  expect(worker.findPendingFeedback(enabledRepos).map((b) => b.id)).toEqual([
    "old-spoty",
  ]);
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
  const batchOrReleaseSql = executedSql.filter((sql) =>
    /\bFROM\s+(batches|releases)\b/i.test(sql),
  );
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

  // Empty repo arrays must short-circuit without querying or creating the feedback table.
  expect(worker.listForRepos([])).toEqual([]);
  expect(worker.findHeld([])).toEqual([]);
  expect(worker.findWaiting([])).toEqual([]);
  expect(worker.findPendingFeedback([])).toEqual([]);
  const feedbackTableBefore = q.db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feedback'",
    )
    .get();
  expect(feedbackTableBefore).toBeNull();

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

  const dupRepos = [
    "nihongo-renshuu",
    "spoty-stats",
    "nihongo-renshuu",
    "spoty-stats",
  ];
  expect(worker.listForRepos(dupRepos).map((b) => b.id)).toEqual([
    "spoty-done",
    "spoty-waiting",
    "nihongo-hold",
    "nihongo-done",
  ]);
  expect(worker.findHeld(dupRepos).map((b) => b.id)).toEqual([
    "spoty-waiting",
    "nihongo-hold",
  ]);
  expect(worker.findWaiting(dupRepos).map((b) => b.id)).toEqual([
    "spoty-waiting",
  ]);
  expect(worker.findPendingFeedback(dupRepos).map((b) => b.id)).toEqual([
    "spoty-done",
    "nihongo-done",
  ]);

  (q.db as any).query = origQuery;

  // Each query bound only the 2 deduplicated repos and used SQLite expression indexes.
  expect(executed).toHaveLength(4);
  const expectedIndexes = [
    "idx_batches_repo_started",
    "idx_batches_repo_state",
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
