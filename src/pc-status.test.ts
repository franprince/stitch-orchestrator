import { expect, test } from "bun:test";
import { join } from "node:path";
import { Dashboard } from "./dashboard";
import { billingVariableAPI, GitHubError } from "./github";
import { Loops } from "./loops";
import { loopFallback, managedWorkflow } from "./managed-ci";
import { GitHubLogin } from "./oauth";
import { dashboardPage } from "./page";
import { pcRequestRunning } from "./pc-ci";
import {
  BillingRouteCache,
  billingRepo,
  bookmarkGroupStatus,
  parseBillingVariable,
  pcQueueStatus,
} from "./pc-status";
import { hasReviewTurn, separateMs } from "./project-batch";
import { ensureBatchState } from "./project-evidence";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { uiText } from "./ui/frame";
import { Worker } from "./worker";

test("parseBillingVariable validates format, positive integers, and expiry", () => {
  const now = 1_700_000_000_000;
  const untilSec = Math.floor(now / 1000) + 1800;
  expect(parseBillingVariable(`pc:12345:${untilSec}`, now)).toEqual({
    repo: "bookmark-save",
    runId: 12345,
    until: untilSec * 1000,
  });
  expect(parseBillingVariable(`pc:12345:${Math.floor(now / 1000) - 10}`, now)).toBeNull();
  expect(parseBillingVariable("invalid", now)).toBeNull();
  expect(parseBillingVariable("pc:0:9999999999", now)).toBeNull();
  expect(parseBillingVariable(null, now)).toBeNull();
});

test("billingVariableAPI restricts reads strictly to STITCH_PC_BILLING", () => {
  const api = billingVariableAPI("bookmark-save");
  expect(() => api("actions/variables/OTHER", "GET")).toThrow("Invalid billing variable read");
  expect(() => api("actions/variables/STITCH_PC_BILLING", "DELETE")).toThrow(
    "Invalid billing variable read",
  );
  expect(() => api("actions/variables/STITCH_PC_BILLING", "GET", { a: 1 })).toThrow(
    "Invalid billing variable read",
  );
});

test("BillingRouteCache respects CI policy, rate limits, 404 clearing, transient errors, and expiry", async () => {
  const now = 1_700_000_000_000;
  const untilSec = Math.floor(now / 1000) + 3600;
  let calls = 0;
  let response: () => Promise<unknown> = async () => ({ value: `pc:99:${untilSec}` });
  let rateLimited = 0;
  const cache = new BillingRouteCache(
    () => async (path) => {
      calls++;
      expect(path).toBe("actions/variables/STITCH_PC_BILLING");
      return response();
    },
    () => rateLimited,
  );

  // Skips when bookmark-save is not in repos or policy is github
  await cache.refresh({ repos: ["spoty-stats"], policy: "auto", stopped: false, now });
  await cache.refresh({ repos: ["bookmark-save"], policy: "github", stopped: false, now });
  expect(calls).toBe(0);

  // Skips when rate-limited
  rateLimited = now + 60_000;
  await cache.refresh({ repos: ["bookmark-save"], policy: "auto", stopped: false, now });
  expect(calls).toBe(0);
  rateLimited = 0;

  // Polls and caches when auto + enabled
  await cache.refresh({ repos: ["bookmark-save"], policy: "auto", stopped: false, now });
  expect(calls).toBe(1);
  expect(cache.snapshot("auto", now)).toEqual({
    repo: "bookmark-save",
    runId: 99,
    until: untilSec * 1000,
  });
  // Hidden immediately if policy switches to github
  expect(cache.snapshot("github", now)).toBeNull();

  // Preserves unexpired cache on transient 500 error
  response = async () => {
    throw new GitHubError(500, "GET", "actions/variables/STITCH_PC_BILLING");
  };
  await cache.refresh({
    repos: ["bookmark-save"],
    policy: "auto",
    stopped: false,
    now: now + 1000,
  });
  expect(cache.snapshot("auto", now + 1000)?.runId).toBe(99);

  // Clears automatically once expiry passes without another poll
  expect(cache.snapshot("auto", untilSec * 1000)).toBeNull();

  // Clears cache on 404
  response = async () => {
    throw new GitHubError(404, "GET", "actions/variables/STITCH_PC_BILLING");
  };
  await cache.refresh({ repos: ["bookmark-save"], policy: "auto", stopped: false, now });
  expect(cache.snapshot("auto", now)).toBeNull();
});

test("pcQueueStatus filters active loop_pc rows by authorized repos and preserves firstSeen wait age across refreshes", () => {
  const { db } = new Queue();
  const seen = new Map<string, number>();
  const now = 1_700_000_000_000;
  expect(pcQueueStatus(db, seen, ["bookmark-save"], now)).toEqual({
    count: 0,
    oldestSince: null,
    items: [],
  });

  db.run(
    "CREATE TABLE loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
  );
  // Active row
  db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "bookmark-save",
    10,
    "stitch/a",
    "a".repeat(40),
    "b".repeat(40),
    JSON.stringify({ run: 1, attempt: 1, checkIds: [1], direct: true }),
    now - 60_000,
  ]);
  // Inactive row (should be ignored)
  db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "bookmark-save",
    11,
    "stitch/b",
    "c".repeat(40),
    "b".repeat(40),
    JSON.stringify({ run: 2, attempt: 1, checkIds: [2], inactive: true }),
    now - 30_000,
  ]);
  // Released row (updated = 0, should be ignored)
  db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "bookmark-save",
    12,
    "stitch/c",
    "d".repeat(40),
    "b".repeat(40),
    JSON.stringify({ run: 3, attempt: 1, checkIds: [3] }),
    0,
  ]);
  // Unauthorized repository row (should be ignored)
  db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "other-repo",
    13,
    "stitch/d",
    "e".repeat(40),
    "b".repeat(40),
    JSON.stringify({ run: 4, attempt: 1, checkIds: [4] }),
    now - 90_000,
  ]);

  const first = pcQueueStatus(db, seen, ["bookmark-save"], now);
  expect(first.count).toBe(1);
  expect(first.oldestSince).toBe(now - 60_000);
  expect(first.items[0]?.pr).toBe(10);

  // Worker refreshes updated 8 minutes later; firstSeen preserves original start time
  const later = now + 8 * 60_000;
  db.run("UPDATE loop_pc SET updated=? WHERE repo=? AND pr=?", [
    later - 10_000,
    "bookmark-save",
    10,
  ]);
  const second = pcQueueStatus(db, seen, ["bookmark-save"], later);
  expect(second.count).toBe(1);
  expect(second.oldestSince).toBe(now - 60_000);

  // Empty scope clears firstSeen and returns empty snapshot
  expect(pcQueueStatus(db, seen, [], later)).toEqual({ count: 0, oldestSince: null, items: [] });
  expect(seen.size).toBe(0);

  // Re-observe then release row and confirm firstSeen is pruned
  expect(pcQueueStatus(db, seen, ["bookmark-save"], later).count).toBe(1);
  db.run("UPDATE loop_pc SET updated=0 WHERE repo=? AND pr=?", ["bookmark-save", 10]);
  const empty = pcQueueStatus(db, seen, ["bookmark-save"], later + 1000);
  expect(empty).toEqual({ count: 0, oldestSince: null, items: [] });
  expect(seen.size).toBe(0);
});

test("pcQueueStatus resets wait age when run or attempt changes for the same PR and revisions between polls", () => {
  const { db } = new Queue();
  const seen = new Map<string, number>();
  const now = 1_700_000_000_000;
  const head = "a".repeat(40);
  const base = "b".repeat(40);

  db.run(
    "CREATE TABLE loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
  );
  db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "bookmark-save",
    10,
    "stitch/a",
    head,
    base,
    JSON.stringify({ run: 100, attempt: 1, checkIds: [1] }),
    now - 60_000,
  ]);

  const initial = pcQueueStatus(db, seen, ["bookmark-save"], now);
  expect(initial.count).toBe(1);
  expect(initial.oldestSince).toBe(now - 60_000);
  expect(initial.items[0]?.since).toBe(now - 60_000);

  // Same run and attempt with refreshed updated preserves initial wait age
  const sameAttemptPoll = now + 4 * 60_000;
  db.run("UPDATE loop_pc SET updated=? WHERE repo=? AND pr=?", [
    sameAttemptPoll - 5_000,
    "bookmark-save",
    10,
  ]);
  const refreshed = pcQueueStatus(db, seen, ["bookmark-save"], sameAttemptPoll);
  expect(refreshed.oldestSince).toBe(now - 60_000);

  // Retry (new attempt) for the same PR, head, and base between polls resets wait age
  const retryPoll = now + 6 * 60_000;
  db.run("UPDATE loop_pc SET pc=?, updated=? WHERE repo=? AND pr=?", [
    JSON.stringify({ run: 100, attempt: 2, checkIds: [2] }),
    retryPoll - 5_000,
    "bookmark-save",
    10,
  ]);
  const afterRetry = pcQueueStatus(db, seen, ["bookmark-save"], retryPoll);
  expect(afterRetry.count).toBe(1);
  expect(afterRetry.oldestSince).toBe(retryPoll - 5_000);
  expect(afterRetry.items[0]?.since).toBe(retryPoll - 5_000);
  expect(seen.size).toBe(1);

  // New workflow run for the same PR, head, and base between polls also resets wait age
  const newRunPoll = now + 12 * 60_000;
  db.run("UPDATE loop_pc SET pc=?, updated=? WHERE repo=? AND pr=?", [
    JSON.stringify({ run: 101, attempt: 1, checkIds: [3] }),
    newRunPoll - 10_000,
    "bookmark-save",
    10,
  ]);
  const afterNewRun = pcQueueStatus(db, seen, ["bookmark-save"], newRunPoll);
  expect(afterNewRun.count).toBe(1);
  expect(afterNewRun.oldestSince).toBe(newRunPoll - 10_000);
  expect(afterNewRun.items[0]?.since).toBe(newRunPoll - 10_000);
  expect(seen.size).toBe(1);
});

