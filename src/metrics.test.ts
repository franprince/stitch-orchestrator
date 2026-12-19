import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Metrics } from "./metrics";
import type { Repo } from "./queue";

const repo: Repo = "nihongo-renshuu";
const baseTime = Date.parse("2026-12-17T12:00:00.000Z");

function makePR(
  num: number,
  overrides: Partial<{
    title: string;
    state: string;
    updatedAt: string | undefined;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
    isDraft: boolean;
    isCrossRepository: boolean;
    additions: number;
    deletions: number;
    mergeable: string;
    files: { totalCount: number; nodes: { path: string; changeType: string }[] };
    commits: { totalCount: number };
    reviews: { totalCount: number };
    labels: { nodes: { name: string }[] };
  }> = {},
) {
  return {
    number: num,
    title: `PR #${num}`,
    state: "OPEN",
    updatedAt: new Date(baseTime).toISOString(),
    headRefName: `stitch/pr-${num}`,
    headRefOid: `sha-${num}`,
    baseRefName: "develop",
    reviewDecision: null,
    isDraft: false,
    isCrossRepository: false,
    additions: 10,
    deletions: 2,
    mergeable: "MERGEABLE",
    files: {
      totalCount: 1,
      nodes: [{ path: "src/app.ts", changeType: "MODIFIED" }],
    },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0 },
    labels: { nodes: [] },
    ...overrides,
  };
}

function pageResponse(nodes: any[], hasNextPage = false, endCursor: string | null = null) {
  return Response.json({
    data: {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage, endCursor },
          nodes,
        },
      },
    },
  });
}

function trackDbWrites(db: Database) {
  let metricsWrites = 0;
  let fetchedWrites = 0;
  const origRun = db.run.bind(db);
  db.run = ((sql: string, ...args: any[]) => {
    if (sql.includes("INTO metrics")) metricsWrites++;
    if (sql.includes("INTO fetched")) fetchedWrites++;
    return (origRun as any)(sql, ...args);
  }) as typeof db.run;
  return {
    get metricsWrites() {
      return metricsWrites;
    },
    get fetchedWrites() {
      return fetchedWrites;
    },
    reset() {
      metricsWrites = 0;
      fetchedWrites = 0;
    },
  };
}

test("initial backfill without prior stamp requests first: 50 and writes eligible stitch PRs", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const calls: { first: number; after: string | null }[] = [];

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ first: body.variables.first, after: body.variables.after });
    if (!body.variables.after) {
      return pageResponse(
        [
          makePR(10, { updatedAt: new Date(baseTime).toISOString() }),
          makePR(9, { headRefName: "feat/not-stitch" }),
          makePR(8, { isCrossRepository: true }),
        ],
        true,
        "cursor-1",
      );
    }
    return pageResponse(
      [makePR(7, { updatedAt: new Date(baseTime - 3_600_000).toISOString() })],
      false,
      null,
    );
  }) as unknown as typeof fetch);

  expect(calls).toEqual([
    { first: 50, after: null },
    { first: 50, after: "cursor-1" },
  ]);
  expect(metrics.rows().map((r) => r.num)).toEqual([10, 7]);
  expect(metrics.stamps().find((s) => s.repo === repo)?.stamp).toBeDefined();
});

test("incremental sync sends first: 10, stops at first node older than prev - 300000, and ignores older stitch PRs on same page", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const prevStamp = new Date(baseTime).toISOString();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, prevStamp]);

  const tracker = trackDbWrites(db);
  const calls: { first: number; after: string | null }[] = [];

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ first: body.variables.first, after: body.variables.after });
    return pageResponse(
      [
        // Fresh stitch/ PR (within 5-minute overlap window)
        makePR(101, { updatedAt: new Date(baseTime - 60_000).toISOString() }),
        // Fresh PR exactly at cutoff (prev - 300000) should still pass
        makePR(100, { updatedAt: new Date(baseTime - 300_000).toISOString() }),
        // First stale node (1 ms before cutoff) — non-stitch PR stops the page
        makePR(99, {
          headRefName: "main-update",
          updatedAt: new Date(baseTime - 300_001).toISOString(),
        }),
        // Older stitch/ PR on the same page must be ignored
        makePR(98, { updatedAt: new Date(baseTime - 600_000).toISOString() }),
      ],
      true,
      "cursor-ignored",
    );
  }) as unknown as typeof fetch);

  expect(calls).toEqual([{ first: 10, after: null }]);
  expect(metrics.rows().map((r) => r.num)).toEqual([101, 100]);
  expect(tracker.metricsWrites).toBe(2);
  expect(tracker.fetchedWrites).toBe(1);
  expect(metrics.stamps().find((s) => s.repo === repo)?.stamp).not.toBe(prevStamp);
});

