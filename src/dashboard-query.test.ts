import { expect, test } from "bun:test";
import { computeCharts, queryBatches, queryPRs } from "./dashboard-query";
import { sampleSnapshot } from "./fixtures/dashboard-snapshot";

const repo = "nihongo-renshuu";

test("the map partitions latest attempts before paging and scopes actions to the visible outcome", () => {
  const attempts = [
    ["done", "blocked"],
    ["waiting", "ok"],
    ["waiting", "blocked"],
    ["hold"],
    ["retryQueued"],
    ["recovering", "blocked"],
    ["checking"],
    ["observing"],
    ["requeued"],
    ["waiting", "manual"],
    ["superseded"],
    ["discarded"],
  ];
  const batches = attempts.map(([state, verdict], i) => ({
    id: "attempt-" + i,
    repo,
    state,
    verdict,
    started: 30 - i,
    items: [{ pr: i + 1, sha: "abc", files: 1 }],
  }));
  const rows = batches.map((b, i) => ({
    repo,
    num: i + 1,
    state: "OPEN",
    batchId: b.id,
    sha: "abc",
    integrated: false,
    resolution: { status: "blocked", stopped: false, batch: b.id },
  }));
  const snapshot = sampleSnapshot({
    batches: [...batches, { ...batches[0], id: "old-failure", state: "hold" }],
    rows,
  });
  const read = (params: string) =>
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams("latest=1&" + params),
      [],
      {
        projectMap: [snapshot._allBatches[6]],
        work: [{ repo: "spoty-stats", stage: "Tarea de Stitch" }],
      },
    );
  const main = read("map=overview");
  expect(main.running?.map((b) => b.id)).toEqual(["attempt-6"]);
  expect(main.work?.map((w) => w.repo)).toEqual(["spoty-stats"]);
  expect(main.items.map((b) => b.id)).toEqual(["attempt-0"]);
  expect(main.unblockTargets.map((r) => r.num)).toEqual([7]);
  expect(main).toMatchObject({ waitingCount: 3, failedCount: 5, total: 1 });
  expect(read("map=overview&repo=spoty-stats")).toMatchObject({
    running: [],
    waitingCount: 0,
    failedCount: 0,
    total: 0,
  });
  expect(read("stage=pending").items.map((b) => b.id)).toEqual([
    "attempt-1",
    "attempt-5",
    "attempt-8",
  ]);
  const failed = read("map=failed&pageSize=2&page=1");
  expect(failed).toMatchObject({ total: 5, pages: 3, unblockCount: 5, unblockTargets: [] });
  expect(failed.items.map((b) => b.id)).toEqual(["attempt-4", "attempt-7"]);
  expect(read("map=failed&pageSize=2&targets=1").unblockTargets.map((r) => r.num)).toEqual([
    3, 4, 5, 8, 10,
  ]);
  expect(read("map=failed&q=3").items.map((b) => b.id)).toEqual(["attempt-2"]);
});

test("large unblock selections are counted on list reads and loaded only on request", () => {
  const example = sampleSnapshot()._allRows[0];
  const rows = Array.from({ length: 80 }, (_, i) => ({
    ...example,
    num: i + 1,
    state: "OPEN",
    integrated: false,
    conflict: false,
    resolution: { status: "blocked", stopped: false },
  }));
  const params = new URLSearchParams({ pageSize: "1" });
  expect(queryPRs(rows, [], params)).toMatchObject({ unblockCount: 80, unblockTargets: [] });
  params.set("targets", "1");
  expect(queryPRs(rows, [], params).unblockTargets).toHaveLength(80);
});

test("PR cards cover every Stitch source and share the full update range within each scope", () => {
  const now = Date.parse("2026-12-18T01:30:00Z"); // Dec 17 in Buenos Aires
  const source = sampleSnapshot()._allRows[0];
  const old = {
    ...source,
    num: 1,
    updated: "2026-06-01T03:00:00Z",
    reviewed: true,
    modified: true,
    state: "MERGED",
    integrated: true,
  };
  const recent = { ...source, updated: "2026-12-18T01:00:00Z", rejected: true };
  const other = { ...recent, repo: "spoty-stats", updated: "2026-12-17T02:59:59Z" };
  const charts = computeCharts(
    [repo, other.repo, "empty"],
    [
      recent,
      other,
      old,
      { ...recent, num: 2, updated: "", rejected: false },
      { ...old, num: 3, updated: "not-a-date" },
      { ...old, num: 4, integration: true, updated: "2020-01-01T12:00:00Z" },
    ],
    now,
  );
  const all = charts[""];
  expect(all.period).toEqual({ since: "2026-06-01", daysPerPoint: 8 });
  expect(all.open.total).toBe(3);
  expect(all.reviewed.total).toBe(2);
  expect(all.modified.total).toBe(2);
  expect(all.rejected.total).toBe(2);
  expect(all.reviewed.history).toHaveLength(25);
  expect(all.reviewed.history[0]).toBe(1);
  expect(all.modified.history).toEqual(all.reviewed.history);
  expect(all.reviewed.history.reduce((a, b) => a + b)).toBe(1);
  expect(all.rejected.history.at(-1)).toBe(2);
  expect(charts[repo].rejected.history.at(-1)).toBe(1);
  expect(charts[other.repo].period).toEqual({ since: "2026-12-16", daysPerPoint: 1 });
  expect(charts[other.repo].open.history).toEqual([1, 0]);
  expect(charts.empty.period.since).toBeNull();
  expect(charts.empty.open.history).toEqual([]);
  // A dashboard loaded before the worker upgrade still reads the original 14 daily points.
  expect(all.open.counts).toEqual([...Array(12).fill(0), 1, 1]);
  expect(all.reviewed.counts).toEqual(Array(14).fill(0));
});