test("dashboard tracks loop_pc wait age across worker loopFallback updates without altering loop_pc schema", async () => {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const queue = new Queue();
    const panel = new Dashboard(
      new Worker(queue),
      new Releases(queue.db),
      ["bookmark-save"],
      [],
      new GitHubLogin({ client: "", key: "", owner: "" }),
    );
    panel.billingRoute = new BillingRouteCache(
      () => async () => {
        throw new GitHubError(404, "GET", "actions/variables/STITCH_PC_BILLING");
      },
      () => 0,
    );
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const req = { run: 400, attempt: 1, checkIds: [10], direct: true as const };

    // Initial worker save at T = 0 must keep the original 7-column loop_pc schema
    loopFallback(queue.db, "bookmark-save", 25, "stitch/fix", head, base).save(req);
    const cols = queue.db
      .query<{ name: string }, []>("PRAGMA table_info(loop_pc)")
      .all()
      .map((c) => c.name);
    expect(cols).toEqual(["repo", "pr", "branch", "head", "base", "pc", "updated"]);

    // Panel observes the pending request during scheduled tick before any browser visit
    await panel.refreshBillingRoute(now);

    // Worker heartbeats at T = +2m, +4m, +8m overwrite loop_pc.updated
    for (const min of [2, 4, 8]) {
      now = 1_700_000_000_000 + min * 60_000;
      loopFallback(queue.db, "bookmark-save", 25, "stitch/fix", head, base).save(req);
    }

    const stored = queue.db
      .query<{ updated: number }, [string, number]>(
        "SELECT updated FROM loop_pc WHERE repo=? AND pr=?",
      )
      .get("bookmark-save", 25);
    expect(stored?.updated).toBe(1_700_000_000_000 + 8 * 60_000);

    // Dashboard snapshot preserves the T = 0 wait start across worker updates
    now = 1_700_000_000_000 + 8 * 60_000 + 10_000;
    const snap = panel.snapshot("csrf");
    expect(snap.pcStatus.queue.count).toBe(1);
    expect(snap.pcStatus.queue.oldestSince).toBe(1_700_000_000_000);
    expect(snap.pcStatus.queue.items[0]?.since).toBe(1_700_000_000_000);
    expect(snap.pcStatus.queue.items[0]?.updated).toBe(1_700_000_000_000 + 8 * 60_000);

    // New attempt resets wait age in panel tracking
    now += 60_000;
    const retryAt = now;
    loopFallback(queue.db, "bookmark-save", 25, "stitch/fix", head, base).save({
      ...req,
      attempt: 2,
    });
    now += 5_000;
    const afterRetry = panel.snapshot("csrf");
    expect(afterRetry.pcStatus.queue.oldestSince).toBe(retryAt);

    // Clearing (updated = 0) and re-saving same run/attempt resets wait age
    loopFallback(queue.db, "bookmark-save", 25, "stitch/fix", head, base).save(undefined);
    expect(panel.snapshot("csrf").pcStatus.queue.count).toBe(0);
    now += 60_000;
    const requeuedAt = now;
    loopFallback(queue.db, "bookmark-save", 25, "stitch/fix", head, base).save({
      ...req,
      attempt: 2,
    });
    now += 5_000;
    const afterRequeue = panel.snapshot("csrf");
    expect(afterRequeue.pcStatus.queue.oldestSince).toBe(requeuedAt);

    // Existing 7-column loop_pc table is not migrated by loopFallback
    const legacy = new Queue();
    legacy.db.run(
      "CREATE TABLE loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
    );
    legacy.db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
      "bookmark-save",
      99,
      "stitch/old",
      head,
      base,
      JSON.stringify(req),
      now - 6 * 60_000,
    ]);
    loopFallback(legacy.db, "bookmark-save", 99, "stitch/old", head, base).save(req);
    const legacyCols = legacy.db
      .query<{ name: string }, []>("PRAGMA table_info(loop_pc)")
      .all()
      .map((c) => c.name);
    expect(legacyCols).toEqual(["repo", "pr", "branch", "head", "base", "pc", "updated"]);
  } finally {
    Date.now = realNow;
  }
});

test("pcRequestRunning distinguishes queued/refused requests from executing workflow runs", () => {
  const direct = { run: 87, attempt: 1, checkIds: [97], direct: true as const };
  expect(
    pcRequestRunning(direct, new Map([[managedWorkflow, { id: 87, status: "queued" }]]), {
      workflow: managedWorkflow,
    }),
  ).toBe(false);
  expect(
    pcRequestRunning(direct, new Map([[managedWorkflow, { id: 87, status: "pending" }]]), {
      workflow: managedWorkflow,
      pendingJobVerified: true,
    }),
  ).toBe(false);
  expect(
    pcRequestRunning(direct, new Map([[managedWorkflow, { id: 87, status: "pending" }]]), {
      workflow: managedWorkflow,
    }),
  ).toBe(true);
  expect(
    pcRequestRunning(direct, new Map([[managedWorkflow, { id: 87, status: "in_progress" }]]), {
      workflow: managedWorkflow,
    }),
  ).toBe(true);
  expect(
    pcRequestRunning(
      direct,
      new Map([
        [managedWorkflow, { id: 87, status: "queued" }],
        [".github/workflows/other.yml", { id: 99, status: "in_progress" }],
      ]),
      { workflow: managedWorkflow },
    ),
  ).toBe(false);

  const fallback = { run: 40, attempt: 1, checkIds: [50] };
  expect(
    pcRequestRunning(fallback, new Map([[managedWorkflow, { id: 40, status: "completed" }]]), {
      workflow: managedWorkflow,
    }),
  ).toBe(false);
  expect(
    pcRequestRunning(fallback, new Map([[managedWorkflow, { id: 41, status: "queued" }]]), {
      workflow: managedWorkflow,
    }),
  ).toBe(false);
  expect(
    pcRequestRunning(fallback, new Map([[managedWorkflow, { id: 41, status: "in_progress" }]]), {
      workflow: managedWorkflow,
    }),
  ).toBe(true);

  const custom = {
    run: 10,
    attempt: 1,
    checkIds: [1],
    custom: [
      { workflow: ".github/workflows/a.yml", run: 10, attempt: 1, checkIds: [1], jobs: ["a"] },
      { workflow: ".github/workflows/b.yml", run: 20, attempt: 1, checkIds: [2], jobs: ["b"] },
    ],
  };
  expect(
    pcRequestRunning(
      custom,
      new Map([
        [".github/workflows/a.yml", { id: 11, status: "in_progress" }],
        [".github/workflows/b.yml", { id: 20, status: "completed" }],
      ]),
    ),
  ).toBe(false);
  expect(
    pcRequestRunning(
      custom,
      new Map([
        [".github/workflows/a.yml", { id: 11, status: "in_progress" }],
        [".github/workflows/b.yml", { id: 21, status: "queued" }],
      ]),
    ),
  ).toBe(false);
  expect(
    pcRequestRunning(
      custom,
      new Map([
        [".github/workflows/a.yml", { id: 11, status: "in_progress" }],
        [".github/workflows/b.yml", { id: 21, status: "in_progress" }],
      ]),
    ),
  ).toBe(true);
});

test("pcQueueStatus excludes running checks and stops accumulating runner-wait age while executing", () => {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const { db } = new Queue();
    const seen = new Map<string, number>();
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const req = { run: 87, attempt: 1, checkIds: [97], direct: true as const };

    // Queued at T = 0: counted in queue
    loopFallback(db, "bookmark-save", 17, "stitch/fix", head, base).save(req, false);
    const queued = pcQueueStatus(db, seen, ["bookmark-save"], now);
    expect(queued.count).toBe(1);
    expect(queued.oldestSince).toBe(now);

    // Transitions to running at T = +2m and runs past 5m: excluded from queue and wait age cleared
    now += 2 * 60_000;
    loopFallback(db, "bookmark-save", 17, "stitch/fix", head, base).save(req, true);
    expect(loopFallback(db, "bookmark-save", 17, "stitch/fix", head, base).previous).toEqual(req);
    const runningEarly = pcQueueStatus(db, seen, ["bookmark-save"], now);
    expect(runningEarly).toEqual({ count: 0, oldestSince: null, items: [] });
    expect(seen.size).toBe(0);

    now += 5 * 60_000;
    loopFallback(db, "bookmark-save", 17, "stitch/fix", head, base).save(req, true);
    const runningLong = pcQueueStatus(db, seen, ["bookmark-save"], now);
    expect(runningLong).toEqual({ count: 0, oldestSince: null, items: [] });
  } finally {
    Date.now = realNow;
  }
});

test("bookmarkGroupStatus reads active, waiting, and separate states only for the requested workspace", () => {
  const { db } = new Queue();
  expect(bookmarkGroupStatus(db, "ws-1")).toBeNull();
  db.run("CREATE TABLE bookmark_groups(workspace TEXT PRIMARY KEY,data TEXT NOT NULL)");
  db.run("INSERT INTO bookmark_groups VALUES(?,?)", [
    "ws-other",
    JSON.stringify({
      waiting: {
        member: { pr: 999, sha: "9".repeat(40) },
        since: 500,
        base: "b".repeat(40),
      },
    }),
  ]);
  db.run("INSERT INTO bookmark_groups VALUES(?,?)", [
    "ws-1",
    JSON.stringify({
      active: {
        base: "a".repeat(40),
        members: [
          { pr: 41, sha: "1".repeat(40) },
          { pr: 42, sha: "2".repeat(40) },
        ],
        id: "f".repeat(32),
        created: 1000,
        pr: 99,
      },
      separate: [{ pr: 43, sha: "3".repeat(40) }],
      since: 2000,
    }),
  ]);
  expect(bookmarkGroupStatus(db, "")).toBeNull();
  expect(bookmarkGroupStatus(db, "ws-missing")).toBeNull();
  expect(bookmarkGroupStatus(db, "ws-1")).toEqual({
    active: { members: [41, 42], created: 1000, pr: 99 },
    separate: { members: [43], since: 2000, until: 2000 + 45 * 60000 },
  });

  const reviewUntil = 2000 + 15 * 60000;
  db.run("INSERT OR REPLACE INTO bookmark_groups VALUES(?,?)", [
    "ws-1",
    JSON.stringify({
      separate: [
        { pr: 43, sha: "3".repeat(40), reviewUntil },
        { pr: 44, sha: "4".repeat(40) },
      ],
      since: 2000,
    }),
  ]);
  expect(bookmarkGroupStatus(db, "ws-1")).toEqual({
    separate: { members: [43, 44], since: 2000, reviewUntil, until: reviewUntil },
  });
});