test("incremental sync paginates to page 2 when all 10 nodes on page 1 are newer than prev - 300000", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  const calls: { first: number; after: string | null }[] = [];
  const page1Nodes = Array.from({ length: 10 }, (_, i) =>
    makePR(200 - i, {
      updatedAt: new Date(baseTime - i * 10_000).toISOString(),
    }),
  );
  const page2Nodes = [
    makePR(190, { updatedAt: new Date(baseTime - 200_000).toISOString() }),
    makePR(189, { updatedAt: new Date(baseTime - 400_000).toISOString() }),
    makePR(188, { updatedAt: new Date(baseTime - 500_000).toISOString() }),
  ];

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ first: body.variables.first, after: body.variables.after });
    if (!body.variables.after) {
      return pageResponse(page1Nodes, true, "cursor-page-2");
    }
    return pageResponse(page2Nodes, true, "cursor-page-3");
  }) as unknown as typeof fetch);

  expect(calls).toEqual([
    { first: 10, after: null },
    { first: 10, after: "cursor-page-2" },
  ]);
  expect(metrics.rows().map((r) => r.num)).toEqual([
    200, 199, 198, 197, 196, 195, 194, 193, 192, 191, 190,
  ]);
});

test("PR within 5-minute overlap window with unchanged updatedAt and headRefOid triggers zero metrics writes", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const overlapPR = makePR(50, {
    updatedAt: new Date(baseTime - 120_000).toISOString(),
    headRefOid: "abc123",
  });

  // Initial sync stores PR #50
  await metrics.sync(repo, (async () =>
    pageResponse([overlapPR], false, null)) as unknown as typeof fetch);
  expect(metrics.rows()).toHaveLength(1);

  // Set fetched stamp to baseTime so PR #50 is inside the 5-minute overlap window
  const prevStamp = new Date(baseTime).toISOString();
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, prevStamp]);

  const tracker = trackDbWrites(db);
  await metrics.sync(repo, (async () =>
    pageResponse([overlapPR], false, null)) as unknown as typeof fetch);

  expect(tracker.metricsWrites).toBe(0);
  expect(tracker.fetchedWrites).toBe(1);
  expect(metrics.stamps().find((s) => s.repo === repo)?.stamp).not.toBe(prevStamp);
  expect(metrics.rows()[0]).toMatchObject({
    num: 50,
    sha: "abc123",
    modified: false,
  });
});

test("force-push (headRefOid change) and new commit update row and set modified: true with preliminary parity", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const initialUpdated = new Date(baseTime - 120_000).toISOString();
  const initialPR = makePR(77, {
    updatedAt: initialUpdated,
    headRefOid: "sha-initial",
    mergeable: "MERGEABLE",
    files: {
      totalCount: 1,
      nodes: [{ path: "src/index.ts", changeType: "MODIFIED" }],
    },
  });

  await metrics.sync(repo, (async () =>
    pageResponse([initialPR], false, null)) as unknown as typeof fetch);
  const firstRow = metrics.rows()[0];
  expect(firstRow.modified).toBeFalse();
  expect(firstRow.preliminary).toBeDefined();

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  // Force-push: headRefOid changes even if updatedAt is identical
  const tracker = trackDbWrites(db);
  const forcePushedPR = makePR(77, {
    updatedAt: initialUpdated,
    headRefOid: "sha-force-pushed",
    mergeable: "CONFLICTING",
    files: {
      totalCount: 1,
      nodes: [{ path: "src/index.ts", changeType: "MODIFIED" }],
    },
  });
  await metrics.sync(repo, (async () =>
    pageResponse([forcePushedPR], false, null)) as unknown as typeof fetch);

  expect(tracker.metricsWrites).toBe(1);
  const afterForcePush = metrics.rows()[0];
  expect(afterForcePush.sha).toBe("sha-force-pushed");
  expect(afterForcePush.modified).toBeTrue();
  expect(afterForcePush.preliminary?.reasons).toContain("conflict");

  // Subsequent metadata-only update (updatedAt changes, sha unchanged) keeps sticky modified: true
  tracker.reset();
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [
    repo,
    new Date(baseTime + 60_000).toISOString(),
  ]);
  const reviewedPR = makePR(77, {
    updatedAt: new Date(baseTime + 30_000).toISOString(),
    headRefOid: "sha-force-pushed",
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
  });
  await metrics.sync(repo, (async () =>
    pageResponse([reviewedPR], false, null)) as unknown as typeof fetch);

  expect(tracker.metricsWrites).toBe(1);
  const afterReview = metrics.rows()[0];
  expect(afterReview.modified).toBeTrue();
  expect(afterReview.reviewed).toBeTrue();
  expect(afterReview.reviewDecision).toBe("APPROVED");
});

