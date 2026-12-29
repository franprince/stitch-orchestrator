import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { billingVariableAPI, GitHubError } from "./github";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import {
  BillingRouteCache,
  bookmarkGroupStatus,
  parseBillingVariable,
  pcQueueStatus,
} from "./pc-status";
import { Queue } from "./queue";
import { Releases } from "./releases";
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
  const api = billingVariableAPI();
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