test("bookmarkGroupStatus ignores null or structurally invalid JSON states and keeps Dashboard operational", () => {
  const invalidPayloads = [
    "null",
    "123",
    '"unexpected-string"',
    "true",
    "[]",
    JSON.stringify({ active: null, waiting: null, separate: null }),
    JSON.stringify({ active: { members: [null], created: 1000 } }),
    JSON.stringify({
      active: { members: [{ pr: 41, sha: "1".repeat(40) }, null], created: 1000 },
    }),
    JSON.stringify({ active: { members: "not-an-array", created: 1000 } }),
    JSON.stringify({ active: { members: [{ pr: "41", sha: "1".repeat(40) }], created: 1000 } }),
    JSON.stringify({ waiting: { member: null, since: 1000 } }),
    JSON.stringify({ separate: [null], since: 2000 }),
    JSON.stringify({
      separate: [{ pr: 43, sha: "3".repeat(40) }, null],
      since: 2000,
    }),
    JSON.stringify({ separate: "not-an-array", since: 2000 }),
    JSON.stringify({ separate: [{ pr: "43", sha: "3".repeat(40) }], since: 2000 }),
  ];

  // Legacy bookmark_groups table
  const legacy = new Queue();
  legacy.db.run("CREATE TABLE bookmark_groups(workspace TEXT PRIMARY KEY,data TEXT NOT NULL)");
  for (const payload of invalidPayloads) {
    legacy.db.run("INSERT OR REPLACE INTO bookmark_groups VALUES(?,?)", ["ws-invalid", payload]);
    expect(bookmarkGroupStatus(legacy.db, "ws-invalid")).toBeNull();
  }

  // Current project_batch_state table + full Dashboard.snapshot and dashboardPage render
  const queue = new Queue();
  ensureBatchState(queue.db);
  const dashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["bookmark-save"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  dashboard.loopApps = {
    workspaceFor: (repo: string) => (repo === "bookmark-save" ? "ws-invalid" : ""),
  } as Dashboard["loopApps"];
  const now = Date.now();
  dashboard.billingRoute.set({ repo: "bookmark-save", runId: 777, until: now + 30 * 60_000 });

  for (const payload of invalidPayloads) {
    queue.db.run("INSERT OR REPLACE INTO project_batch_state VALUES(?,?,?)", [
      "bookmark-save",
      "ws-invalid",
      payload,
    ]);
    expect(bookmarkGroupStatus(queue.db, "ws-invalid")).toBeNull();
    const snap = dashboard.snapshot("csrf");
    expect(snap.pcStatus.bookmarkGroup).toBeNull();
    expect(snap.pcStatus.billing?.runId).toBe(777);
    expect(dashboardPage(snap, "nonce")).toContain("dashboard-data");
  }
});

test("Dashboard.snapshot exposes pcStatus from bookmark_groups, loop_pc, and billingRoute", () => {
  const queue = new Queue();
  const dashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["bookmark-save"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  dashboard.loopApps = {
    workspaceFor: (repo: string) => (repo === "bookmark-save" ? "ws" : ""),
  } as Dashboard["loopApps"];
  const now = Date.now();
  queue.db.run("CREATE TABLE bookmark_groups(workspace TEXT PRIMARY KEY,data TEXT NOT NULL)");
  queue.db.run("INSERT INTO bookmark_groups VALUES(?,?)", [
    "ws",
    JSON.stringify({
      waiting: {
        member: { pr: 318, sha: "a".repeat(40) },
        since: now - 60_000,
        base: "b".repeat(40),
      },
    }),
  ]);
  queue.db.run(
    "CREATE TABLE loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
  );
  queue.db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "bookmark-save",
    315,
    "stitch/a",
    "c".repeat(40),
    "b".repeat(40),
    JSON.stringify({ run: 501, attempt: 1, checkIds: [901], direct: true }),
    now - 30_000,
  ]);
  dashboard.billingRoute.set({ repo: "bookmark-save", runId: 501, until: now + 30 * 60_000 });

  const snap = dashboard.snapshot("csrf");
  expect(snap.pcStatus.billing?.repo).toBe("bookmark-save");
  expect(snap.pcStatus.queue.count).toBe(1);
  expect(snap.pcStatus.bookmarkGroup?.waiting?.pr).toBe(318);
});

test("Dashboard.snapshot scopes pcStatus queue and bookmarkGroup to authorized repo and workspace", async () => {
  const queue = new Queue();
  const dashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["bookmark-save"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  const loops = new Loops(
    queue.db,
    ["bookmark-save"],
    {
      async read() {
        return { workspace: "ws-authorized", goals: [], solutions: [], tasks: [] };
      },
      async check() {
        return true;
      },
      async dismiss() {},
      async start() {
        throw Error("unused");
      },
    },
    () => false,
    dashboard.metrics,
    undefined,
    (repos) => dashboard.worker.listForRepos(repos),
    { repos: ["bookmark-save"] },
  );
  dashboard.loops = loops;
  await loops.tick();

  const now = Date.now();
  queue.db.run("CREATE TABLE bookmark_groups(workspace TEXT PRIMARY KEY,data TEXT NOT NULL)");
  // Insert unauthorized workspace first so an unscoped query would return it first.
  queue.db.run("INSERT INTO bookmark_groups VALUES(?,?)", [
    "ws-unauthorized",
    JSON.stringify({
      active: {
        base: "a".repeat(40),
        members: [
          { pr: 701, sha: "1".repeat(40) },
          { pr: 702, sha: "2".repeat(40) },
        ],
        id: "e".repeat(32),
        created: now - 120_000,
        pr: 799,
      },
    }),
  ]);
  queue.db.run("INSERT INTO bookmark_groups VALUES(?,?)", [
    "ws-authorized",
    JSON.stringify({
      waiting: {
        member: { pr: 318, sha: "a".repeat(40) },
        since: now - 60_000,
        base: "b".repeat(40),
      },
    }),
  ]);

  queue.db.run(
    "CREATE TABLE loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr))",
  );
  // Insert unauthorized repository with an older timestamp so an unscoped query would leak both item and oldestSince.
  queue.db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "other-repo",
    901,
    "stitch/other",
    "d".repeat(40),
    "e".repeat(40),
    JSON.stringify({ run: 801, attempt: 1, checkIds: [801] }),
    now - 90_000,
  ]);
  queue.db.run("INSERT INTO loop_pc VALUES(?,?,?,?,?,?,?)", [
    "bookmark-save",
    315,
    "stitch/authorized",
    "c".repeat(40),
    "b".repeat(40),
    JSON.stringify({ run: 501, attempt: 1, checkIds: [901], direct: true }),
    now - 30_000,
  ]);

  const snap = dashboard.snapshot("csrf");
  expect(snap.pcStatus.queue.count).toBe(1);
  expect(snap.pcStatus.queue.oldestSince).toBe(now - 30_000);
  expect(snap.pcStatus.queue.items.map((item) => [item.repo, item.pr])).toEqual([
    ["bookmark-save", 315],
  ]);
  expect(snap.pcStatus.bookmarkGroup?.waiting?.pr).toBe(318);
  expect(snap.pcStatus.bookmarkGroup?.active).toBeUndefined();

  // A panel scoped only to other-repo must not see bookmark-save queue items, billing, or bookmark_groups.
  const otherDashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["other-repo"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  otherDashboard.billingRoute.set({
    repo: "bookmark-save",
    runId: 501,
    until: now + 30 * 60_000,
  });
  const otherSnap = otherDashboard.snapshot("csrf");
  expect(otherSnap.pcStatus.queue.count).toBe(1);
  expect(otherSnap.pcStatus.queue.items.map((item) => [item.repo, item.pr])).toEqual([
    ["other-repo", 901],
  ]);
  expect(otherSnap.pcStatus.bookmarkGroup).toBeNull();
  expect(otherSnap.pcStatus.billing).toBeNull();
});