test("the previous 14-day series still uses Buenos Aires calendar boundaries", () => {
  const now = Date.parse("2026-12-18T01:30:00Z");
  const source = sampleSnapshot()._allRows[0];
  const rows = [
    "2026-12-18T01:15:00Z",
    "2026-12-04T03:00:00Z",
    "2026-12-04T02:59:59Z",
    "2026-12-03T12:00:00Z",
    "2026-06-01T12:00:00Z",
    "not-a-date",
    "",
  ].map((updated, num) => ({ ...source, num, updated }));
  const { open } = computeCharts([repo], rows, now)[""];
  expect(open.total).toBe(7);
  expect(open.counts).toEqual([1, ...Array(12).fill(0), 1]);
  expect(open.history.reduce((a, b) => a + b)).toBe(5);
});

test("boolean flags accept 1 and true across queryBatches and queryPRs", () => {
  const example = sampleSnapshot()._allRows[0];
  const discardedBatch = {
    id: "batch-discarded",
    repo,
    state: "discarded",
    started: 10,
    items: [{ pr: 12, sha: "ddd", files: 1 }],
    recovery: [{ pr: 12, status: "discarded" }],
  };
  const newerBatch = {
    id: "batch-new",
    repo,
    state: "done",
    started: 20,
    items: [{ pr: 10, sha: "aaa", files: 1 }],
  };
  const olderBatch = {
    id: "batch-old",
    repo,
    state: "hold",
    started: 5,
    items: [{ pr: 10, sha: "aaa", files: 1 }],
  };
  const rows = [
    { ...example, num: 10, state: "OPEN", batchId: "batch-new", integrated: false },
    { ...example, num: 11, state: "OPEN", batchId: undefined, integrated: false },
    { ...example, num: 12, state: "CLOSED", batchId: "batch-discarded", integrated: false },
    { ...example, num: 13, state: "MERGED", batchId: undefined, integrated: true },
  ];
  const snapshot = sampleSnapshot({
    batches: [newerBatch, discardedBatch, olderBatch],
    rows,
  });

  // latest=1 and latest=true both deduplicate history to the latest attempt
  expect(
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams("latest=1"),
    ).items.map((b) => b.id),
  ).toEqual(["batch-new"]);
  expect(
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams("latest=true"),
    ).items.map((b) => b.id),
  ).toEqual(["batch-new"]);
  expect(
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams("latest=yes"),
    ).items.map((b) => b.id),
  ).toEqual(["batch-new", "batch-discarded", "batch-old"]);

  // loose=1 and loose=true both keep only open unassigned PRs
  expect(
    queryPRs(snapshot._allRows, snapshot._allBatches, new URLSearchParams("loose=1")).items.map(
      (r) => r.num,
    ),
  ).toEqual([11]);
  expect(
    queryPRs(snapshot._allRows, snapshot._allBatches, new URLSearchParams("loose=true")).items.map(
      (r) => r.num,
    ),
  ).toEqual([11]);

  // hideDiscarded=1 and hideDiscarded=true exclude discarded closed PRs from unmerged lists
  expect(
    queryPRs(
      snapshot._allRows,
      snapshot._allBatches,
      new URLSearchParams("integrated=0&hideDiscarded=1"),
    ).items.map((r) => r.num),
  ).toEqual([10, 11]);
  expect(
    queryPRs(
      snapshot._allRows,
      snapshot._allBatches,
      new URLSearchParams("integrated=false&hideDiscarded=true"),
    ).items.map((r) => r.num),
  ).toEqual([10, 11]);
  expect(
    queryPRs(
      snapshot._allRows,
      snapshot._allBatches,
      new URLSearchParams("integrated=0&hideDiscarded=0"),
    ).items.map((r) => r.num),
  ).toEqual([10, 11, 12]);

  // integrated=1 and integrated=true return only integrated PRs
  expect(
    queryPRs(
      snapshot._allRows,
      snapshot._allBatches,
      new URLSearchParams("integrated=1"),
    ).items.map((r) => r.num),
  ).toEqual([13]);
  expect(
    queryPRs(
      snapshot._allRows,
      snapshot._allBatches,
      new URLSearchParams("integrated=true"),
    ).items.map((r) => r.num),
  ).toEqual([13]);
});