test("steady-state poll with all stale nodes updates fetched with zero metrics writes", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const prevStamp = new Date(baseTime).toISOString();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, prevStamp]);

  const tracker = trackDbWrites(db);
  const calls: number[] = [];
  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body.variables.first);
    return pageResponse(
      [
        makePR(1, { updatedAt: new Date(baseTime - 600_000).toISOString() }),
        makePR(2, { updatedAt: new Date(baseTime - 900_000).toISOString() }),
      ],
      true,
      "cursor-never-used",
    );
  }) as unknown as typeof fetch);

  expect(calls).toEqual([10]);
  expect(tracker.metricsWrites).toBe(0);
  expect(tracker.fetchedWrites).toBe(1);
  expect(metrics.rows()).toHaveLength(0);
  expect(metrics.stamps().find((s) => s.repo === repo)?.stamp).not.toBe(prevStamp);
});

test("nodes omitting updatedAt do not falsely trigger cutoff", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  await metrics.sync(repo, (async () =>
    pageResponse(
      [makePR(12, { updatedAt: undefined, headRefOid: "sha-12" })],
      false,
      null,
    )) as unknown as typeof fetch);

  expect(metrics.rows()).toHaveLength(1);
  expect(metrics.rows()[0]).toMatchObject({ num: 12, sha: "sha-12" });
});

test("incremental sync refreshes older open PRs when conflict status changes without touching updatedAt", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();
  const openPR1 = makePR(41, {
    updatedAt: olderUpdated,
    headRefOid: "sha-41",
    mergeable: "MERGEABLE",
  });
  const openPR2 = makePR(42, {
    updatedAt: olderUpdated,
    headRefOid: "sha-42",
    mergeable: "MERGEABLE",
  });

  // Initial backfill stores both open PRs with conflict: false
  await metrics.sync(repo, (async () =>
    pageResponse([openPR1, openPR2], false, null)) as unknown as typeof fetch);
  expect(metrics.rows().map((r) => ({ num: r.num, conflict: r.conflict }))).toEqual([
    { num: 41, conflict: false },
    { num: 42, conflict: false },
  ]);

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  const tracker = trackDbWrites(db);
  const calls: { openOnly: boolean; first: number; after: string | null }[] = [];

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    const openOnly = body.query.includes("states:[OPEN]");
    calls.push({
      openOnly,
      first: body.variables.first,
      after: body.variables.after,
    });
    if (!openOnly) {
      // Page 1 hits a stale node before reaching the older open PRs
      return pageResponse(
        [
          makePR(90, {
            state: "MERGED",
            updatedAt: new Date(baseTime - 600_000).toISOString(),
          }),
        ],
        true,
        "cursor-1",
      );
    }
    // openOnly pass returns both open PRs: #41 now conflicts (same updatedAt/sha), #42 unchanged
    return pageResponse(
      [
        makePR(41, {
          updatedAt: olderUpdated,
          headRefOid: "sha-41",
          mergeable: "CONFLICTING",
        }),
        openPR2,
      ],
      false,
      null,
    );
  }) as unknown as typeof fetch);

  expect(calls).toEqual([
    { openOnly: false, first: 10, after: null },
    { openOnly: true, first: 50, after: null },
  ]);
  // Only #41 changed conflict status; #42 was skipped
  expect(tracker.metricsWrites).toBe(1);
  expect(tracker.fetchedWrites).toBe(1);
  const rowsByNum = new Map(metrics.rows().map((r) => [r.num, r]));
  expect(rowsByNum.get(41)?.conflict).toBeTrue();
  expect(rowsByNum.get(41)?.preliminary?.reasons).toContain("conflict");
  expect(rowsByNum.get(42)?.conflict).toBeFalse();
});

test("closedKeys checks only requested (repo, num) pairs with zero JSON.parse calls", () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const insert = (r: string, num: number, state: string) =>
    db.run("INSERT INTO metrics VALUES(?,?,?)", [
      r,
      num,
      JSON.stringify({ repo: r, num, state, updated: new Date(baseTime).toISOString() }),
    ]);
  insert(repo, 1, "MERGED");
  insert(repo, 2, "CLOSED");
  insert(repo, 3, "OPEN");
  insert("spoty-stats", 1, "OPEN");
  insert("spoty-stats", 2, "MERGED");

  expect(metrics.closedKeys([]).size).toBe(0);

  let parses = 0;
  const origParse = JSON.parse;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parses++;
    return origParse(...args);
  }) as typeof JSON.parse;
  try {
    const done = metrics.closedKeys([
      { repo, num: 1 },
      { repo, num: 1 }, // duplicate target
      { repo, num: 2 },
      { repo, num: 3 },
      { repo, num: 999 }, // missing PR
      { repo: "spoty-stats", num: 1 },
      { repo: "spoty-stats", num: 2 },
    ]);
    expect([...done].sort()).toEqual([`${repo}/1`, `${repo}/2`, "spoty-stats/2"]);
    expect(parses).toBe(0);
  } finally {
    JSON.parse = origParse;
  }
});