test("panel.js billing callout updates remaining minutes while open, removes after expiry, and clears timers on close", async () => {
  interface FakeNode {
    id: string;
    tagName: string;
    className: string;
    textContent: string;
    value: string;
    name: string;
    type: string;
    title: string;
    hidden: boolean;
    disabled: boolean;
    open: boolean;
    scrollTop: number;
    tabIndex: number;
    dataset: Record<string, string>;
    style: Record<string, string>;
    children: (FakeNode | string)[];
    selectedOptions: { text: string }[];
    parentNode: FakeNode | null;
    readonly parentElement: FakeNode | null;
    classList: {
      add: (...names: string[]) => void;
      remove: (...names: string[]) => void;
      toggle: (name: string, force?: boolean) => boolean;
      contains: (name: string) => boolean;
    };
    append: (...nodes: (FakeNode | string | number | boolean | null | undefined)[]) => void;
    replaceChildren: (
      ...nodes: (FakeNode | string | number | boolean | null | undefined)[]
    ) => void;
    remove: () => void;
    setAttribute: (key: string, value: string) => void;
    getAttribute: (key: string) => string | null;
    removeAttribute: (key: string) => void;
    addEventListener: (event: string, fn: () => void, opts?: { once?: boolean }) => void;
    dispatchEvent: (event: string) => void;
    focus: () => void;
    showModal: () => void;
    closest: (selector: string) => FakeNode | null;
    querySelector: (selector: string) => FakeNode | null;
    querySelectorAll: (selector: string) => FakeNode[];
    onchange?: (() => void) | null;
    oninput?: (() => void) | null;
    onclick?: (() => void) | null;
    onsubmit?: ((event: { preventDefault: () => void }) => void) | null;
    onblur?: (() => void) | null;
    _modalMutation?: unknown;
  }

  const walk = (root: FakeNode): FakeNode[] => {
    const out: FakeNode[] = [root];
    for (const child of root.children) {
      if (typeof child !== "string") out.push(...walk(child));
    }
    return out;
  };

  const textOf = (node: FakeNode): string => {
    const parts: string[] = [];
    if (node.textContent) parts.push(node.textContent);
    for (const child of node.children) {
      if (typeof child === "string") parts.push(child);
      else parts.push(textOf(child));
    }
    return parts.join("");
  };

  const makeElement = (id = "", tag = "div"): FakeNode => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, { fn: () => void; once?: boolean }[]>();
    const classes = new Set<string>();
    const node: FakeNode = {
      id,
      tagName: tag.toUpperCase(),
      get className() {
        return [...classes].join(" ");
      },
      set className(value: string) {
        classes.clear();
        for (const token of String(value).split(/\s+/).filter(Boolean)) classes.add(token);
      },
      textContent: "",
      value: "",
      name: "",
      type: "",
      title: "",
      hidden: false,
      disabled: false,
      open: false,
      scrollTop: 0,
      tabIndex: 0,
      dataset: {},
      style: {},
      children: [],
      selectedOptions: [{ text: "" }],
      parentNode: null,
      get parentElement() {
        return this.parentNode;
      },
      classList: {
        add(...names: string[]) {
          for (const n of names) if (n) classes.add(n);
        },
        remove(...names: string[]) {
          for (const n of names) classes.delete(n);
        },
        toggle(name: string, force?: boolean) {
          const next = force ?? !classes.has(name);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      append(...nodes: (FakeNode | string | number | boolean | null | undefined)[]) {
        for (const child of nodes) {
          if (child === null || child === undefined) continue;
          if (typeof child !== "object") {
            this.children.push(String(child));
          } else {
            child.parentNode = this;
            this.children.push(child);
          }
        }
      },
      replaceChildren(...nodes: (FakeNode | string | number | boolean | null | undefined)[]) {
        for (const child of this.children) {
          if (typeof child !== "string") child.parentNode = null;
        }
        this.children = [];
        this.textContent = "";
        this.append(...nodes);
      },
      remove() {
        const parent = this.parentNode;
        if (!parent) return;
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1);
        this.parentNode = null;
      },
      setAttribute(key: string, value: string) {
        attrs.set(key, String(value));
      },
      getAttribute(key: string) {
        return attrs.get(key) ?? null;
      },
      removeAttribute(key: string) {
        attrs.delete(key);
      },
      addEventListener(event: string, fn: () => void, opts?: { once?: boolean }) {
        const list = listeners.get(event) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(event, list);
      },
      dispatchEvent(event: string) {
        const list = listeners.get(event) ?? [];
        listeners.set(
          event,
          list.filter((entry) => !entry.once),
        );
        for (const entry of list) entry.fn();
      },
      focus() {},
      showModal() {
        this.open = true;
      },
      closest() {
        return null;
      },
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        const all = walk(this);
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return all.filter((n) => n.classList.contains(cls));
        }
        if (sel.startsWith("#")) {
          const targetId = sel.slice(1);
          return all.filter((n) => n.id === targetId);
        }
        const valueMatch = sel.match(/^\[value="([^"]+)"\]$/);
        if (valueMatch) {
          return all.filter((n) => n.value === valueMatch[1]);
        }
        return [];
      },
    };
    return node;
  };

  let fakeNow = 1_760_000_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const fakeSetTimeout = (fn: () => void, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { due: fakeNow + Math.max(0, ms), fn });
    return id;
  };
  const fakeClearTimeout = (id: number) => {
    timers.delete(id);
  };
  const advanceTime = (ms: number) => {
    const target = fakeNow + ms;
    while (true) {
      let earliestId = 0;
      let earliestDue = Infinity;
      for (const [id, entry] of timers) {
        if (entry.due <= target && entry.due < earliestDue) {
          earliestDue = entry.due;
          earliestId = id;
        }
      }
      if (!earliestId) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      fakeNow = earliestDue;
      entry?.fn();
    }
    fakeNow = target;
  };

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(value?: string | number | Date) {
      if (value === undefined) super(fakeNow);
      else super(value);
    }
    static override now() {
      return fakeNow;
    }
  }

  const root = makeElement("root", "div");
  const elements = new Map<string, FakeNode>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "detail" || id === "modal" || id === "help" ? "dialog" : "div";
      const el = makeElement(id, tag);
      root.append(el);
      elements.set(id, el);
    }
    return elements.get(id) as FakeNode;
  };
  const noticeEl = getEl("notice");
  noticeEl.hidden = true;
  const dismissBtn = makeElement("", "button");
  dismissBtn.className = "dismiss";
  noticeEl.append(dismissBtn);
  const closedOpt = makeElement("", "option");
  closedOpt.value = "closed";
  getEl("state").append(closedOpt);

  const csrfInput = makeElement("", "input");
  csrfInput.name = "csrf";
  csrfInput.value = "test-csrf";

  const doc = {
    hidden: false,
    activeElement: null,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeElement("", tag),
    createElementNS: (_ns: string, tag: string) => makeElement("", tag),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === 'input[name="csrf"]' ? [csrfInput] : []),
  };

  class FakeOption {
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  const queue = new Queue();
  const worker = new Worker(queue);
  const dashboard = new Dashboard(
    worker,
    new Releases(queue.db),
    ["bookmark-save", "other-repo"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  const until = fakeNow + 3 * 60_000;
  dashboard.billingRoute.set({ repo: "bookmark-save", runId: 501, until });
  const snapshot = dashboard.snapshot("test-csrf");
  snapshot.pcStatus = {
    ...snapshot.pcStatus,
    billing: { repo: "bookmark-save", runId: 501, until },
  };
  snapshot.projectSettings = [
    { repo: "bookmark-save", ci: "auto", routine: undefined, workflows: [] },
    { repo: "other-repo", ci: "auto", routine: undefined, workflows: [] },
  ];

  const classificationSource = uiText("classification.js");
  const processingSource = uiText("processing.js");
  const reasonsSource = uiText("reasons.js");
  const panelSource = uiText("panel.js");
  const run = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "Option",
    "CSS",
    "Date",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "createLoopPanel",
    "createSelector",
    "createProcessingDialog",
    "createResolutionDialog",
    "createConflictsDialog",
    "createUnblockDialog",
    "buildBatchMap",
    [
      classificationSource,
      processingSource,
      reasonsSource,
      panelSource,
      "return { projectControls, showDetail };",
    ].join("\n"),
  );

  const env = run(
    structuredClone(snapshot),
    doc,
    { onhashchange: null, scrollTo() {}, addEventListener() {} },
    { hash: "#releases", search: "", replace() {}, reload() {} },
    { replaceState() {} },
    async () => new Response("{}", { status: 200 }),
    class {},
    FakeOption,
    { escape: (v: string) => v },
    FakeDate,
    fakeSetTimeout,
    fakeClearTimeout,
    () => 1,
    () => {},
    () => ({ invalidate() {}, display() {}, sync: async () => {} }),
    () => ({}),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({}),
  ) as { projectControls: (initialRepo: string) => { form: FakeNode } };

  // 1. Open project settings while 3 minutes remain in the billing window.
  const { form } = env.projectControls("bookmark-save");
  const findCallout = () => form.querySelector(".github-limit-callout");
  const initialCallout = findCallout();
  expect(initialCallout).not.toBeNull();
  expect(initialCallout?.hidden).toBe(false);
  expect(textOf(initialCallout as FakeNode)).toContain("quedan 3 min");

  // 2. Advance 61s: countdown must refresh to 2 min while dialog stays open.
  advanceTime(61_000);
  const after1Min = findCallout();
  expect(after1Min).not.toBeNull();
  expect(after1Min?.hidden).toBe(false);
  expect(textOf(after1Min as FakeNode)).toContain("quedan 2 min");

  // 3. Advance another 60s: countdown must refresh to 1 min.
  advanceTime(60_000);
  const after2Min = findCallout();
  expect(after2Min).not.toBeNull();
  expect(textOf(after2Min as FakeNode)).toContain("quedan 1 min");

  // 4. Advance past expiry: callout must be removed and no billing timers left pending.
  advanceTime(61_000);
  expect(findCallout()).toBeNull();
  expect(timers.size).toBe(0);

  // 5. Re-open with a fresh active window and close #detail before expiry: timer must be cleared.
  const until2 = fakeNow + 5 * 60_000;
  snapshot.pcStatus = {
    ...snapshot.pcStatus,
    billing: { repo: "bookmark-save", runId: 502, until: until2 },
  };
  const env2 = run(
    structuredClone(snapshot),
    doc,
    { onhashchange: null, scrollTo() {}, addEventListener() {} },
    { hash: "#releases", search: "", replace() {}, reload() {} },
    { replaceState() {} },
    async () => new Response("{}", { status: 200 }),
    class {},
    FakeOption,
    { escape: (v: string) => v },
    FakeDate,
    fakeSetTimeout,
    fakeClearTimeout,
    () => 1,
    () => {},
    () => ({ invalidate() {}, display() {}, sync: async () => {} }),
    () => ({}),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({}),
  ) as {
    projectControls: (initialRepo: string) => { form: FakeNode };
    showDetail: (title: string, ...content: FakeNode[]) => void;
  };
  const { form: form2 } = env2.projectControls("bookmark-save");
  expect(timers.size).toBe(1);
  // Switching to another project must clear the previous project's billing timer.
  const repoSelect = walk(form2).find((n) => n.tagName === "SELECT" && n.name === "repo");
  expect(repoSelect).toBeDefined();
  if (repoSelect) {
    repoSelect.value = "other-repo";
    repoSelect.onchange?.();
  }
  expect(timers.size).toBe(0);
  // Switching back re-arms the timer, and closing #detail clears it.
  if (repoSelect) {
    repoSelect.value = "bookmark-save";
    repoSelect.onchange?.();
  }
  expect(timers.size).toBe(1);
  getEl("detail").dispatchEvent("close");
  expect(timers.size).toBe(0);

  // 6. Mounting settings in #detail keeps its billing timer alive while open,
  // and replacing #detail content without closing the dialog cancels it.
  const detailEl = getEl("detail");
  const { form: form3 } = env2.projectControls("bookmark-save");
  env2.showDetail("Configuración", form3);
  expect(detailEl.open).toBe(true);
  expect(timers.size).toBe(1);
  const callout3 = form3.querySelector(".github-limit-callout");
  expect(callout3).not.toBeNull();
  expect(textOf(callout3 as FakeNode)).toContain("quedan 5 min");
  advanceTime(61_000);
  expect(textOf(callout3 as FakeNode)).toContain("quedan 4 min");

  // Replace #detail content without closing #detail (e.g. navigating to model selector).
  env2.showDetail("Selector de modelos", makeElement("", "p"));
  expect(detailEl.open).toBe(true);
  expect(timers.size).toBe(0);
  // Advancing time must not update the detached form's callout.
  advanceTime(61_000);
  expect(textOf(callout3 as FakeNode)).toContain("quedan 4 min");

  // 7. Replacing #detail with a fresh settings form leaves only the new form's timer active.
  const { form: form4 } = env2.projectControls("bookmark-save");
  env2.showDetail("Configuración", form4);
  expect(timers.size).toBe(1);
  const callout4 = form4.querySelector(".github-limit-callout");
  expect(callout4).not.toBeNull();
  expect(textOf(callout4 as FakeNode)).toContain("quedan 3 min");

  const { form: form5 } = env2.projectControls("bookmark-save");
  env2.showDetail("Configuración", form5);
  expect(timers.size).toBe(1);
  const callout5 = form5.querySelector(".github-limit-callout");
  expect(callout5).not.toBeNull();
  expect(textOf(callout5 as FakeNode)).toContain("quedan 3 min");

  advanceTime(61_000);
  expect(textOf(callout5 as FakeNode)).toContain("quedan 2 min");
  expect(textOf(callout4 as FakeNode)).toContain("quedan 3 min");

  detailEl.dispatchEvent("close");
  expect(timers.size).toBe(0);
});