test("numeric search with #123 prefix and out-of-range page clamping work in both queries", () => {
  const example = sampleSnapshot()._allRows[0];
  const batches = [123, 124, 125].map((num, i) => ({
    id: "batch-" + num,
    repo,
    state: "done",
    started: 30 - i,
    pr: num + 1000,
    items: [{ pr: num, sha: "sha-" + num, files: 1 }],
  }));
  const rows = [123, 124, 125].map((num) => ({
    ...example,
    num,
    sha: "sha-" + num,
    batchId: "batch-" + num,
    batch: num + 1000,
    integrated: false,
  }));
  const snapshot = sampleSnapshot({ batches, rows });

  // #123 numeric search matches item PR in queryBatches and PR num in queryPRs
  expect(
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams({ q: " #123 " }),
    ).items.map((b) => b.id),
  ).toEqual(["batch-123"]);
  expect(
    queryPRs(snapshot._allRows, snapshot._allBatches, new URLSearchParams({ q: "#123" })).items.map(
      (r) => r.num,
    ),
  ).toEqual([123]);

  // Out-of-range page clamps to the last available page in both queryBatches and queryPRs
  const clampedBatches = queryBatches(
    snapshot._allBatches,
    snapshot._allRows,
    new URLSearchParams({ pageSize: "2", page: "99" }),
  );
  expect(clampedBatches).toMatchObject({ total: 3, page: 1, pages: 2, pageSize: 2 });
  expect(clampedBatches.items.map((b) => b.id)).toEqual(["batch-125"]);

  const clampedPRs = queryPRs(
    snapshot._allRows,
    snapshot._allBatches,
    new URLSearchParams({ pageSize: "2", page: "99" }),
  );
  expect(clampedPRs).toMatchObject({ total: 3, page: 1, pages: 2, pageSize: 2 });
  expect(clampedPRs.items.map((r) => r.num)).toEqual([125]);
});

test("bulkSelection rejects targets=true and only loads full targets for targets=1", () => {
  const example = sampleSnapshot()._allRows[0];
  const batches = [1, 2, 3].map((num, i) => ({
    id: "hold-" + num,
    repo,
    state: "hold",
    started: 30 - i,
    items: [{ pr: num, sha: "abc", files: 1 }],
  }));
  const rows = [1, 2, 3].map((num) => ({
    ...example,
    num,
    state: "OPEN",
    batchId: "hold-" + num,
    sha: "abc",
    integrated: false,
    conflict: false,
    resolution: { status: "blocked", stopped: false, batch: "hold-" + num },
  }));
  const snapshot = sampleSnapshot({ batches, rows });

  expect(
    queryPRs(
      snapshot._allRows,
      snapshot._allBatches,
      new URLSearchParams("pageSize=1&targets=true"),
    ),
  ).toMatchObject({ unblockCount: 3, unblockTargets: [] });
  expect(
    queryPRs(snapshot._allRows, snapshot._allBatches, new URLSearchParams("pageSize=1&targets=1"))
      .unblockTargets,
  ).toHaveLength(3);

  expect(
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams("map=failed&pageSize=1&targets=true"),
    ),
  ).toMatchObject({ unblockCount: 3, unblockTargets: [] });
  expect(
    queryBatches(
      snapshot._allBatches,
      snapshot._allRows,
      new URLSearchParams("map=failed&pageSize=1&targets=1"),
    ).unblockTargets,
  ).toHaveLength(3);
});

test("projectMap includes active work length in total", () => {
  const snapshot = sampleSnapshot();
  const activeBatch = snapshot._allBatches[0];
  const work = [
    { repo: "spoty-stats", stage: "Tarea de Stitch" },
    { repo, stage: "Tarea de Stitch", pr: 77 },
  ];
  const res = queryBatches(
    snapshot._allBatches,
    snapshot._allRows,
    new URLSearchParams("map=current"),
    [],
    { projectMap: [activeBatch], work },
  );
  expect(res.items.map((b) => b.id)).toEqual([activeBatch.id]);
  expect(res.work).toHaveLength(2);
  expect(res).toMatchObject({ total: 3, page: 0, pages: 1, pageSize: 4 });
});
