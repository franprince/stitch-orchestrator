import { expect, test } from "bun:test";
import { queryBatches, queryPRs } from "./dashboard-query";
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