test("preview server preserves 8-minute and 4-minute PC queue wait ages and triggers long-wait alert", async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);

  const proc = Bun.spawn([process.execPath, "--no-env-file", "preview.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, PREVIEW_PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const health = await fetch(`${baseUrl}/health`);
        if (health.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // Wait for preview server to bind.
      }
      await Bun.sleep(50);
    }
    expect(ready).toBeTrue();

    const res = await fetch(`${baseUrl}/dashboard/data`);
    expect(res.status).toBe(200);
    const snapshot = (await res.json()) as {
      pcStatus: {
        queue: {
          count: number;
          oldestSince: number | null;
          items: { repo: string; pr: number; since: number; updated: number; direct?: true }[];
        };
      };
    };
    const fetchedAt = Date.now();
    const { queue } = snapshot.pcStatus;
    expect(queue.count).toBe(2);

    const pr315 = queue.items.find((item) => item.repo === "bookmark-save" && item.pr === 315);
    const pr316 = queue.items.find((item) => item.repo === "bookmark-save" && item.pr === 316);
    expect(pr315).toBeDefined();
    expect(pr316).toBeDefined();

    const wait315Min = Math.floor((fetchedAt - (pr315?.since ?? fetchedAt)) / 60_000);
    const wait316Min = Math.floor((fetchedAt - (pr316?.since ?? fetchedAt)) / 60_000);
    expect(wait315Min).toBe(8);
    expect(wait316Min).toBe(4);
    expect(queue.oldestSince).toBe(pr315?.since ?? null);

    // Render pcStatusSection() in panel.js with the preview snapshot and verify the alert.
    interface MiniNode {
      id: string;
      tagName: string;
      className: string;
      textContent: string;
      title: string;
      hidden: boolean;
      value: string;
      name: string;
      children: (MiniNode | string)[];
      classList: {
        add: (...names: string[]) => void;
        remove: (...names: string[]) => void;
        toggle: (name: string, force?: boolean) => boolean;
        contains: (name: string) => boolean;
      };
      append: (...nodes: (MiniNode | string | number | boolean | null | undefined)[]) => void;
      replaceChildren: (
        ...nodes: (MiniNode | string | number | boolean | null | undefined)[]
      ) => void;
      setAttribute: (key: string, value: string) => void;
      getAttribute: (key: string) => string | null;
      addEventListener: () => void;
      querySelector: (selector: string) => MiniNode | null;
      querySelectorAll: (selector: string) => MiniNode[];
    }
    const walk = (root: MiniNode): MiniNode[] => {
      const out: MiniNode[] = [root];
      for (const child of root.children) {
        if (typeof child !== "string") out.push(...walk(child));
      }
      return out;
    };
    const makeNode = (id = "", tag = "div"): MiniNode => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const node: MiniNode = {
        id,
        tagName: tag.toUpperCase(),
        get className() {
          return [...classes].join(" ");
        },
        set className(value: string) {
          classes.clear();
          for (const token of String(value).split(/\s+/).filter(Boolean)) classes.add(token);
        },
        textContent: "",
        title: "",
        hidden: false,
        value: "",
        name: "",
        children: [],
        classList: {
          add(...names: string[]) {
            for (const n of names) if (n) classes.add(n);
          },
          remove(...names: string[]) {
            for (const n of names) classes.delete(n);
          },
          toggle(name: string, force?: boolean) {
            const next = force ?? !classes.has(name);
            if (next) classes.add(name);
            else classes.delete(name);
            return next;
          },
          contains(name: string) {
            return classes.has(name);
          },
        },
        append(...nodes) {
          for (const child of nodes) {
            if (child === null || child === undefined) continue;
            this.children.push(typeof child === "object" ? child : String(child));
          }
        },
        replaceChildren(...nodes) {
          this.children = [];
          this.textContent = "";
          this.append(...nodes);
        },
        setAttribute(key: string, value: string) {
          attrs.set(key, String(value));
        },
        getAttribute(key: string) {
          return attrs.get(key) ?? null;
        },
        addEventListener() {},
        querySelector(sel: string) {
          return this.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel: string) {
          const all = walk(this);
          if (sel.startsWith(".")) {
            const cls = sel.slice(1);
            return all.filter((n) => n.classList.contains(cls));
          }
          if (sel.startsWith("#")) {
            const targetId = sel.slice(1);
            return all.filter((n) => n.id === targetId);
          }
          return [];
        },
      };
      return node;
    };
    const textOf = (node: MiniNode): string => {
      const parts: string[] = [];
      if (node.textContent) parts.push(node.textContent);
      for (const child of node.children) {
        parts.push(typeof child === "string" ? child : textOf(child));
      }
      return parts.join("");
    };

    const elements = new Map<string, MiniNode>();
    const getEl = (id: string) => {
      if (!elements.has(id)) {
        elements.set(id, makeNode(id, id === "detail" || id === "modal" ? "dialog" : "div"));
      }
      return elements.get(id) as MiniNode;
    };
    const noticeEl = getEl("notice");
    noticeEl.hidden = true;
    const dismissBtn = makeNode("", "button");
    dismissBtn.className = "dismiss";
    noticeEl.append(dismissBtn);
    const closedOpt = makeNode("", "option");
    closedOpt.value = "closed";
    getEl("state").append(closedOpt);

    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(value?: string | number | Date) {
        if (value === undefined) super(fetchedAt);
        else super(value);
      }
      static override now() {
        return fetchedAt;
      }
    }

    const classificationSource = uiText("classification.js");
    const processingSource = uiText("processing.js");
    const reasonsSource = uiText("reasons.js");
    const panelSource = uiText("panel.js");

    const run = new Function(
      "data",
      "document",
      "window",
      "location",
      "history",
      "fetch",
      "FormData",
      "Option",
      "CSS",
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "createLoopPanel",
      "createSelector",
      "createProcessingDialog",
      "createResolutionDialog",
      "createConflictsDialog",
      "createUnblockDialog",
      "buildBatchMap",
      [
        classificationSource,
        processingSource,
        reasonsSource,
        panelSource,
        "return { pcStatusSection };",
      ].join("\n"),
    );

    const env = run(
      structuredClone(snapshot),
      {
        hidden: false,
        activeElement: null,
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => makeNode("", tag),
        createElementNS: (_ns: string, tag: string) => makeNode("", tag),
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      { onhashchange: null, scrollTo() {}, addEventListener() {} },
      { hash: "#releases", search: "", replace() {}, reload() {} },
      { replaceState() {} },
      async () => new Response("{}", { status: 200 }),
      class {},
      class {
        constructor(
          public text: string,
          public value: string,
        ) {}
      },
      { escape: (v: string) => v },
      FixedDate,
      () => 1,
      () => {},
      () => 1,
      () => {},
      () => ({ invalidate() {}, display() {}, sync: async () => {} }),
      () => ({}),
      () => ({ open() {} }),
      () => ({ open() {} }),
      () => ({ open() {} }),
      () => ({ open() {} }),
      () => ({}),
    ) as { pcStatusSection: () => MiniNode[] };

    const container = makeNode("pc-section", "section");
    container.append(...env.pcStatusSection());
    const allNodes = walk(container);

    const queueSpan = allNodes.find(
      (n) =>
        n.tagName === "SPAN" &&
        n.classList.contains("orange") &&
        textOf(n).includes("2 PRs esperando (el más antiguo hace 8 min)"),
    );
    expect(queueSpan).toBeDefined();

    const alertParagraph = allNodes.find(
      (n) =>
        n.tagName === "P" &&
        n.classList.contains("orange") &&
        textOf(n).includes(
          "La espera del runner de PC supera los 8 min. Si persiste, revisá temperatura o memoria en la PC.",
        ),
    );
    expect(alertParagraph).toBeDefined();
  } finally {
    proc.kill();
    await proc.exited;
  }
});

interface HealthFakeNode {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  name: string;
  type: string;
  title: string;
  hidden: boolean;
  disabled: boolean;
  open: boolean;
  scrollTop: number;
  tabIndex: number;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: (HealthFakeNode | string)[];
  selectedOptions: { text: string }[];
  parentNode: HealthFakeNode | null;
  readonly parentElement: HealthFakeNode | null;
  readonly elements: Record<string, HealthFakeNode>;
  readonly validity: { valid: boolean };
  readonly valueAsNumber: number;
  classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };
  append: (...nodes: (HealthFakeNode | string | number | boolean | null | undefined)[]) => void;
  add: (option: { text: string; value: string }) => void;
  replaceChildren: (
    ...nodes: (HealthFakeNode | string | number | boolean | null | undefined)[]
  ) => void;
  remove: () => void;
  setAttribute: (key: string, value: string) => void;
  getAttribute: (key: string) => string | null;
  removeAttribute: (key: string) => void;
  addEventListener: (event: string, fn: () => void, opts?: { once?: boolean }) => void;
  dispatchEvent: (event: string) => void;
  showModal: () => void;
  close: () => void;
  focus: () => void;
  setCustomValidity: (msg: string) => void;
  closest: (selector: string) => HealthFakeNode | null;
  querySelector: (selector: string) => HealthFakeNode | null;
  querySelectorAll: (selector: string) => HealthFakeNode[];
  onclose?: (() => void) | null;
}

async function createHealthDetailHarness(
  pcStatus: ReturnType<Dashboard["snapshot"]>["pcStatus"],
  initialNow?: number,
  rollout?: ReturnType<Dashboard["snapshot"]>["rollout"],
) {
  const walk = (root: HealthFakeNode): HealthFakeNode[] => {
    const out: HealthFakeNode[] = [root];
    for (const child of root.children) {
      if (typeof child !== "string") out.push(...walk(child));
    }
    return out;
  };
  const textOf = (node: HealthFakeNode | string | undefined): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    const own = typeof node.textContent === "string" ? node.textContent : "";
    const kids = node.children.map(textOf).join(" ");
    return `${own} ${kids}`.trim();
  };
  const fieldValue = (root: HealthFakeNode | undefined, label: string): string => {
    if (!root) return "";
    for (const dl of walk(root).filter((n) => n.tagName === "DL")) {
      const kids = dl.children;
      for (let i = 0; i < kids.length - 1; i++) {
        const dt = kids[i];
        const dd = kids[i + 1];
        if (typeof dt !== "string" && dt.tagName === "DT" && textOf(dt) === label) {
          return textOf(dd);
        }
      }
    }
    return "";
  };

  const makeElement = (id = "", tag = "div"): HealthFakeNode => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, { fn: () => void; once?: boolean }[]>();
    const classes = new Set<string>();
    const node: HealthFakeNode = {
      id,
      tagName: tag.toUpperCase(),
      get className() {
        return [...classes].join(" ");
      },
      set className(value: string) {
        classes.clear();
        for (const token of String(value).split(/\s+/).filter(Boolean)) classes.add(token);
      },
      textContent: "",
      value: "",
      name: "",
      type: "",
      title: "",
      hidden: false,
      disabled: false,
      open: false,
      scrollTop: 0,
      tabIndex: 0,
      dataset: {},
      style: {},
      children: [],
      selectedOptions: [{ text: "" }],
      parentNode: null,
      get parentElement() {
        return this.parentNode;
      },
      get elements() {
        const named: Record<string, HealthFakeNode> = {};
        for (const n of walk(this)) {
          if (n.name) named[n.name] = n;
        }
        return named;
      },
      get validity() {
        return { valid: true };
      },
      get valueAsNumber() {
        return Number(this.value);
      },
      classList: {
        add(...names: string[]) {
          for (const n of names) if (n) classes.add(n);
        },
        remove(...names: string[]) {
          for (const n of names) classes.delete(n);
        },
        toggle(name: string, force?: boolean) {
          const next = force ?? !classes.has(name);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      append(...nodes) {
        for (const child of nodes) {
          if (child === null || child === undefined) continue;
          if (typeof child !== "object") {
            this.children.push(String(child));
          } else {
            child.parentNode = this;
            this.children.push(child);
          }
        }
      },
      add(option) {
        const opt = makeElement("", "option");
        opt.textContent = option.text;
        opt.value = option.value;
        this.append(opt);
      },
      replaceChildren(...nodes) {
        for (const child of this.children) {
          if (typeof child !== "string") child.parentNode = null;
        }
        this.children = [];
        this.textContent = "";
        this.append(...nodes);
      },
      remove() {
        const parent = this.parentNode;
        if (!parent) return;
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1);
        this.parentNode = null;
      },
      setAttribute(key: string, value: string) {
        attrs.set(key, String(value));
      },
      getAttribute(key: string) {
        return attrs.get(key) ?? null;
      },
      removeAttribute(key: string) {
        attrs.delete(key);
      },
      addEventListener(event: string, fn: () => void, opts?: { once?: boolean }) {
        const list = listeners.get(event) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(event, list);
      },
      dispatchEvent(event: string) {
        const list = listeners.get(event) ?? [];
        listeners.set(
          event,
          list.filter((entry) => !entry.once),
        );
        for (const entry of list) entry.fn();
      },
      showModal() {
        this.open = true;
      },
      close() {
        if (!this.open) return;
        this.open = false;
        this.onclose?.();
        this.dispatchEvent("close");
      },
      focus() {},
      setCustomValidity() {},
      closest() {
        return null;
      },
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        const all = walk(this);
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return all.filter((n) => n.classList.contains(cls));
        }
        if (sel.startsWith("#")) {
          const targetId = sel.slice(1);
          return all.filter((n) => n.id === targetId);
        }
        return [];
      },
    };
    return node;
  };

  let fakeNow = initialNow ?? Date.now();
  let nextTimerId = 1;
  const maxBrowserTimeoutMs = 2_147_483_647;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const fakeSetTimeout = (fn: () => void, ms = 0) => {
    const id = nextTimerId++;
    const normalized = Number.isFinite(ms) ? Math.trunc(ms) : 0;
    const effectiveMs = normalized > maxBrowserTimeoutMs || normalized < 0 ? 1 : normalized;
    timers.set(id, { due: fakeNow + effectiveMs, fn });
    return id;
  };
  const fakeClearTimeout = (id: number) => {
    timers.delete(id);
  };

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(value?: string | number | Date) {
      if (value === undefined) super(fakeNow);
      else super(value);
    }
    static override now() {
      return fakeNow;
    }
  }

  const root = makeElement("root", "div");
  const elements = new Map<string, HealthFakeNode>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "detail" || id === "modal" || id === "help" ? "dialog" : "div";
      const el = makeElement(id, tag);
      root.append(el);
      elements.set(id, el);
    }
    return elements.get(id) as HealthFakeNode;
  };
  const noticeEl = getEl("notice");
  noticeEl.hidden = true;
  const dismissBtn = makeElement("", "button");
  dismissBtn.className = "dismiss";
  noticeEl.append(dismissBtn);
  const closedOpt = makeElement("", "option");
  closedOpt.value = "closed";
  getEl("state").append(closedOpt);

  const csrfInput = makeElement("", "input");
  csrfInput.name = "csrf";
  csrfInput.value = "test-csrf";

  const queue = new Queue();
  const dashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["bookmark-save"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  const snapshot = dashboard.snapshot("test-csrf");
  snapshot.pcStatus = pcStatus;
  if (rollout !== undefined) snapshot.rollout = rollout;

  const classificationSource = uiText("classification.js");
  const processingSource = uiText("processing.js");
  const reasonsSource = uiText("reasons.js");
  const panelSource = uiText("panel.js");
  const run = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "Option",
    "CSS",
    "Date",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "createLoopPanel",
    "createSelector",
    "createProcessingDialog",
    "createResolutionDialog",
    "createConflictsDialog",
    "createUnblockDialog",
    "buildBatchMap",
    "selectorDetail",
    [
      classificationSource,
      processingSource,
      reasonsSource,
      panelSource,
      "return { healthDetail };",
    ].join("\n"),
  );

  const api = run(
    structuredClone(snapshot),
    {
      hidden: false,
      activeElement: null,
      getElementById: (id: string) => getEl(id),
      createElement: (tag: string) => makeElement("", tag),
      createElementNS: (_ns: string, tag: string) => makeElement("", tag),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === 'input[name="csrf"]' ? [csrfInput] : []),
    },
    { onhashchange: null, scrollTo() {}, addEventListener() {} },
    { hash: "#releases", search: "", replace() {}, reload() {} },
    { replaceState() {} },
    async () => new Response("{}", { status: 200 }),
    class {},
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
    { escape: (v: string) => v },
    FakeDate,
    fakeSetTimeout,
    fakeClearTimeout,
    () => 1,
    () => {},
    () => ({ invalidate() {}, display() {}, sync: async () => {} }),
    () => ({}),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({}),
    () => {},
  ) as { healthDetail: () => void };

  return {
    api,
    elements,
    timers,
    textOf,
    fieldValue,
    advanceNow(ms: number) {
      fakeNow += ms;
    },
    runTimersUntil(targetNow: number, maxTicks = 50) {
      let ticks = 0;
      while (ticks < maxTicks) {
        let nextId: number | null = null;
        let nextEntry: { due: number; fn: () => void } | null = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.due <= targetNow && (!nextEntry || entry.due < nextEntry.due)) {
            nextId = id;
            nextEntry = entry;
          }
        }
        if (nextId === null || !nextEntry) break;
        timers.delete(nextId);
        fakeNow = Math.max(fakeNow, nextEntry.due);
        ticks++;
        nextEntry.fn();
      }
      fakeNow = Math.max(fakeNow, targetNow);
      return ticks;
    },
  };
}

test("healthDetail pcStatusSection attributes solo fallback window only to the first separate PR and marks queued PRs", async () => {
  const now = Date.now();

  // 1. Two separate PRs with no active batch: only the first gets the remaining window,
  //    and the second is distinguished as queued.
  const twoSeparate = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: {
        separate: {
          members: [142, 145],
          since: now - 17 * 60_000,
          until: now + 28 * 60_000,
        },
      },
    },
    now,
  );
  twoSeparate.api.healthDetail();
  const separateText = twoSeparate.fieldValue(
    twoSeparate.elements.get("detail-content"),
    "Respaldo individual",
  );
  expect(separateText).toBe("#142 · quedan 28 min de ventana · en cola: #145");
  expect(separateText).not.toContain("#142, #145 · quedan");

  // 2. Two separate PRs while an active batch holds the slot: all separate PRs are queued.
  const queuedBehindActive = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: {
        active: {
          members: [130, 131],
          pr: 140,
          created: now - 5 * 60_000,
        },
        separate: {
          members: [142, 145],
          since: now - 17 * 60_000,
          until: now + 28 * 60_000,
        },
      },
    },
    now,
  );
  queuedBehindActive.api.healthDetail();
  const queuedText = queuedBehindActive.fieldValue(
    queuedBehindActive.elements.get("detail-content"),
    "Respaldo individual",
  );
  expect(queuedText).toBe("#142, #145 en cola");
  expect(queuedText).not.toContain("quedan");

  // 3. Single separate PR with no active batch: shows remaining window without queued suffix.
  const singleSeparate = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: {
        separate: {
          members: [142],
          since: now - 30 * 60_000,
          until: now + 15 * 60_000,
        },
      },
    },
    now,
  );
  singleSeparate.api.healthDetail();
  const singleText = singleSeparate.fieldValue(
    singleSeparate.elements.get("detail-content"),
    "Respaldo individual",
  );
  expect(singleText).toBe("#142 · quedan 15 min de ventana");
  expect(singleText).not.toContain("en cola");

  // 4. First separate PR awaiting review after branch update: distinguishes pending review
  //    with the 15-minute review deadline instead of the 45-minute solo fallback window.
  const pendingReview = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: {
        separate: {
          members: [142, 145],
          since: now - 3 * 60_000,
          reviewUntil: now + 12 * 60_000,
          until: now + 12 * 60_000,
        },
      },
    },
    now,
  );
  pendingReview.api.healthDetail();
  const pendingReviewText = pendingReview.fieldValue(
    pendingReview.elements.get("detail-content"),
    "Respaldo individual",
  );
  expect(pendingReviewText).toBe("#142 · revisión pendiente · quedan 12 min · en cola: #145");
  expect(pendingReviewText).not.toContain("de ventana");
});

test("healthDetail pcStatusSection attributes PC queue wait age to the oldest request when multiple PRs are queued", async () => {
  const now = Date.now();

  // 1. Two queued requests with different wait ages (8 min vs 2 min):
  //    wait age must be attributed specifically to the oldest request, not all PRs.
  const olderSince = now - (8 * 60_000 + 5_000);
  const newerSince = now - (2 * 60_000 + 5_000);
  const twoQueued = await createHealthDetailHarness(
    {
      billing: null,
      queue: {
        count: 2,
        oldestSince: olderSince,
        items: [
          {
            repo: "bookmark-save",
            pr: 315,
            since: olderSince,
            updated: now - 10_000,
            direct: true,
          },
          {
            repo: "bookmark-save",
            pr: 316,
            since: newerSince,
            updated: now - 10_000,
            direct: true,
          },
        ],
      },
      bookmarkGroup: null,
    },
    now,
  );
  twoQueued.api.healthDetail();
  const twoQueuedText = twoQueued.fieldValue(
    twoQueued.elements.get("detail-content"),
    "Cola en PC",
  );
  expect(twoQueuedText).toBe(
    "2 PRs esperando (el más antiguo hace 8 min) · sin telemetría directa de la PC",
  );
  expect(twoQueuedText).not.toContain("2 PRs esperando hace 8 min");

  // 2. Two queued requests with different sub-minute ages (40s vs 10s):
  //    still attributes the wait time to the oldest request.
  const twoRecent = await createHealthDetailHarness(
    {
      billing: null,
      queue: {
        count: 2,
        oldestSince: now - 40_000,
        items: [
          { repo: "bookmark-save", pr: 315, since: now - 40_000, updated: now - 5_000 },
          { repo: "bookmark-save", pr: 316, since: now - 10_000, updated: now - 5_000 },
        ],
      },
      bookmarkGroup: null,
    },
    now,
  );
  twoRecent.api.healthDetail();
  const twoRecentText = twoRecent.fieldValue(
    twoRecent.elements.get("detail-content"),
    "Cola en PC",
  );
  expect(twoRecentText).toBe(
    "2 PRs esperando (el más antiguo < 1 min) · sin telemetría directa de la PC",
  );
  expect(twoRecentText).not.toContain("2 PRs esperando (< 1 min)");

  // 3. Single queued request: keeps singular copy without "el más antiguo".
  const singleQueued = await createHealthDetailHarness(
    {
      billing: null,
      queue: {
        count: 1,
        oldestSince: now - (6 * 60_000 + 5_000),
        items: [
          {
            repo: "bookmark-save",
            pr: 315,
            since: now - (6 * 60_000 + 5_000),
            updated: now - 10_000,
          },
        ],
      },
      bookmarkGroup: null,
    },
    now,
  );
  singleQueued.api.healthDetail();
  const singleQueuedText = singleQueued.fieldValue(
    singleQueued.elements.get("detail-content"),
    "Cola en PC",
  );
  expect(singleQueuedText).toBe(
    "Esperando runner de PC hace 6 min · sin telemetría directa de la PC",
  );
  expect(singleQueuedText).not.toContain("el más antiguo");
});

test("healthDetail refreshes PC status queue wait, 5-minute warning, billing expiry, and batch countdown while open and cleans up on close", async () => {
  const now = Date.UTC(2026, 11, 29, 15, 0, 0);
  const h = await createHealthDetailHarness(
    {
      billing: {
        repo: "bookmark-save",
        runId: 9001,
        until: now + 90_000,
      },
      queue: {
        count: 1,
        oldestSince: now - 4 * 60_000,
        items: [
          {
            repo: "bookmark-save",
            pr: 318,
            since: now - 4 * 60_000,
            updated: now - 10_000,
            direct: true,
          },
        ],
      },
      bookmarkGroup: {
        waiting: {
          pr: 318,
          since: now - 2 * 60_000,
          until: now + 3 * 60_000,
        },
      },
    },
    now,
  );

  h.api.healthDetail();
  const detailContent = h.elements.get("detail-content");
  const detailDialog = h.elements.get("detail");
  expect(detailDialog?.open).toBe(true);
  expect(h.fieldValue(detailContent, "Cola en PC")).toBe(
    "Esperando runner de PC hace 4 min · sin telemetría directa de la PC",
  );
  expect(h.textOf(detailContent)).not.toContain("La espera del runner de PC supera los");
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toContain(
    "bookmark-save · Directo en PC hasta",
  );
  expect(h.fieldValue(detailContent, "Lote de bookmark-save")).toBe(
    "Reuniendo PR #318 · faltan 3 min para integrar",
  );
  expect(h.timers.size).toBeGreaterThan(0);

  // Advance 61 seconds while dialog stays open: queue crosses 5 min and warning appears
  h.advanceNow(61_000);
  const firstEntries = [...h.timers.entries()];
  for (const [id, entry] of firstEntries) {
    h.timers.delete(id);
    entry.fn();
  }

  expect(h.fieldValue(detailContent, "Cola en PC")).toBe(
    "Esperando runner de PC hace 5 min · sin telemetría directa de la PC",
  );
  expect(h.textOf(detailContent)).toContain(
    "La espera del runner de PC supera los 5 min. Si persiste, revisá temperatura o memoria en la PC.",
  );
  expect(h.fieldValue(detailContent, "Lote de bookmark-save")).toBe(
    "Reuniendo PR #318 · faltan 2 min para integrar",
  );
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toContain(
    "bookmark-save · Directo en PC hasta",
  );

  // Advance 35 more seconds past billing.until: billing clears automatically in-dialog
  h.advanceNow(35_000);
  const secondEntries = [...h.timers.entries()];
  for (const [id, entry] of secondEntries) {
    h.timers.delete(id);
    entry.fn();
  }

  expect(h.fieldValue(detailContent, "Ruta por facturación")).toBe("Sin ventana activa");

  // Closing the dialog clears the pending PC status timer
  const pendingBeforeClose = h.timers.size;
  expect(pendingBeforeClose).toBeGreaterThan(0);
  detailDialog?.close();
  expect(h.timers.size).toBe(0);
});

test("healthDetail updates open dialog when 45-minute solo fallback and 15-minute review turn expire before the next worker cycle", async () => {
  const flushTimers = (timers: Map<number, { due: number; fn: () => void }>) => {
    const entries = [...timers.entries()];
    for (const [id, entry] of entries) {
      timers.delete(id);
      entry.fn();
    }
  };

  // 1. 45-minute solo fallback: active before and at the exact 45-minute boundary,
  //    then transitions to expired in the open dialog once exceeded (before the next worker cycle).
  const { db: soloDb } = new Queue();
  ensureBatchState(soloDb);
  const soloSince = Date.UTC(2026, 11, 29, 15, 0, 0);
  const soloUntil = soloSince + separateMs;
  soloDb.run("INSERT INTO project_batch_state(repo,workspace,data) VALUES(?,?,?)", [
    billingRepo,
    "ws-1",
    JSON.stringify({
      separate: [
        { pr: 142, sha: "a".repeat(40) },
        { pr: 145, sha: "b".repeat(40) },
      ],
      since: soloSince,
    }),
  ]);
  const soloGroup = bookmarkGroupStatus(soloDb, "ws-1", billingRepo);
  const soloStart = soloUntil - 30_000;
  expect(hasReviewTurn(soloDb, billingRepo, "ws-1", soloStart)).toBeTrue();

  const soloDialog = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: soloGroup,
    },
    soloStart,
  );
  soloDialog.api.healthDetail();
  const soloContent = soloDialog.elements.get("detail-content");
  expect(soloDialog.fieldValue(soloContent, "Respaldo individual")).toBe(
    "#142 · quedan 1 min de ventana · en cola: #145",
  );
  expect(soloDialog.timers.size).toBeGreaterThan(0);

  // At the 45-minute boundary (before the next worker cycle), allocation treats the turn
  // as expired and the open dialog updates to "ventana vencida".
  soloDialog.advanceNow(30_000);
  expect(hasReviewTurn(soloDb, billingRepo, "ws-1", soloUntil)).toBeFalse();
  flushTimers(soloDialog.timers);
  expect(soloDialog.fieldValue(soloContent, "Respaldo individual")).toBe(
    "#142 · ventana vencida · en cola: #145",
  );
  expect(soloDialog.timers.size).toBe(0);

  // 2. 15-minute pending-review turn: active before reviewUntil, then transitions to expired
  //    in the open dialog at reviewUntil (before the next worker cycle).
  const { db: reviewDb } = new Queue();
  ensureBatchState(reviewDb);
  const reviewSince = Date.UTC(2026, 11, 29, 16, 0, 0);
  const reviewUntil = reviewSince + 15 * 60_000;
  reviewDb.run("INSERT INTO project_batch_state(repo,workspace,data) VALUES(?,?,?)", [
    billingRepo,
    "ws-1",
    JSON.stringify({
      separate: [
        { pr: 142, sha: "a".repeat(40), reviewUntil },
        { pr: 145, sha: "b".repeat(40) },
      ],
      since: reviewSince,
    }),
  ]);
  const reviewGroup = bookmarkGroupStatus(reviewDb, "ws-1", billingRepo);
  const reviewStart = reviewUntil - 30_000;
  expect(hasReviewTurn(reviewDb, billingRepo, "ws-1", reviewStart)).toBeTrue();

  const reviewDialog = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: reviewGroup,
    },
    reviewStart,
  );
  reviewDialog.api.healthDetail();
  const reviewContent = reviewDialog.elements.get("detail-content");
  expect(reviewDialog.fieldValue(reviewContent, "Respaldo individual")).toBe(
    "#142 · revisión pendiente · quedan 1 min · en cola: #145",
  );
  expect(reviewDialog.timers.size).toBeGreaterThan(0);

  // At reviewUntil (before the next worker cycle), allocation already treats the review turn
  // as expired and the open dialog reports the expired individual turn.
  reviewDialog.advanceNow(30_000);
  expect(hasReviewTurn(reviewDb, billingRepo, "ws-1", reviewUntil)).toBeFalse();
  flushTimers(reviewDialog.timers);
  expect(reviewDialog.fieldValue(reviewContent, "Respaldo individual")).toBe(
    "#142 · revisión pendiente · turno individual vencido · en cola: #145",
  );
  expect(reviewDialog.timers.size).toBe(0);
});

test("healthDetail renders worker rollout controls together with Respaldo en PC y lotes", async () => {
  const now = Date.UTC(2026, 11, 30, 15, 0, 0);
  const h = await createHealthDetailHarness(
    {
      billing: {
        repo: "bookmark-save",
        runId: 9102,
        until: now + 25 * 60_000,
      },
      queue: {
        count: 1,
        oldestSince: now - 6 * 60_000,
        items: [
          {
            repo: "bookmark-save",
            pr: 340,
            since: now - 6 * 60_000,
            updated: now - 10_000,
            direct: true,
          },
        ],
      },
      bookmarkGroup: {
        active: {
          members: [340, 341],
          pr: 350,
          created: now - 4 * 60_000,
        },
      },
    },
    now,
    {
      repo: "stitch-orchestrator",
      sha: "abcdef1234567890abcdef1234567890abcdef12",
      live: "1234567890abcdef1234567890abcdef12345678",
      count: 2,
      phase: "pending",
      since: now - 10 * 60_000,
      drain: now + 20 * 60_000,
      postpone: 0,
      projects: ["bookmark-save"],
    },
  );

  h.api.healthDetail();
  const detailContent = h.elements.get("detail-content");
  const fullText = h.textOf(detailContent);

  // Worker rollout controls section
  expect(fullText).toContain("Actualización pendiente");
  expect(fullText).toContain("2 merges · abcdef1");
  expect(fullText).toContain("Esperando a bookmark-save");
  expect(fullText).toContain("Actualizar al finalizar");
  expect(fullText).toContain("Posponer 1 h");
  expect(fullText).toContain("Ver cambios");

  // PC backup and batching section rendered in the same healthDetail modal
  expect(fullText).toContain("Respaldo en PC y lotes");
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toContain(
    "bookmark-save · Directo en PC hasta",
  );
  expect(h.fieldValue(detailContent, "Cola en PC")).toBe(
    "Esperando runner de PC hace 6 min · sin telemetría directa de la PC",
  );
  expect(h.fieldValue(detailContent, "Lote de bookmark-save")).toBe(
    "Integrando #340, #341 en PR #350",
  );
  expect(h.fieldValue(detailContent, "Respaldo individual")).toBe("Sin PRs separados");

  h.elements.get("detail")?.close();
  expect(h.timers.size).toBe(0);
});

test("#help documents Respaldo en PC y lotes in default view and STITCH_PC_BILLING / Cola en PC in collapsed details", () => {
  const queue = new Queue(":memory:");
  const dashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["bookmark-save"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  const html = dashboardPage(dashboard.snapshot("csrf-token"), "test-nonce");
  const helpMatch = html.match(/<dialog id="help"[\s\S]*?<\/dialog>/);
  expect(helpMatch).toBeTruthy();
  const helpHtml = helpMatch![0];
  const detailsBlocks = helpHtml.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  const defaultVisibleHtml = helpHtml.replace(
    /<details\b[^>]*>[\s\S]*?<\/details>/g,
    (block) => block.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? "",
  );
  const collapsedDetailsBodies = detailsBlocks
    .map((block) => block.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/, ""))
    .join("\n");

  expect(defaultVisibleHtml).toContain("Respaldo en PC y lotes");
  expect(collapsedDetailsBodies).toContain("STITCH_PC_BILLING");
  expect(collapsedDetailsBodies).toContain("Cola en PC");
});

test("403 permission refusal on STITCH_PC_BILLING is distinguished from 404 non-existent window across cache, snapshot, and healthDetail", async () => {
  const now = Date.UTC(2026, 11, 30, 16, 0, 0);
  const untilSec = Math.floor(now / 1000) + 1800;
  let rateLimited = 0;
  let response: () => Promise<unknown> = async () => ({ value: `pc:55:${untilSec}` });
  const cache = new BillingRouteCache(
    () => async (path) => {
      expect(path).toBe("actions/variables/STITCH_PC_BILLING");
      return response();
    },
    () => rateLimited,
  );

  // 1. Seed an active route, then simulate a 403 rate-limit (retryAt > 0):
  //    must NOT be misclassified as unauthorized and must preserve unexpired route.
  await cache.refresh({ repos: ["bookmark-save"], policy: "auto", stopped: false, now });
  expect(cache.snapshot("auto", now)?.runId).toBe(55);
  expect(cache.isUnauthorized("auto")).toBeFalse();

  response = async () => {
    rateLimited = now + 60_000;
    throw new GitHubError(403, "GET", "actions/variables/STITCH_PC_BILLING");
  };
  await cache.refresh({ repos: ["bookmark-save"], policy: "auto", stopped: false, now });
  expect(cache.snapshot("auto", now)?.runId).toBe(55);
  expect(cache.isUnauthorized("auto")).toBeFalse();

  // 2. Simulate a 403 permission refusal (retryAt === 0):
  //    clears cached route and marks unauthorized instead of silently reporting no active window.
  rateLimited = 0;
  response = async () => {
    throw new GitHubError(
      403,
      "GET",
      "actions/variables/STITCH_PC_BILLING",
      "actions_variables=read",
    );
  };
  await cache.refresh({ repos: ["bookmark-save"], policy: "auto", stopped: false, now });
  expect(cache.snapshot("auto", now)).toBeNull();
  expect(cache.isUnauthorized("auto")).toBeTrue();
  expect(cache.isUnauthorized("github")).toBeFalse();

  // 3. Dashboard snapshot and healthDetail UI distinguish 403 unauthorized from 404 inactive.
  const queue = new Queue(":memory:");
  const dashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["bookmark-save"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  dashboard.billingRoute = cache;

  const snap403 = dashboard.snapshot("csrf");
  expect(snap403.pcStatus.billing).toBeNull();
  expect(snap403.pcStatus.billingUnauthorized).toBeTrue();

  const dialog403 = await createHealthDetailHarness(snap403.pcStatus, now);
  dialog403.api.healthDetail();
  const billingText403 = dialog403.fieldValue(
    dialog403.elements.get("detail-content"),
    "Ruta por facturación",
  );
  expect(billingText403).not.toBe("Sin ventana activa");
  expect(billingText403).toContain("sin permiso");

  // Unrelated repository scope must not expose bookmark-save's unauthorized state.
  const otherDashboard = new Dashboard(
    new Worker(queue),
    new Releases(queue.db),
    ["other-repo"],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  otherDashboard.billingRoute = cache;
  expect(otherDashboard.snapshot("csrf").pcStatus.billingUnauthorized).toBeUndefined();

  // 4. Switching to 404 (variable absent) clears unauthorized and restores "Sin ventana activa".
  response = async () => {
    throw new GitHubError(404, "GET", "actions/variables/STITCH_PC_BILLING");
  };
  await dashboard.refreshBillingRoute(now);
  const snap404 = dashboard.snapshot("csrf");
  expect(snap404.pcStatus.billing).toBeNull();
  expect(snap404.pcStatus.billingUnauthorized).toBeUndefined();

  const dialog404 = await createHealthDetailHarness(snap404.pcStatus, now);
  dialog404.api.healthDetail();
  expect(
    dialog404.fieldValue(dialog404.elements.get("detail-content"), "Ruta por facturación"),
  ).toBe("Sin ventana activa");
});

test("healthDetail does not spin in a continuous refresh loop when STITCH_PC_BILLING expires more than 24.8 days away", async () => {
  const now = Date.UTC(2026, 11, 30, 16, 0, 0);
  const thirtyDaysSec = 30 * 24 * 60 * 60;
  const untilSec = Math.floor(now / 1000) + thirtyDaysSec;
  const billing = parseBillingVariable(`pc:9002:${untilSec}`, now);
  expect(billing).toEqual({
    repo: "bookmark-save",
    runId: 9002,
    until: untilSec * 1000,
  });

  // Timestamps beyond the valid JS Date range must be rejected by parseBillingVariable
  expect(parseBillingVariable("pc:9002:9007199254740991", now)).toBeNull();
  expect(parseBillingVariable("pc:9002:8640000000001", now)).toBeNull();

  const h = await createHealthDetailHarness(
    {
      billing,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: null,
    },
    now,
  );

  h.api.healthDetail();
  const detailContent = h.elements.get("detail-content");
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toContain(
    "bookmark-save · Directo en PC hasta",
  );
  expect(h.timers.size).toBeGreaterThan(0);

  // Over the first 10 seconds, a 32-bit setTimeout overflow would fire continuously (~1ms loop).
  // With bounded timer delays, zero refreshes occur while the far-future window is still active.
  const ticksInTenSeconds = h.runTimersUntil(now + 10_000, 50);
  expect(ticksInTenSeconds).toBe(0);
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toContain(
    "bookmark-save · Directo en PC hasta",
  );

  // Jump past the first 2^31 - 1 ms hop: billing is still active and reschedules cleanly without spinning.
  const firstHopAt = now + 2_147_483_647;
  h.advanceNow(firstHopAt - (now + 10_000));
  const ticksAtFirstHop = h.runTimersUntil(firstHopAt + 10_000, 50);
  expect(ticksAtFirstHop).toBeLessThanOrEqual(2);
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toContain(
    "bookmark-save · Directo en PC hasta",
  );

  // Jump past the 30-day expiry: the remaining bounded timer fires and clears the active window.
  const afterExpiry = untilSec * 1000 + 1_000;
  h.advanceNow(afterExpiry - (firstHopAt + 10_000));
  const ticksAfterExpiry = h.runTimersUntil(afterExpiry + 10_000, 50);
  expect(ticksAfterExpiry).toBeLessThanOrEqual(2);
  expect(h.fieldValue(detailContent, "Ruta por facturación")).toBe("Sin ventana activa");
  expect(h.timers.size).toBe(0);
});

test("healthDetail does not report separate PRs without a start timestamp as expired", async () => {
  const now = Date.UTC(2026, 11, 30, 17, 0, 0);

  // 1. Multiple separate PRs persisted without `since` or `reviewUntil` and with no active batch:
  //    bookmarkGroupStatus omits `until`, and healthDetail must show an active state without a
  //    countdown or "ventana vencida", preserving queued PRs and scheduling no timer.
  const { db } = new Queue();
  ensureBatchState(db);
  db.run("INSERT INTO project_batch_state(repo,workspace,data) VALUES(?,?,?)", [
    billingRepo,
    "ws-1",
    JSON.stringify({
      separate: [
        { pr: 142, sha: "a".repeat(40) },
        { pr: 145, sha: "b".repeat(40) },
      ],
    }),
  ]);
  const group = bookmarkGroupStatus(db, "ws-1", billingRepo);
  expect(group).toEqual({
    separate: { members: [142, 145] },
  });

  const multiple = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: group,
    },
    now,
  );
  multiple.api.healthDetail();
  const multipleText = multiple.fieldValue(
    multiple.elements.get("detail-content"),
    "Respaldo individual",
  );
  expect(multipleText).toBe("#142 · en curso · en cola: #145");
  expect(multipleText).not.toContain("ventana vencida");
  expect(multipleText).not.toContain("quedan");
  expect(multiple.timers.size).toBe(0);

  // 2. Single separate PR without `since`/`until` and without an active batch:
  //    shows active state without countdown, expiration, or queued suffix.
  const single = await createHealthDetailHarness(
    {
      billing: null,
      queue: { count: 0, oldestSince: null, items: [] },
      bookmarkGroup: {
        separate: { members: [142] },
      },
    },
    now,
  );
  single.api.healthDetail();
  const singleText = single.fieldValue(
    single.elements.get("detail-content"),
    "Respaldo individual",
  );
  expect(singleText).toBe("#142 · en curso");
  expect(singleText).not.toContain("ventana vencida");
  expect(singleText).not.toContain("quedan");
  expect(singleText).not.toContain("en cola");
  expect(single.timers.size).toBe(0);
});
