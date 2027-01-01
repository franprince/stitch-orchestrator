import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Activity } from "./activity";
import { checkRun, commitsWithRollup, rollup } from "./fixtures/ci-rollup";
import { registeredProject } from "./fixtures/project";
import { Metrics, summarize } from "./metrics";
import type { Repo } from "./queue";

const repo: Repo = "nihongo-renshuu";
const baseTime = Date.parse("2026-12-17T12:00:00.000Z");

function makePR(
  num: number,
  overrides: Partial<{
    title: string;
    state: string;
    createdAt: string;
    updatedAt: string | undefined;
    mergedAt: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    baseRefOid: string;
    reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
    isDraft: boolean;
    isCrossRepository: boolean;
    additions: number;
    deletions: number;
    mergeable: string;
    files: {
      totalCount: number;
      pageInfo?: { hasNextPage: boolean; endCursor: string | null };
      nodes: { path: string; changeType: string }[];
    };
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
    expect(body.query).toContain("createdAt");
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

test("the first incremental sync after upgrade discovers older open links outside the writer scope", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  const extra = makePR(71, { headRefName: "feature/linked", updatedAt: "2024-01-01T00:00:00Z" });
  const calls: boolean[] = [];
  await metrics.sync(repo, (async (_url, init) => {
    const open = JSON.parse(String(init?.body)).query.includes("states:[OPEN]");
    calls.push(open);
    return pageResponse([extra], false, null);
  }) as typeof fetch);
  expect(calls).toEqual([false, true]);
  expect(metrics.otherOpenPRs(repo)).toEqual(new Set([71]));
  expect(metrics.rows()).toEqual([]);
});

test("incremental sync sends first: 10, stops at first node older than prev - 300000, and ignores older stitch PRs on same page", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const prevStamp = new Date(baseTime).toISOString();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, prevStamp]);
  db.run("INSERT INTO loop_other_pulls VALUES(?, '[]')", [repo]);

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

  db.run("INSERT INTO loop_other_pulls VALUES(?, '[]')", [repo]);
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
    createdAt: "2025-11-01T09:00:00Z",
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
  expect(afterForcePush.createdAt).toBe("2025-11-01T09:00:00Z");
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
  db.run("INSERT INTO loop_other_pulls VALUES(?, '[]')", [repo]);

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
    baseRefOid: "base-develop",
    mergeable: "MERGEABLE",
  });
  const openPR2 = makePR(42, {
    updatedAt: olderUpdated,
    headRefOid: "sha-42",
    baseRefOid: "base-develop",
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
  const calls: { openOnly: boolean; first: number; after: string | null; query: string }[] = [];

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    const openOnly = body.query.includes("states:[OPEN]");
    calls.push({
      openOnly,
      first: body.variables.first,
      after: body.variables.after,
      query: body.query,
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
          baseRefOid: "base-develop",
          mergeable: "CONFLICTING",
        }),
        openPR2,
      ],
      false,
      null,
    );
  }) as unknown as typeof fetch);

  expect(calls.map(({ openOnly, first, after }) => ({ openOnly, first, after }))).toEqual([
    { openOnly: false, first: 10, after: null },
    { openOnly: true, first: 100, after: null },
  ]);
  expect(calls[1].query).toContain("query OpenPRConflicts");
  expect(calls[1].query).not.toContain("files(");
  expect(calls[1].query).not.toContain("reviews(");
  expect(calls[1].query).not.toContain("comments(");
  expect(calls[1].query).not.toContain("labels(");
  // Only #41 changed conflict status; #42 was skipped
  expect(tracker.metricsWrites).toBe(1);
  expect(tracker.fetchedWrites).toBe(1);
  const rowsByNum = new Map(metrics.rows().map((r) => [r.num, r]));
  expect(rowsByNum.get(41)?.conflict).toBeTrue();
  expect(rowsByNum.get(41)?.preliminary?.reasons).toContain("conflict");
  expect(rowsByNum.get(42)?.conflict).toBeFalse();
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("Metrics.poll runs repo syncs with bounded concurrency of 4 and reschedules after all workers settle", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const repos: Repo[] = ["repo-1", "repo-2", "repo-3", "repo-4", "repo-5", "repo-6"];
  const gates = new Map(repos.map((r) => [r, deferred()]));
  const started: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const origSetTimeout = globalThis.setTimeout;
  const scheduledDelays: number[] = [];
  globalThis.setTimeout = ((_fn: (...args: any[]) => void, delay?: number) => {
    scheduledDelays.push(Number(delay));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  try {
    const request = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      const r: string = body.variables.repo;
      started.push(r);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gates.get(r)!.promise;
      inFlight--;
      return pageResponse([makePR(1, { headRefOid: `sha-${r}` })], false, null);
    }) as unknown as typeof fetch;

    const pollPromise = metrics.poll(repos, () => false, request);
    const manual = metrics.refresh(repos, () => false, request);
    await Bun.sleep(15);

    expect(started).toHaveLength(4);
    expect(inFlight).toBe(4);
    expect(maxInFlight).toBe(4);
    expect(scheduledDelays).toEqual([]);

    gates.get("repo-1")!.resolve();
    gates.get("repo-2")!.resolve();
    await Bun.sleep(15);

    expect(started).toHaveLength(6);
    expect(inFlight).toBe(4);
    expect(maxInFlight).toBe(4);
    expect(scheduledDelays).toEqual([]);

    for (const r of ["repo-3", "repo-4", "repo-5", "repo-6"]) gates.get(r)!.resolve();
    await Promise.all([pollPromise, manual]);

    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(4);
    expect(scheduledDelays).toEqual([300000]);
    expect(metrics.syncStatuses().map((s) => [s.repo, s.state])).toEqual(
      expect.arrayContaining(repos.map((r) => [r, "ok"])),
    );
    expect(metrics.rows()).toHaveLength(6);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test("Metrics explains a missing repository, keeps the last snapshot and recovers on the next sync", async () => {
  const metrics = new Metrics(new Database(":memory:"));
  const name = "bookmark-save";
  const ok = (async () => pageResponse([makePR(1)])) as unknown as typeof fetch;
  const missing = (path: string[]) =>
    (async () =>
      Response.json({
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", path, message: "private GitHub details" }],
      })) as unknown as typeof fetch;

  await metrics.sync(name, ok);
  const previous = metrics.stamps();
  await expect(metrics.sync(name, missing(["repository"]))).rejects.toThrow();
  expect(metrics.syncStatuses()[0]).toMatchObject({
    state: "error",
    error:
      "Repositorio no encontrado. Verificá el nombre y el acceso de GITHUB_TOKEN al repositorio.",
  });
  expect(metrics.stamps()).toEqual(previous);
  expect(metrics.rows()).toHaveLength(1);

  await expect(metrics.sync(name, missing(["repository", "pullRequest"]))).rejects.toThrow();
  expect(metrics.syncStatuses()[0]?.error).toBe("Error de GraphQL");
  await metrics.sync(name, ok);
  expect(metrics.syncStatuses()[0]).toMatchObject({ state: "ok", error: null });
});

test("Metrics.poll isolates per-repo errors and timeouts without aborting other repos or rescheduling", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const repos: Repo[] = ["ok-1", "http-fail", "timeout-fail", "ok-2", "ok-3"];

  const origSetTimeout = globalThis.setTimeout;
  const origConsoleError = console.error;
  const scheduledDelays: number[] = [];
  const loggedErrors: unknown[][] = [];
  globalThis.setTimeout = ((_fn: (...args: any[]) => void, delay?: number) => {
    scheduledDelays.push(Number(delay));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    const request = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      const r: string = body.variables.repo;
      if (r === "http-fail") return new Response("bad gateway", { status: 502 });
      if (r === "timeout-fail") {
        const err = new Error("timed out");
        err.name = "TimeoutError";
        throw err;
      }
      return pageResponse([makePR(10, { headRefOid: `sha-${r}` })], false, null);
    }) as unknown as typeof fetch;

    await metrics.poll(repos, () => false, request);

    const statusByRepo = new Map(metrics.syncStatuses().map((s) => [s.repo, s]));
    expect(statusByRepo.get("ok-1")?.state).toBe("ok");
    expect(statusByRepo.get("ok-2")?.state).toBe("ok");
    expect(statusByRepo.get("ok-3")?.state).toBe("ok");
    expect(statusByRepo.get("http-fail")).toMatchObject({ state: "error", error: "HTTP 502" });
    expect(statusByRepo.get("timeout-fail")).toMatchObject({
      state: "error",
      error: "Tiempo de espera agotado",
    });
    expect(
      metrics
        .rows()
        .map((r) => r.repo)
        .sort(),
    ).toEqual(["ok-1", "ok-2", "ok-3"]);
    expect(loggedErrors).toHaveLength(2);
    expect(scheduledDelays).toEqual([300000]);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    console.error = origConsoleError;
  }
});

test("Metrics.sync paginates moreFiles with bounded concurrency of 4, preserves cursor order, and enforces revision checks", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);

  const paginatedNums = [1, 2, 3, 4, 5, 6];
  const prs = [
    ...paginatedNums.map((num) =>
      makePR(num, {
        headRefOid: `head-${num}`,
        baseRefOid: `base-${num}`,
        files: {
          totalCount: 5,
          pageInfo: { hasNextPage: true, endCursor: `c1-${num}` },
          nodes: [{ path: `src/pr${num}-a.ts`, changeType: "MODIFIED" }],
        },
      }),
    ),
    // Exceeds maxSourceFiles (299) and must never trigger moreFiles
    makePR(7, {
      headRefOid: "head-7",
      baseRefOid: "base-7",
      files: {
        totalCount: 300,
        pageInfo: { hasNextPage: true, endCursor: "c1-7" },
        nodes: [{ path: "src/pr7-a.ts", changeType: "MODIFIED" }],
      },
    }),
  ];

  const page2Gates = new Map(paginatedNums.map((num) => [num, deferred()]));
  const cursorsByPR = new Map<number, string[]>();
  let inFlight = 0;
  let maxInFlight = 0;

  const request = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (!body.query.includes("query Files")) return pageResponse(prs, false, null);

    const num: number = body.variables.num;
    const cursor: string = body.variables.cursor;
    const seen = cursorsByPR.get(num) ?? [];
    seen.push(cursor);
    cursorsByPR.set(num, seen);

    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (cursor.startsWith("c1-")) await page2Gates.get(num)!.promise;
    inFlight--;

    if (cursor === `c1-${num}`) {
      // Simulate a force-push revision change on PR #6 so pagination must stop
      const headRefOid = num === 6 ? "head-6-changed" : `head-${num}`;
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid,
              baseRefOid: `base-${num}`,
              files: {
                totalCount: 5,
                pageInfo: { hasNextPage: true, endCursor: `c2-${num}` },
                nodes: [
                  { path: `src/pr${num}-b.ts`, changeType: "MODIFIED" },
                  { path: `src/pr${num}-c.ts`, changeType: "MODIFIED" },
                ],
              },
            },
          },
        },
      });
    }

    return Response.json({
      data: {
        repository: {
          pullRequest: {
            headRefOid: `head-${num}`,
            baseRefOid: `base-${num}`,
            files: {
              totalCount: 5,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { path: `src/pr${num}-d.ts`, changeType: "MODIFIED" },
                { path: `src/pr${num}-e.ts`, changeType: "MODIFIED" },
              ],
            },
          },
        },
      },
    });
  }) as unknown as typeof fetch;

  const syncPromise = metrics.sync(repo, request);
  await Bun.sleep(15);

  expect(inFlight).toBe(4);
  expect(maxInFlight).toBe(4);

  for (const num of paginatedNums) page2Gates.get(num)!.resolve();
  await syncPromise;

  expect(inFlight).toBe(0);
  expect(maxInFlight).toBe(4);
  for (const num of [1, 2, 3, 4, 5]) {
    expect(cursorsByPR.get(num)).toEqual([`c1-${num}`, `c2-${num}`]);
  }
  expect(cursorsByPR.get(6)).toEqual(["c1-6"]);
  expect(cursorsByPR.has(7)).toBeFalse();

  const rowsByNum = new Map(metrics.rows().map((r) => [r.num, r]));
  for (const num of [1, 2, 3, 4, 5]) {
    expect(rowsByNum.get(num)?.preliminary).toBeDefined();
  }
  expect(rowsByNum.get(6)?.preliminary).toBeUndefined();
});

test("Metrics.sync stops issuing moreFiles requests and skips SQLite writes when stopped(repo) becomes true", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const nums = [1, 2, 3, 4, 5, 6];
  const prs = nums.map((num) =>
    makePR(num, {
      headRefOid: `head-${num}`,
      baseRefOid: `base-${num}`,
      files: {
        totalCount: 5,
        pageInfo: { hasNextPage: true, endCursor: `c1-${num}` },
        nodes: [{ path: `src/pr${num}-a.ts`, changeType: "MODIFIED" }],
      },
    }),
  );

  let paused = false;
  let moreFilesCalls = 0;
  const gates = new Map(nums.map((num) => [num, deferred()]));

  const request = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (!body.query.includes("query Files")) return pageResponse(prs, false, null);

    moreFilesCalls++;
    const num: number = body.variables.num;
    await gates.get(num)!.promise;
    return Response.json({
      data: {
        repository: {
          pullRequest: {
            headRefOid: `head-${num}`,
            baseRefOid: `base-${num}`,
            files: {
              totalCount: 5,
              pageInfo: { hasNextPage: true, endCursor: `c2-${num}` },
              nodes: [{ path: `src/pr${num}-b.ts`, changeType: "MODIFIED" }],
            },
          },
        },
      },
    });
  }) as unknown as typeof fetch;

  const syncPromise = metrics.sync(repo, request, () => paused);
  await Bun.sleep(15);
  expect(moreFilesCalls).toBe(4);

  paused = true;
  for (const num of nums) gates.get(num)!.resolve();
  await syncPromise;

  expect(moreFilesCalls).toBe(4);
  expect(metrics.rows()).toHaveLength(0);
  expect(metrics.stamps()).toHaveLength(0);
  expect(metrics.syncStatuses()).toHaveLength(0);
});

test("open-PR lookup uses idx_metrics_repo_open partial index and stays in sync with markClosed", () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const rows = [
    { repo, num: 1, sha: "sha-1", state: "OPEN", updated: "2026-12-17T12:00:00.000Z" },
    { repo, num: 2, sha: "sha-2", state: "MERGED", updated: "2026-12-17T11:00:00.000Z" },
    { repo, num: 3, sha: "sha-3", state: "CLOSED", updated: "2026-12-17T10:00:00.000Z" },
    { repo, num: 4, sha: "sha-4", state: "OPEN", updated: "2026-12-17T09:00:00.000Z" },
  ];
  for (const r of rows) {
    db.run("INSERT INTO metrics VALUES(?,?,?)", [r.repo, r.num, JSON.stringify(r)]);
  }

  const plan = db
    .query<{ detail: string }, [Repo]>(
      "EXPLAIN QUERY PLAN SELECT num FROM metrics WHERE repo=? AND json_extract(data,'$.state')='OPEN'",
    )
    .all(repo)
    .map((r) => r.detail);
  expect(plan.join(" ")).toContain("SEARCH metrics USING INDEX idx_metrics_repo_open (repo=?)");

  const openNums = () =>
    db
      .query<{ num: number }, [Repo]>(
        "SELECT num FROM metrics WHERE repo=? AND json_extract(data,'$.state')='OPEN' ORDER BY num",
      )
      .all(repo)
      .map((r) => r.num);

  expect(openNums()).toEqual([1, 4]);
  metrics.markClosed(metrics.pullRows(repo, 1)[0], "CLOSED");
  expect(openNums()).toEqual([4]);
  metrics.markMerged(metrics.pullRows(repo, 4)[0]);
  expect(openNums()).toEqual([]);
});

test("loopPRStates checks only requested (repo, num) pairs with zero JSON.parse calls", () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const insert = (r: string, num: number, state: string, draft = false) =>
    db.run("INSERT INTO metrics VALUES(?,?,?)", [
      r,
      num,
      JSON.stringify({ repo: r, num, state, draft, updated: new Date(baseTime).toISOString() }),
    ]);
  insert(repo, 1, "MERGED");
  insert(repo, 2, "CLOSED");
  insert(repo, 3, "OPEN");
  insert(repo, 4, "OPEN", true);
  insert("spoty-stats", 1, "OPEN");
  insert("spoty-stats", 2, "MERGED");

  expect(metrics.loopPRStates([]).size).toBe(0);

  let parses = 0;
  const origParse = JSON.parse;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parses++;
    return origParse(...args);
  }) as typeof JSON.parse;
  try {
    const states = metrics.loopPRStates([
      { repo, num: 1 },
      { repo, num: 1 }, // duplicate target
      { repo, num: 2 },
      { repo, num: 3 },
      { repo, num: 4 },
      { repo, num: 999 }, // missing PR
      { repo: "spoty-stats", num: 1 },
      { repo: "spoty-stats", num: 2 },
    ]);
    expect(Object.fromEntries(states)).toEqual({
      [repo + "/1"]: "closed",
      [repo + "/2"]: "closed",
      [repo + "/3"]: "review",
      "spoty-stats/1": "review",
      "spoty-stats/2": "closed",
    });
    expect(parses).toBe(0);
  } finally {
    JSON.parse = origParse;
  }
});

test("loopPRRows extracts PR classification metadata for requested targets with zero JSON.parse calls", () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    10,
    JSON.stringify({
      repo,
      num: 10,
      sha: "a".repeat(40),
      base: "develop",
      state: "OPEN",
      draft: false,
      conflict: true,
      rejected: true,
      reviewed: true,
      codexReview: "RUNNING",
      reviewDecision: "CHANGES_REQUESTED",
      updated: new Date(baseTime).toISOString(),
    }),
  ]);
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    11,
    JSON.stringify({
      repo,
      num: 11,
      sha: "b".repeat(40),
      base: "main",
      state: "OPEN",
      draft: false,
      conflict: false,
      rejected: false,
      reviewed: false,
      updated: new Date(baseTime).toISOString(),
    }),
  ]);

  let parses = 0;
  const origParse = JSON.parse;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parses++;
    return origParse(...args);
  }) as typeof JSON.parse;
  try {
    const rows = metrics.loopPRRows([
      { repo, num: 10 },
      { repo, num: 10 },
      { repo, num: 11 },
      { repo, num: 999 },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      repo,
      num: 10,
      sha: "a".repeat(40),
      base: "develop",
      state: "OPEN",
      draft: false,
      conflict: true,
      rejected: true,
      reviewed: true,
      codexReview: "RUNNING",
      reviewDecision: "CHANGES_REQUESTED",
    });
    expect(rows[1]).toMatchObject({
      repo,
      num: 11,
      sha: "b".repeat(40),
      base: "main",
      state: "OPEN",
      draft: false,
      conflict: false,
      rejected: false,
      reviewed: false,
    });
    expect(parses).toBe(0);
  } finally {
    JSON.parse = origParse;
  }
});

test("loopPRStates and loopPRRows batch queries in chunks of 500 per repo with zero JSON.parse calls", () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];

  const countMetricsQueries = () => {
    let count = 0;
    const wrapped = new WeakSet<object>();
    const origQuery = db.query.bind(db);
    db.query = ((sql: string) => {
      const stmt = origQuery(sql);
      if (sql.includes("FROM metrics") && !wrapped.has(stmt)) {
        wrapped.add(stmt);
        const origGet = stmt.get.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        stmt.get = ((...args: unknown[]) => {
          count++;
          return origGet(...(args as []));
        }) as typeof stmt.get;
        stmt.all = ((...args: unknown[]) => {
          count++;
          return origAll(...(args as []));
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.query;
    return {
      get count() {
        return count;
      },
      reset() {
        count = 0;
      },
      restore() {
        db.query = origQuery;
      },
    };
  };

  db.transaction(() => {
    for (const r of repos) {
      for (let num = 1; num <= 250; num++) {
        const state = num % 5 === 0 ? "OPEN" : num % 2 === 0 ? "MERGED" : "CLOSED";
        const draft = num % 10 === 0;
        db.run("INSERT INTO metrics VALUES(?,?,?)", [
          r,
          num,
          JSON.stringify({
            repo: r,
            num,
            sha: String(num).padStart(40, "0"),
            base: "develop",
            state,
            draft,
            conflict: false,
            rejected: false,
            reviewed: false,
            updated: new Date(baseTime).toISOString(),
          }),
        ]);
      }
    }
    // Additional PRs in the first repo to test >500 chunking (1,000 total in one repo).
    for (let num = 251; num <= 1000; num++) {
      const state = num % 4 === 0 ? "OPEN" : "MERGED";
      db.run("INSERT INTO metrics VALUES(?,?,?)", [
        repos[0],
        num,
        JSON.stringify({
          repo: repos[0],
          num,
          sha: String(num).padStart(40, "a"),
          base: "develop",
          state,
          draft: false,
          conflict: false,
          rejected: false,
          reviewed: false,
          updated: new Date(baseTime).toISOString(),
        }),
      ]);
    }
    // Row with null state must be omitted by both methods.
    db.run("INSERT INTO metrics VALUES(?,?,?)", [
      repos[0],
      1001,
      JSON.stringify({ repo: repos[0], num: 1001, state: null, draft: false }),
    ]);
  })();

  const spy = countMetricsQueries();
  let parses = 0;
  const origParse = JSON.parse;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parses++;
    return origParse(...args);
  }) as typeof JSON.parse;

  try {
    // Empty targets: 0 SQLite queries.
    spy.reset();
    expect(metrics.loopPRStates([]).size).toBe(0);
    expect(spy.count).toBe(0);

    spy.reset();
    expect(metrics.loopPRRows([])).toEqual([]);
    expect(spy.count).toBe(0);

    // 1,000 PRs across 4 repos (250/repo) + duplicates + missing + null-state: 4 queries total.
    const multiRepoTargets: { repo: string; num: number }[] = [];
    for (const r of repos) {
      for (let num = 1; num <= 250; num++) multiRepoTargets.push({ repo: r, num });
      multiRepoTargets.push({ repo: r, num: 1 }); // duplicate
      multiRepoTargets.push({ repo: r, num: 9999 }); // missing
    }
    multiRepoTargets.push({ repo: repos[0], num: 1001 }); // null state

    spy.reset();
    const multiStates = metrics.loopPRStates(multiRepoTargets);
    expect(spy.count).toBe(4);
    // Per repo: 250 PRs, 25 are OPEN+draft (multiples of 10), so 225 included * 4 = 900.
    expect(multiStates.size).toBe(900);
    expect(multiStates.has(repos[0] + "/1001")).toBe(false);
    expect(multiStates.has(repos[0] + "/9999")).toBe(false);

    spy.reset();
    const multiRows = metrics.loopPRRows(multiRepoTargets);
    expect(spy.count).toBe(4);
    expect(multiRows).toHaveLength(1000);

    // 1,000 PRs in a single repo + duplicates -> ceil(1000 / 500) = 2 queries.
    const singleRepoTargets: { repo: string; num: number }[] = [];
    for (let num = 1; num <= 1000; num++) singleRepoTargets.push({ repo: repos[0], num });
    for (let num = 1; num <= 50; num++) singleRepoTargets.push({ repo: repos[0], num }); // duplicates

    spy.reset();
    const singleStates = metrics.loopPRStates(singleRepoTargets);
    expect(spy.count).toBe(2);
    // 1..250: 225 non-draft; 251..1000: 750 non-draft -> 975 total.
    expect(singleStates.size).toBe(975);

    spy.reset();
    const singleRows = metrics.loopPRRows(singleRepoTargets);
    expect(spy.count).toBe(2);
    expect(singleRows).toHaveLength(1000);

    // Interleaved repos, unordered PR numbers (spanning >500 chunk boundary in repos[0]),
    // duplicates, missing rows, draft rows, and null-state rows:
    // must preserve exact first-appearance order AND batched query counts.
    const interleavedTargets: { repo: string; num: number }[] = [];
    for (let num = 600; num >= 1; num--) {
      interleavedTargets.push({ repo: repos[0], num });
      if (num <= 250) {
        const otherRepo = repos[(num % 3) + 1];
        interleavedTargets.push({ repo: otherRepo, num });
      }
    }
    // Duplicates of earlier items, missing items, and null-state item interleaved at the end.
    interleavedTargets.push(
      { repo: repos[1], num: 1 },
      { repo: repos[0], num: 600 },
      { repo: repos[2], num: 9999 },
      { repo: repos[0], num: 1001 },
    );

    const expectedRowKeys: string[] = [];
    const expectedStateKeys: string[] = [];
    const seen = new Set<string>();
    for (const { repo, num } of interleavedTargets) {
      const key = `${repo}/${num}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (num === 9999 || (repo === repos[0] && num === 1001)) continue;
      expectedRowKeys.push(key);
      const isDraftOpen = num <= 250 && num % 10 === 0;
      if (!isDraftOpen) expectedStateKeys.push(key);
    }

    // repos[0] has 601 unique targets (ceil(601 / 500) = 2 queries),
    // repos[1..3] each have <= 85 unique targets (1 query each) -> 5 queries total.
    spy.reset();
    const interleavedStates = metrics.loopPRStates(interleavedTargets);
    expect(spy.count).toBe(5);
    expect([...interleavedStates.keys()]).toEqual(expectedStateKeys);

    spy.reset();
    const interleavedRows = metrics.loopPRRows(interleavedTargets);
    expect(spy.count).toBe(5);
    expect(interleavedRows.map((row) => `${row.repo}/${row.num}`)).toEqual(expectedRowKeys);

    expect(parses).toBe(0);
  } finally {
    JSON.parse = origParse;
    spy.restore();
  }
});

test("steady-state poll with 40 idle open PRs issues 2 GraphQL requests, 0 moreFiles, and 0 SQLite writes", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();
  const makeFiles = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      path: `src/${prefix}-${i}.ts`,
      changeType: "MODIFIED",
    }));

  const fullPRs = Array.from({ length: 40 }, (_, i) => {
    const num = i + 1;
    const large = num <= 4;
    const totalCount = large ? 150 : 2;
    return makePR(num, {
      updatedAt: olderUpdated,
      headRefOid: `head-${num}`,
      baseRefName: num % 5 === 0 ? "main" : "develop",
      baseRefOid: num % 5 === 0 ? "base-main" : "base-develop",
      files: large
        ? {
            totalCount,
            pageInfo: { hasNextPage: true, endCursor: `c1-${num}` },
            nodes: makeFiles(`pr${num}-p1`, 100),
          }
        : {
            totalCount,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: makeFiles(`pr${num}`, 2),
          },
    });
  });

  // Initial backfill populates all 40 open PRs including moreFiles for PRs 1..4.
  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query Files")) {
      const num: number = body.variables.num;
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: `head-${num}`,
              baseRefOid: num % 5 === 0 ? "base-main" : "base-develop",
              files: {
                totalCount: 150,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: makeFiles(`pr${num}-p2`, 50),
              },
            },
          },
        },
      });
    }
    return pageResponse(fullPRs, false, null);
  }) as unknown as typeof fetch);

  expect(metrics.rows()).toHaveLength(40);
  expect(metrics.pullRows(repo, 1)[0].baseSha).toBe("base-develop");
  expect(metrics.pullRows(repo, 1)[0].preliminary?.files).toBe(150);

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  const tracker = trackDbWrites(db);
  const queries: string[] = [];
  let moreFilesCalls = 0;

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    if (body.query.includes("query Files")) moreFilesCalls++;
    if (body.query.includes("query OpenPRConflicts")) {
      expect(body.variables.first).toBe(100);
      return pageResponse(
        fullPRs.map((p) => ({
          number: p.number,
          state: p.state,
          updatedAt: p.updatedAt,
          headRefName: p.headRefName,
          headRefOid: p.headRefOid,
          baseRefName: p.baseRefName,
          baseRefOid: p.baseRefOid,
          isCrossRepository: p.isCrossRepository,
          mergeable: p.mergeable,
        })),
        false,
        null,
      );
    }
    return pageResponse(
      [
        makePR(999, {
          state: "MERGED",
          updatedAt: new Date(baseTime - 600_000).toISOString(),
        }),
      ],
      true,
      "cursor-stale",
    );
  }) as unknown as typeof fetch);

  expect(queries).toHaveLength(2);
  expect(queries[0]).toContain("query PRs");
  expect(queries[1]).toContain("query OpenPRConflicts");
  expect(queries[1]).not.toContain("files(");
  expect(queries[1]).not.toContain("reviews(");
  expect(queries[1]).not.toContain("comments(");
  expect(queries[1]).not.toContain("labels(");
  expect(moreFilesCalls).toBe(0);
  expect(tracker.metricsWrites).toBe(0);
  expect(tracker.fetchedWrites).toBe(1);
});

test("lightweight conflict patches produce byte-identical Row JSON to summarize across standard, complex, and backend PRs on any base branch", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();

  const standardPR = makePR(11, {
    updatedAt: olderUpdated,
    headRefOid: "head-11",
    baseRefName: "release/v2",
    baseRefOid: "base-rel",
    mergeable: "MERGEABLE",
    additions: 10,
    deletions: 2,
    files: { totalCount: 1, nodes: [{ path: "src/app.ts", changeType: "MODIFIED" }] },
  });
  const largeComplexPR = makePR(12, {
    updatedAt: olderUpdated,
    headRefOid: "head-12",
    baseRefName: "develop",
    baseRefOid: "base-dev",
    mergeable: "MERGEABLE",
    additions: 500,
    deletions: 10,
    files: { totalCount: 1, nodes: [{ path: "src/view.ts", changeType: "MODIFIED" }] },
  });
  const backendLargePR = makePR(13, {
    updatedAt: olderUpdated,
    headRefOid: "head-13",
    baseRefName: "main",
    baseRefOid: "base-main",
    mergeable: "MERGEABLE",
    additions: 500,
    deletions: 10,
    files: { totalCount: 1, nodes: [{ path: "src/server/api.ts", changeType: "MODIFIED" }] },
  });

  await metrics.sync(repo, (async () =>
    pageResponse(
      [standardPR, largeComplexPR, backendLargePR],
      false,
      null,
    )) as unknown as typeof fetch);

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  // Flip all three to CONFLICTING via lightweight scan only.
  const runLightweight = async (mergeable: string) => {
    const ops: string[] = [];
    await metrics.sync(repo, (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      ops.push(body.query.split("{")[0].trim());
      if (body.query.includes("query OpenPRConflicts")) {
        return pageResponse(
          [standardPR, largeComplexPR, backendLargePR].map((p) => ({
            number: p.number,
            state: p.state,
            updatedAt: p.updatedAt,
            headRefName: p.headRefName,
            headRefOid: p.headRefOid,
            baseRefName: p.baseRefName,
            baseRefOid: p.baseRefOid,
            isCrossRepository: false,
            mergeable,
          })),
          false,
          null,
        );
      }
      return pageResponse(
        [makePR(900, { state: "CLOSED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
        true,
        "c-stale",
      );
    }) as unknown as typeof fetch);
    return ops;
  };

  const opsConflicting = await runLightweight("CONFLICTING");
  expect(opsConflicting).toHaveLength(2);
  expect(opsConflicting[1]).toContain("OpenPRConflicts");

  for (const pr of [standardPR, largeComplexPR, backendLargePR]) {
    const stored = db
      .query<{ data: string }, [Repo, number]>("SELECT data FROM metrics WHERE repo=? AND num=?")
      .get(repo, pr.number)?.data;
    const expected = JSON.stringify(summarize({ ...pr, mergeable: "CONFLICTING" }, repo));
    expect(stored).toBe(expected);
  }
  expect(metrics.pullRows(repo, 11)[0].preliminary?.level).toBe("complex");
  expect(metrics.pullRows(repo, 13)[0].preliminary?.reasons).toEqual([
    "backend",
    "conflict",
    "large-diff",
  ]);
  expect(metrics.pullRows(repo, 13)[0].preliminary?.level).toBe("backend");

  // Flip all three back to MERGEABLE via lightweight scan only.
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  const opsResolved = await runLightweight("MERGEABLE");
  expect(opsResolved).toHaveLength(2);

  for (const pr of [standardPR, largeComplexPR, backendLargePR]) {
    const stored = db
      .query<{ data: string }, [Repo, number]>("SELECT data FROM metrics WHERE repo=? AND num=?")
      .get(repo, pr.number)?.data;
    const expected = JSON.stringify(summarize({ ...pr, mergeable: "MERGEABLE" }, repo));
    expect(stored).toBe(expected);
  }
  expect(metrics.pullRows(repo, 11)[0].preliminary?.level).toBe("standard");
  expect(metrics.pullRows(repo, 13)[0].preliminary?.reasons).toEqual(["backend", "large-diff"]);
});

test("lightweight scan fetches full metadata only for drifted PRs and falls back to bulk query(true) when many PRs drift", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();

  const initialPRs = [1, 2, 3, 4, 5, 6].map((num) =>
    makePR(num, {
      updatedAt: olderUpdated,
      headRefOid: `head-${num}`,
      baseRefName: "develop",
      baseRefOid: "base-v1",
      mergeable: "MERGEABLE",
    }),
  );
  await metrics.sync(repo, (async () =>
    pageResponse(initialPRs, false, null)) as unknown as typeof fetch);

  // Case 1: 2 PRs drifted (#2 changed headRefOid, #3 changed updatedAt) -> singlePRQuery only for #2 and #3.
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  const singleFetched: number[] = [];
  let bulkCalls = 0;

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        initialPRs.map((p) => ({
          number: p.number,
          state: p.state,
          updatedAt: p.number === 3 ? new Date(baseTime - 1_800_000).toISOString() : p.updatedAt,
          headRefName: p.headRefName,
          headRefOid: p.number === 2 ? "head-2-new" : p.headRefOid,
          baseRefName: p.baseRefName,
          baseRefOid: p.baseRefOid,
          isCrossRepository: false,
          mergeable: p.number === 1 ? "CONFLICTING" : "MERGEABLE",
        })),
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) {
      const num: number = body.variables.num;
      singleFetched.push(num);
      return Response.json({
        data: {
          repository: {
            pullRequest: makePR(num, {
              updatedAt: num === 3 ? new Date(baseTime - 1_800_000).toISOString() : olderUpdated,
              headRefOid: num === 2 ? "head-2-new" : `head-${num}`,
              baseRefName: "develop",
              baseRefOid: "base-v1",
              reviewDecision: num === 3 ? "APPROVED" : null,
            }),
          },
        },
      });
    }
    if (body.query.includes("states:[OPEN]")) bulkCalls++;
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleFetched.sort((a, b) => a - b)).toEqual([2, 3]);
  expect(bulkCalls).toBe(0);
  expect(metrics.pullRows(repo, 1)[0].conflict).toBeTrue();
  expect(metrics.pullRows(repo, 2)[0].sha).toBe("head-2-new");
  expect(metrics.pullRows(repo, 2)[0].modified).toBeTrue();
  expect(metrics.pullRows(repo, 3)[0].reviewDecision).toBe("APPROVED");

  // Case 2: All 6 PRs drifted (baseRefOid moved from base-v1 to base-v2) -> falls back to bulk query(true).
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  singleFetched.length = 0;
  bulkCalls = 0;

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        initialPRs.map((p) => ({
          number: p.number,
          state: p.state,
          updatedAt: p.updatedAt,
          headRefName: p.headRefName,
          headRefOid: p.number === 2 ? "head-2-new" : p.headRefOid,
          baseRefName: p.baseRefName,
          baseRefOid: "base-v2",
          isCrossRepository: false,
          mergeable: "MERGEABLE",
        })),
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) {
      singleFetched.push(body.variables.num);
      return Response.json({ data: { repository: { pullRequest: null } } });
    }
    if (body.query.includes("states:[OPEN]")) {
      bulkCalls++;
      return pageResponse(
        initialPRs.map((p) =>
          makePR(p.number, {
            updatedAt: p.updatedAt,
            headRefOid: p.number === 2 ? "head-2-new" : p.headRefOid,
            baseRefName: p.baseRefName,
            baseRefOid: "base-v2",
            mergeable: "MERGEABLE",
          }),
        ),
        false,
        null,
      );
    }
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleFetched).toEqual([]);
  expect(bulkCalls).toBe(1);
  expect(metrics.pullRows(repo, 1)[0].baseSha).toBe("base-v2");
  expect(metrics.pullRows(repo, 6)[0].baseSha).toBe("base-v2");
});

test("moreFiles skips pagination and reuses cached scope/eligibility/preliminary when (headRefOid, baseRefOid) match, and re-paginates when revision or baseSha changes", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const page1Files = Array.from({ length: 100 }, (_, i) => ({
    path: `src/file-${i}.ts`,
    changeType: "MODIFIED",
  }));
  const page2Files = Array.from({ length: 25 }, (_, i) => ({
    path: `src/file-${100 + i}.ts`,
    changeType: "MODIFIED",
  }));

  const makeLargePR = (overrides: Parameters<typeof makePR>[1] = {}) =>
    makePR(55, {
      updatedAt: new Date(baseTime - 60_000).toISOString(),
      headRefOid: "head-55-v1",
      baseRefName: "develop",
      baseRefOid: "base-55-v1",
      additions: 200,
      deletions: 50,
      mergeable: "MERGEABLE",
      files: {
        totalCount: 125,
        pageInfo: { hasNextPage: true, endCursor: "c1-55" },
        nodes: [...page1Files],
      },
      ...overrides,
    });

  let moreFilesCalls = 0;
  const runSync = async (pr: ReturnType<typeof makeLargePR>) => {
    await metrics.sync(repo, (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.query.includes("query Files")) {
        moreFilesCalls++;
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                headRefOid: pr.headRefOid,
                baseRefOid: pr.baseRefOid,
                files: {
                  totalCount: 125,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [...page2Files],
                },
              },
            },
          },
        });
      }
      return pageResponse([pr], false, null);
    }) as unknown as typeof fetch);
  };

  // Initial sync fetches page 2 via moreFiles.
  await runSync(makeLargePR());
  expect(moreFilesCalls).toBe(1);
  const initialRow = metrics.pullRows(repo, 55)[0];
  expect(initialRow.baseSha).toBe("base-55-v1");
  expect(initialRow.preliminary?.files).toBe(125);
  expect(initialRow.scope?.status).toBe("ok");
  expect(initialRow.eligibility?.status).toBe("eligible");

  // Re-fetch in incremental window with same (headRefOid, baseRefOid) but new reviewDecision and conflict:
  // must skip moreFiles and produce byte-identical Row JSON to full-files summarize().
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  moreFilesCalls = 0;
  await runSync(
    makeLargePR({
      updatedAt: new Date(baseTime - 30_000).toISOString(),
      reviewDecision: "APPROVED",
      mergeable: "CONFLICTING",
    }),
  );
  expect(moreFilesCalls).toBe(0);
  const afterReuseRaw = db
    .query<{ data: string }, [Repo, number]>("SELECT data FROM metrics WHERE repo=? AND num=?")
    .get(repo, 55)?.data;
  const expectedFull = JSON.stringify(
    summarize(
      makeLargePR({
        updatedAt: new Date(baseTime - 30_000).toISOString(),
        reviewDecision: "APPROVED",
        mergeable: "CONFLICTING",
        files: {
          totalCount: 125,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [...page1Files, ...page2Files],
        },
      }),
      repo,
      initialRow,
    ),
  );
  expect(afterReuseRaw).toBe(expectedFull);

  // Re-fetch with changed baseRefOid must run moreFiles again.
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  moreFilesCalls = 0;
  await runSync(
    makeLargePR({
      updatedAt: new Date(baseTime - 20_000).toISOString(),
      baseRefOid: "base-55-v2",
      mergeable: "MERGEABLE",
    }),
  );
  expect(moreFilesCalls).toBe(1);
  expect(metrics.pullRows(repo, 55)[0].baseSha).toBe("base-55-v2");

  // Legacy row missing baseSha must run moreFiles once to backfill baseSha.
  const legacyRow = { ...metrics.pullRows(repo, 55)[0] };
  delete legacyRow.baseSha;
  db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [repo, 55, JSON.stringify(legacyRow)]);
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  moreFilesCalls = 0;
  await runSync(
    makeLargePR({
      updatedAt: new Date(baseTime - 20_000).toISOString(),
      baseRefOid: "base-55-v2",
      mergeable: "MERGEABLE",
    }),
  );
  expect(moreFilesCalls).toBe(1);
  expect(metrics.pullRows(repo, 55)[0].baseSha).toBe("base-55-v2");
});

test("reconciles pending PR conflict status from UNKNOWN to CONFLICTING without revision change across lightweight and bulk fallback queries", async () => {
  // Path 1: lightweight OpenPRConflicts updates an already-pending PR from UNKNOWN to CONFLICTING.
  {
    const db = new Database(":memory:");
    const metrics = new Metrics(db);
    const olderUpdated = new Date(baseTime - 3_600_000).toISOString();
    const recentUpdated = new Date(baseTime - 60_000).toISOString();

    const olderPR = makePR(41, {
      updatedAt: olderUpdated,
      headRefOid: "sha-41",
      baseRefName: "develop",
      baseRefOid: "base-v1",
      mergeable: "MERGEABLE",
    });
    const recentPRUnknown = makePR(42, {
      updatedAt: recentUpdated,
      headRefOid: "sha-42",
      baseRefName: "develop",
      baseRefOid: "base-v1",
      mergeable: "UNKNOWN",
    });

    await metrics.sync(repo, (async () =>
      pageResponse([olderPR], false, null)) as unknown as typeof fetch);
    db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

    let singleFetches = 0;
    await metrics.sync(repo, (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.query.includes("query PR(")) {
        singleFetches++;
        return Response.json({ data: { repository: { pullRequest: null } } });
      }
      if (body.query.includes("query OpenPRConflicts")) {
        return pageResponse(
          [
            {
              number: recentPRUnknown.number,
              state: "OPEN",
              updatedAt: recentUpdated,
              headRefName: recentPRUnknown.headRefName,
              headRefOid: "sha-42",
              baseRefName: "develop",
              baseRefOid: "base-v1",
              isCrossRepository: false,
              mergeable: "CONFLICTING",
            },
            {
              number: olderPR.number,
              state: "OPEN",
              updatedAt: olderUpdated,
              headRefName: olderPR.headRefName,
              headRefOid: "sha-41",
              baseRefName: "develop",
              baseRefOid: "base-v1",
              isCrossRepository: false,
              mergeable: "MERGEABLE",
            },
          ],
          false,
          null,
        );
      }
      return pageResponse(
        [
          recentPRUnknown,
          makePR(900, {
            state: "MERGED",
            updatedAt: new Date(baseTime - 600_000).toISOString(),
          }),
        ],
        true,
        "c-stale",
      );
    }) as unknown as typeof fetch);

    expect(singleFetches).toBe(0);
    const updatedRow = metrics.pullRows(repo, 42)[0];
    expect(updatedRow.sha).toBe("sha-42");
    expect(updatedRow.conflict).toBeTrue();
    expect(updatedRow.preliminary?.reasons).toContain("conflict");
    expect(updatedRow.preliminary?.level).toBe("complex");
  }

  // Path 2: bulk query(true) fallback updates an already-pending PR from UNKNOWN to CONFLICTING.
  {
    const db = new Database(":memory:");
    const metrics = new Metrics(db);
    const olderUpdated = new Date(baseTime - 3_600_000).toISOString();
    const recentUpdated = new Date(baseTime - 60_000).toISOString();

    const olderPRs = [1, 2, 3, 4, 5].map((num) =>
      makePR(num, {
        updatedAt: olderUpdated,
        headRefOid: `sha-${num}`,
        baseRefName: "develop",
        baseRefOid: "base-v1",
        mergeable: "MERGEABLE",
      }),
    );
    const recentPRUnknown = makePR(60, {
      updatedAt: recentUpdated,
      headRefOid: "sha-60",
      baseRefName: "develop",
      baseRefOid: "base-v2",
      mergeable: "UNKNOWN",
    });

    await metrics.sync(repo, (async () =>
      pageResponse(olderPRs, false, null)) as unknown as typeof fetch);
    db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

    let bulkCalls = 0;
    await metrics.sync(repo, (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      if (body.query.includes("query OpenPRConflicts")) {
        return pageResponse(
          [
            {
              number: recentPRUnknown.number,
              state: "OPEN",
              updatedAt: recentUpdated,
              headRefName: recentPRUnknown.headRefName,
              headRefOid: "sha-60",
              baseRefName: "develop",
              baseRefOid: "base-v2",
              isCrossRepository: false,
              mergeable: "UNKNOWN",
            },
            ...olderPRs.map((p) => ({
              number: p.number,
              state: "OPEN",
              updatedAt: olderUpdated,
              headRefName: p.headRefName,
              headRefOid: p.headRefOid,
              baseRefName: "develop",
              baseRefOid: "base-v2", // drifted (>4 PRs triggers bulk fallback)
              isCrossRepository: false,
              mergeable: "MERGEABLE",
            })),
          ],
          false,
          null,
        );
      }
      if (body.query.includes("states:[OPEN]")) {
        bulkCalls++;
        return pageResponse(
          [
            makePR(60, {
              updatedAt: recentUpdated,
              headRefOid: "sha-60",
              baseRefName: "develop",
              baseRefOid: "base-v2",
              mergeable: "CONFLICTING",
            }),
            ...olderPRs.map((p) =>
              makePR(p.number, {
                updatedAt: olderUpdated,
                headRefOid: p.headRefOid,
                baseRefName: "develop",
                baseRefOid: "base-v2",
                mergeable: "MERGEABLE",
              }),
            ),
          ],
          false,
          null,
        );
      }
      return pageResponse(
        [
          recentPRUnknown,
          makePR(901, {
            state: "MERGED",
            updatedAt: new Date(baseTime - 600_000).toISOString(),
          }),
        ],
        true,
        "c-stale",
      );
    }) as unknown as typeof fetch);

    expect(bulkCalls).toBe(1);
    const updatedRow = metrics.pullRows(repo, 60)[0];
    expect(updatedRow.sha).toBe("sha-60");
    expect(updatedRow.conflict).toBeTrue();
    expect(updatedRow.preliminary?.reasons).toContain("conflict");
    expect(updatedRow.preliminary?.level).toBe("complex");
  }
});

test("falls back to bulk query(true) when singlePRQuery returns null pullRequest and recovers updated revision and conflict", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();

  const pr41Initial = makePR(41, {
    updatedAt: olderUpdated,
    headRefOid: "sha-41-v1",
    baseRefName: "develop",
    baseRefOid: "base-v1",
    mergeable: "MERGEABLE",
  });
  const pr42Initial = makePR(42, {
    updatedAt: olderUpdated,
    headRefOid: "sha-42-v1",
    baseRefName: "develop",
    baseRefOid: "base-v1",
    mergeable: "MERGEABLE",
  });

  await metrics.sync(repo, (async () =>
    pageResponse([pr41Initial, pr42Initial], false, null)) as unknown as typeof fetch);
  expect(metrics.pullRows(repo, 41)[0]).toMatchObject({
    sha: "sha-41-v1",
    baseSha: "base-v1",
    conflict: false,
  });

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  const singleFetched: number[] = [];
  let bulkCalls = 0;

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        [
          {
            number: 41,
            state: "OPEN",
            updatedAt: olderUpdated,
            headRefName: pr41Initial.headRefName,
            headRefOid: "sha-41-v2",
            baseRefName: "develop",
            baseRefOid: "base-v2",
            isCrossRepository: false,
            mergeable: "CONFLICTING",
          },
          {
            number: 42,
            state: "OPEN",
            updatedAt: olderUpdated,
            headRefName: pr42Initial.headRefName,
            headRefOid: "sha-42-v1",
            baseRefName: "develop",
            baseRefOid: "base-v1",
            isCrossRepository: false,
            mergeable: "MERGEABLE",
          },
        ],
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) {
      singleFetched.push(body.variables.num);
      return Response.json({ data: { repository: { pullRequest: null } } });
    }
    if (body.query.includes("states:[OPEN]")) {
      bulkCalls++;
      return pageResponse(
        [
          makePR(41, {
            updatedAt: olderUpdated,
            headRefOid: "sha-41-v2",
            baseRefName: "develop",
            baseRefOid: "base-v2",
            mergeable: "CONFLICTING",
          }),
          pr42Initial,
        ],
        false,
        null,
      );
    }
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleFetched).toEqual([41]);
  expect(bulkCalls).toBe(1);
  const updatedRow = metrics.pullRows(repo, 41)[0];
  expect(updatedRow.sha).toBe("sha-41-v2");
  expect(updatedRow.baseSha).toBe("base-v2");
  expect(updatedRow.modified).toBeTrue();
  expect(updatedRow.conflict).toBeTrue();
  expect(updatedRow.preliminary?.reasons).toContain("conflict");
  expect(updatedRow.preliminary?.level).toBe("complex");
  expect(metrics.syncStatuses()[0]).toMatchObject({ repo, state: "ok", error: null });
});

test("preserves concurrent singlePRQuery MERGED response when an earlier singlePRQuery returns null pullRequest", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();
  const mergedUpdated = new Date(baseTime - 120_000).toISOString();

  const pr51Initial = makePR(51, {
    updatedAt: olderUpdated,
    headRefOid: "sha-51-v1",
    baseRefName: "develop",
    baseRefOid: "base-v1",
    mergeable: "MERGEABLE",
  });
  const pr52Initial = makePR(52, {
    updatedAt: olderUpdated,
    headRefOid: "sha-52-v1",
    baseRefName: "develop",
    baseRefOid: "base-v1",
    mergeable: "MERGEABLE",
  });

  await metrics.sync(repo, (async () =>
    pageResponse([pr51Initial, pr52Initial], false, null)) as unknown as typeof fetch);
  expect(metrics.pullRows(repo, 52)[0].state).toBe("OPEN");

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  const singleFetched: number[] = [];
  let bulkCalls = 0;
  let releaseMergedResponse!: () => void;
  const waitForNullFirst = new Promise<void>((resolve) => {
    releaseMergedResponse = resolve;
  });

  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        [
          {
            number: 51,
            state: "OPEN",
            updatedAt: olderUpdated,
            headRefName: pr51Initial.headRefName,
            headRefOid: "sha-51-v2",
            baseRefName: "develop",
            baseRefOid: "base-v2",
            isCrossRepository: false,
            mergeable: "CONFLICTING",
          },
          {
            number: 52,
            state: "OPEN",
            updatedAt: olderUpdated,
            headRefName: pr52Initial.headRefName,
            headRefOid: "sha-52-v2",
            baseRefName: "develop",
            baseRefOid: "base-v2",
            isCrossRepository: false,
            mergeable: "MERGEABLE",
          },
        ],
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) {
      singleFetched.push(body.variables.num);
      if (body.variables.num === 51) {
        // Resolve the null response first, then let PR #52's MERGED response arrive.
        setTimeout(() => releaseMergedResponse(), 10);
        return Response.json({ data: { repository: { pullRequest: null } } });
      }
      await waitForNullFirst;
      return Response.json({
        data: {
          repository: {
            pullRequest: makePR(52, {
              state: "MERGED",
              updatedAt: mergedUpdated,
              mergedAt: mergedUpdated,
              headRefOid: "sha-52-v2",
              baseRefName: "develop",
              baseRefOid: "base-v2",
              mergeable: "UNKNOWN",
            }),
          },
        },
      });
    }
    if (body.query.includes("states:[OPEN]")) {
      bulkCalls++;
      // Bulk fallback only queries OPEN PRs, so merged PR #52 is absent.
      return pageResponse(
        [
          makePR(51, {
            updatedAt: olderUpdated,
            headRefOid: "sha-51-v2",
            baseRefName: "develop",
            baseRefOid: "base-v2",
            mergeable: "CONFLICTING",
          }),
        ],
        false,
        null,
      );
    }
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleFetched).toEqual([51, 52]);
  expect(bulkCalls).toBe(1);
  const recoveredOpen = metrics.pullRows(repo, 51)[0];
  expect(recoveredOpen.sha).toBe("sha-51-v2");
  expect(recoveredOpen.conflict).toBeTrue();
  const mergedRow = metrics.pullRows(repo, 52)[0];
  expect(mergedRow.state).toBe("MERGED");
  expect(mergedRow.sha).toBe("sha-52-v2");
  expect(mergedRow.updated).toBe(mergedUpdated);
});

test("lightweight open-PR scan does not take conflict-only shortcut when baseRefOid is missing", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 900_000).toISOString();

  const prWithoutBaseSha = (overrides: Record<string, unknown> = {}) => {
    const pr = makePR(61, {
      updatedAt: olderUpdated,
      headRefOid: "sha-61-v1",
      baseRefName: "develop",
      mergeable: "MERGEABLE",
      ...overrides,
    });
    delete (pr as { baseRefOid?: string }).baseRefOid;
    return pr;
  };

  await metrics.sync(repo, (async () =>
    pageResponse([prWithoutBaseSha()], false, null)) as unknown as typeof fetch);
  expect(metrics.pullRows(repo, 61)[0].baseSha).toBeUndefined();
  expect(metrics.pullRows(repo, 61)[0].reviewDecision).toBeNull();

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  const singleFetched: number[] = [];
  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        [
          {
            number: 61,
            state: "OPEN",
            updatedAt: olderUpdated,
            headRefName: "stitch/pr-61",
            headRefOid: "sha-61-v1",
            baseRefName: "develop",
            isCrossRepository: false,
            mergeable: "MERGEABLE",
          },
        ],
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) {
      singleFetched.push(body.variables.num);
      return Response.json({
        data: {
          repository: {
            pullRequest: prWithoutBaseSha({
              reviewDecision: "APPROVED",
              reviews: { totalCount: 1 },
            }),
          },
        },
      });
    }
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleFetched).toEqual([61]);
  const updated = metrics.pullRows(repo, 61)[0];
  expect(updated.reviewDecision).toBe("APPROVED");
  expect(updated.reviewed).toBeTrue();
});

test("lightweight open-PR scan retries older PRs with incomplete file pagination instead of taking conflict-only shortcut", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db);
  const olderUpdated = new Date(baseTime - 900_000).toISOString();
  const firstPage = Array.from({ length: 100 }, (_, i) => ({
    path: `src/page1-${i}.ts`,
    changeType: "MODIFIED",
  }));
  const secondPage = Array.from({ length: 20 }, (_, i) => ({
    path: `src/page2-${i}.ts`,
    changeType: "MODIFIED",
  }));

  const makePaginatedPR = (num: number, totalCount: number, renamed = false) =>
    makePR(num, {
      updatedAt: olderUpdated,
      headRefOid: `sha-${num}-v1`,
      baseRefName: "develop",
      baseRefOid: "base-v1",
      additions: 120,
      deletions: 0,
      mergeable: "MERGEABLE",
      files: {
        totalCount,
        pageInfo: { hasNextPage: true, endCursor: `cur-${num}` },
        nodes: firstPage.map((f, i) => ({
          ...f,
          ...(renamed && i === 0 ? { changeType: "RENAMED" } : {}),
        })),
      },
    });

  // Poll 1: PR #71 (120 files) and PR #72 (120 files, renamed-files) hit an
  // empty moreFiles response and persist incomplete assessments; PR #73 (350
  // files) is excluded for too-many-files and intentionally skips moreFiles.
  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query Files(")) {
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: `sha-${body.variables.num}-v1`,
              baseRefOid: "base-v1",
              files: {
                totalCount: 120,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      });
    }
    return pageResponse(
      [makePaginatedPR(71, 120), makePaginatedPR(72, 120, true), makePaginatedPR(73, 350)],
      false,
      null,
    );
  }) as unknown as typeof fetch);

  expect(metrics.pullRows(repo, 71)[0].preliminary).toBeUndefined();
  expect(metrics.pullRows(repo, 71)[0].eligibility).toEqual({
    status: "waiting",
    reason: "incomplete-files",
    source: "preliminary",
  });
  expect(metrics.pullRows(repo, 72)[0].preliminary).toBeUndefined();
  expect(metrics.pullRows(repo, 72)[0].eligibility).toMatchObject({
    status: "excluded",
    reasons: ["renamed-files"],
  });
  expect(metrics.pullRows(repo, 73)[0].preliminary).toBeUndefined();
  expect(metrics.pullRows(repo, 73)[0].eligibility).toMatchObject({
    status: "excluded",
    reasons: ["too-many-files"],
  });

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);

  // Poll 2: SHAs and updatedAt are unchanged, but file pages are now available.
  // PRs #71 and #72 must retry via singlePRQuery + moreFiles; PR #73 stays on
  // the lightweight conflict-only path.
  const singleFetchedPoll2: number[] = [];
  const moreFilesPoll2: number[] = [];
  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        [71, 72, 73].map((num) => ({
          number: num,
          state: "OPEN",
          updatedAt: olderUpdated,
          headRefName: `stitch/pr-${num}`,
          headRefOid: `sha-${num}-v1`,
          baseRefName: "develop",
          baseRefOid: "base-v1",
          isCrossRepository: false,
          mergeable: num === 73 ? "CONFLICTING" : "MERGEABLE",
        })),
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) {
      singleFetchedPoll2.push(body.variables.num);
      return Response.json({
        data: {
          repository: {
            pullRequest: makePaginatedPR(body.variables.num, 120, body.variables.num === 72),
          },
        },
      });
    }
    if (body.query.includes("query Files(")) {
      moreFilesPoll2.push(body.variables.num);
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: `sha-${body.variables.num}-v1`,
              baseRefOid: "base-v1",
              files: {
                totalCount: 120,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: secondPage.map((f) => ({ ...f })),
              },
            },
          },
        },
      });
    }
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleFetchedPoll2.sort((a, b) => a - b)).toEqual([71, 72]);
  expect(moreFilesPoll2.sort((a, b) => a - b)).toEqual([71, 72]);

  const recovered71 = metrics.pullRows(repo, 71)[0];
  expect(recovered71.preliminary?.files).toBe(120);
  expect(recovered71.scope).toEqual({ status: "ok" });
  expect(recovered71.eligibility).toEqual({ status: "eligible", source: "preliminary" });

  const recovered72 = metrics.pullRows(repo, 72)[0];
  expect(recovered72.preliminary?.files).toBe(120);
  expect(recovered72.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["renamed-files"],
  });

  const patched73 = metrics.pullRows(repo, 73)[0];
  expect(patched73.conflict).toBeTrue();
  expect(patched73.preliminary).toBeUndefined();

  // Poll 3: once assessments are complete, all three take the lightweight path.
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  let singleCallsPoll3 = 0;
  let moreFilesCallsPoll3 = 0;
  await metrics.sync(repo, (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("query OpenPRConflicts")) {
      return pageResponse(
        [71, 72, 73].map((num) => ({
          number: num,
          state: "OPEN",
          updatedAt: olderUpdated,
          headRefName: `stitch/pr-${num}`,
          headRefOid: `sha-${num}-v1`,
          baseRefName: "develop",
          baseRefOid: "base-v1",
          isCrossRepository: false,
          mergeable: num === 73 ? "CONFLICTING" : "MERGEABLE",
        })),
        false,
        null,
      );
    }
    if (body.query.includes("query PR(")) singleCallsPoll3++;
    if (body.query.includes("query Files(")) moreFilesCallsPoll3++;
    return pageResponse(
      [makePR(900, { state: "MERGED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as unknown as typeof fetch);

  expect(singleCallsPoll3).toBe(0);
  expect(moreFilesCallsPoll3).toBe(0);
});

test("a successful rollup needs actual CI, including every configured job", () => {
  const pr = makePR(615);
  const hint = (project: string, statusCheckRollup: unknown) =>
    summarize(
      {
        ...pr,
        commits: commitsWithRollup(pr.headRefOid, statusCheckRollup),
      },
      project,
    ).ciPassedHead;
  const verify = (result = "SUCCESS") => checkRun("verify", result, "deployment-persistence.yml");
  const skip = verify("SKIPPED");
  const optional = checkRun("Production health", "SKIPPED");
  const status = { __typename: "StatusContext", state: "SUCCESS" };
  for (const invalid of [
    { state: "SUCCESS" },
    rollup("SUCCESS", []),
    rollup("SUCCESS", [skip, optional]),
    rollup("SUCCESS", [skip, checkRun("Preview"), status]),
    rollup("SUCCESS", [checkRun("Preview")]),
    rollup("SUCCESS", [checkRun("verify")]),
    rollup("SUCCESS", [{ ...verify(), checkSuite: null }]),
    rollup("SUCCESS", [
      {
        ...verify(),
        checkSuite: { workflowRun: { ...verify().checkSuite.workflowRun, event: "push" } },
      },
    ]),
    rollup("SUCCESS", [{ ...verify(), status: "IN_PROGRESS" }]),
    rollup("SUCCESS", [verify("NEUTRAL")]),
    { state: "SUCCESS", contexts: { totalCount: 2, nodes: [verify()] } },
  ])
    expect(hint("spoty-stats", invalid)).toBeUndefined();
  expect(hint("spoty-stats", rollup("SUCCESS", [verify(), optional]))).toBe(pr.headRefOid);
  const build = "Build and smoke test container";
  const control = "stitch-orchestrator";
  expect(
    hint(
      control,
      rollup("SUCCESS", [checkRun(), checkRun(build, "SKIPPED", "container-release.yml")]),
    ),
  ).toBeUndefined();
  expect(
    hint(
      control,
      rollup("SUCCESS", [
        checkRun(),
        checkRun(build, "SUCCESS", "container-release.yml"),
        optional,
      ]),
    ),
  ).toBe(pr.headRefOid);
  expect(hint("new-import", rollup("SUCCESS", [status]))).toBe(pr.headRefOid);
  expect(hint("new-import", rollup("SUCCESS", [status, skip]))).toBeUndefined();
  expect(hint("new-import", rollup("SUCCESS", [checkRun("Await integration")]))).toBeUndefined();
});

test("full inventory honors managed and explicitly configured jobs together", async () => {
  const db = new Database(":memory:");
  registeredProject(db, "sample-app");
  const metrics = new Metrics(db, { SAMPLE_APP_CI_JOBS: "Stitch verify" });
  const checks = [checkRun("Stitch verify"), checkRun("Stitch verify", "SUCCESS", "stitch-ci.yml")];
  const pulls = [checks.slice(0, 1), checks.slice(1), checks, [checks[0], checks[0]]].map(
    (jobs, i) => {
      const p = makePR(20 + i);
      return {
        ...p,
        commits: commitsWithRollup(p.headRefOid, rollup("SUCCESS", jobs)),
      };
    },
  );
  await metrics.sync("sample-app", (async (_url: unknown, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    expect(query).toContain("contexts(first:100)");
    expect(query).toContain("workflowRun{event file{path}}");
    return pageResponse(pulls);
  }) as typeof fetch);
  expect(
    metrics
      .rows()
      .filter((r) => r.ciPassedHead)
      .map((r) => r.num),
  ).toEqual([22]);
});

test("a green rollup only hints at readiness on the exact latest head", () => {
  const pr = makePR(156);
  for (const [oid, state] of [
    [pr.headRefOid, "SUCCESS"],
    [pr.headRefOid, "PENDING"],
    ["old", "SUCCESS"],
  ]) {
    const row = summarize(
      {
        ...pr,
        commits: commitsWithRollup(oid, rollup(state)),
      },
      repo,
    );
    expect(row.ciPassedHead).toBe(
      oid === pr.headRefOid && state === "SUCCESS" ? pr.headRefOid : undefined,
    );
    expect(summarize(pr, repo, row).ciPassedHead).toBeUndefined();
  }
});

test("a denied optional CI rollup retries the same page without partial data, only in that project", async () => {
  const metrics = new Metrics(new Database(":memory:"), {});
  const calls: unknown[] = [];
  const denied = {
    type: "FORBIDDEN",
    path: [
      "repository",
      "pullRequests",
      "nodes",
      0,
      "commits",
      "nodes",
      0,
      "commit",
      "statusCheckRollup",
    ],
  };
  const request = (async (_url: unknown, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    const hint = query.includes("statusCheckRollup");
    calls.push([variables.repo, variables.first, variables.after, hint]);
    if (hint && variables.repo === repo)
      return Response.json({
        errors: [denied],
        data: {
          repository: { pullRequests: { nodes: [makePR(77)], pageInfo: { hasNextPage: false } } },
        },
      });
    return pageResponse([makePR(8, { baseRefOid: "base-8" })]);
  }) as typeof fetch;
  await metrics.sync(repo, request);
  expect(metrics.rows().map((r) => [r.num, r.ciPassedHead])).toEqual([[8, undefined]]);
  await metrics.sync(repo, request);
  await metrics.sync("spoty-stats", request);
  expect(calls).toEqual([
    [repo, 50, null, true],
    [repo, 50, null, false],
    [repo, 10, null, false],
    // Older open PRs are checked via the lightweight open-PR query.
    [repo, 100, null, false],
    ["spoty-stats", 50, null, true],
  ]);
  for (const suffix of [
    ["state"],
    ["contexts", "nodes", 0, "checkSuite", "workflowRun", "file", "path"],
  ]) {
    const fallback = new Metrics(new Database(":memory:"), {});
    const queries: boolean[] = [];
    await fallback.sync(repo, (async (_url: unknown, init: RequestInit) => {
      const hint = JSON.parse(String(init.body)).query.includes("statusCheckRollup");
      queries.push(hint);
      if (hint)
        return Response.json({ errors: [{ ...denied, path: [...denied.path, ...suffix] }] });
      return pageResponse([makePR(8)]);
    }) as typeof fetch);
    expect(queries).toEqual([true, false]);
    expect(fallback.rows().map((r) => r.num)).toEqual([8]);
  }
  for (const errors of [
    [denied, { type: "FORBIDDEN", path: ["repository"] }],
    [{ ...denied, path: [...denied.path, "state", "unrelated"] }],
    [
      {
        ...denied,
        path: [...denied.path, "contexts", "nodes", 0, "checkSuite", "workflowRun", "secret"],
      },
    ],
    [{ ...denied, type: "NOT_FOUND" }],
    [{ type: "FORBIDDEN", path: ["repository", "statusCheckRollup"] }],
    [denied],
  ]) {
    const other = new Metrics(new Database(":memory:"), {});
    let tries = 0;
    await expect(
      other.sync(repo, (async () => {
        tries++;
        return Response.json({ errors });
      }) as unknown as typeof fetch),
    ).rejects.toThrow("GraphQL metrics unavailable");
    expect(tries).toBe(errors.length === 1 && errors[0] === denied ? 2 : 1);
    expect(other.rows()).toEqual([]);
  }
});

test("a denied rollup state on an individual refresh retries without trusting partial data", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db, {});
  const initial = makePR(8, {
    updatedAt: new Date(baseTime - 600_000).toISOString(),
    baseRefOid: "base-8",
  });
  await metrics.sync(repo, (async () => pageResponse([initial])) as unknown as typeof fetch);
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  const changed = { ...initial, headRefOid: "new-head" };
  const attempts: boolean[] = [];
  await metrics.sync(repo, (async (_url: unknown, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    if (query.includes("query OpenPRConflicts")) return pageResponse([changed]);
    if (!query.includes("query PR(")) return pageResponse([initial]);
    const hint = query.includes("statusCheckRollup");
    attempts.push(hint);
    return Response.json({
      data: { repository: { pullRequest: hint ? initial : changed } },
      errors: hint
        ? [
            {
              type: "FORBIDDEN",
              path: [
                "repository",
                "pullRequest",
                "commits",
                "nodes",
                0,
                "commit",
                "statusCheckRollup",
                "state",
              ],
            },
          ]
        : [],
    });
  }) as typeof fetch);
  expect(attempts).toEqual([true, false]);
  expect(metrics.pullRows(repo, 8)[0].sha).toBe("new-head");
});

test("inventory notices a new develop tip even when an open PR and its recorded base are unchanged", async () => {
  const metrics = new Metrics(new Database(":memory:"));
  const pull = makePR(8, { baseRefOid: "a".repeat(40) });
  for (const tip of ["b".repeat(40), "c".repeat(40), "invalid", null]) {
    await metrics.sync(repo, (async (_url: unknown, init: RequestInit) => {
      const { query } = JSON.parse(String(init.body));
      expect(query).toContain('develop:ref(qualifiedName:"refs/heads/develop")');
      return Response.json({
        data: {
          repository: {
            develop: { target: { oid: tip } },
            pullRequests: { nodes: [pull], pageInfo: { hasNextPage: false } },
          },
        },
      });
    }) as typeof fetch);
    expect(metrics.rows()[0].developOid).toBe(tip?.length === 40 ? tip : undefined);
  }
});

test("denied develop metadata is optional and never supplies partial PR data", async () => {
  const metrics = new Metrics(new Database(":memory:"));
  const calls: boolean[] = [];
  await metrics.sync(repo, (async (_url: unknown, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    const hint = query.includes("develop:ref");
    calls.push(hint);
    expect(query).toContain("statusCheckRollup");
    if (!hint) return pageResponse([makePR(8)]);
    return Response.json({
      errors: [{ type: "FORBIDDEN", path: ["repository", "develop"] }],
      data: {
        repository: { pullRequests: { nodes: [makePR(77)], pageInfo: { hasNextPage: false } } },
      },
    });
  }) as typeof fetch);
  expect(calls).toEqual([true, false]);
  expect(metrics.rows().map((r) => [r.num, r.developOid])).toEqual([[8, undefined]]);
});

test("lightweight open-PR scan refreshes CI rollup signal from SUCCESS to FAILURE and back without revision or updatedAt changes", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db, {});
  const olderUpdated = new Date(baseTime - 3_600_000).toISOString();
  const headSha = "sha-ci-21";
  const prWithRollup = (state: string) => ({
    ...makePR(21, {
      updatedAt: olderUpdated,
      headRefOid: headSha,
      baseRefName: "develop",
      baseRefOid: "base-dev-21",
      mergeable: "MERGEABLE",
    }),
    commits: commitsWithRollup(headSha, rollup(state)),
  });

  // Initial sync caches PR #21 with a green CI rollup (ciPassedHead = headSha).
  await metrics.sync(repo, (async () =>
    pageResponse([prWithRollup("SUCCESS")], false, null)) as unknown as typeof fetch);
  expect(metrics.pullRows(repo, 21)[0].ciPassedHead).toBe(headSha);

  const runLightweightRollup = async (state: string, jobs = [checkRun()]) => {
    db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
    const queries: string[] = [];
    await metrics.sync(repo, (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      queries.push(body.query);
      if (body.query.includes("query OpenPRConflicts")) {
        return pageResponse(
          [
            {
              number: 21,
              state: "OPEN",
              updatedAt: olderUpdated,
              headRefName: "stitch/pr-21",
              headRefOid: headSha,
              baseRefName: "develop",
              baseRefOid: "base-dev-21",
              isCrossRepository: false,
              mergeable: "MERGEABLE",
              ...(body.query.includes("statusCheckRollup") && {
                commits: {
                  nodes: [{ commit: { oid: headSha, statusCheckRollup: rollup(state, jobs) } }],
                },
              }),
            },
          ],
          false,
          null,
        );
      }
      return pageResponse(
        [makePR(900, { state: "CLOSED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
        true,
        "c-stale",
      );
    }) as typeof fetch);
    return queries;
  };

  const skipped = await runLightweightRollup("SUCCESS", [checkRun("Verify", "SKIPPED")]);
  expect(skipped[1]).toContain("contexts(first:100)");
  expect(metrics.pullRows(repo, 21)[0].ciPassedHead).toBeUndefined();
  await runLightweightRollup("SUCCESS");
  expect(metrics.pullRows(repo, 21)[0].ciPassedHead).toBe(headSha);

  // CI changes from SUCCESS to FAILURE with the exact same revision and updatedAt.
  const failQueries = await runLightweightRollup("FAILURE");
  expect(failQueries).toHaveLength(2);
  expect(failQueries[1]).toContain("query OpenPRConflicts");
  expect(failQueries[1]).toContain("statusCheckRollup");
  expect(metrics.pullRows(repo, 21)[0].ciPassedHead).toBeUndefined();
  const storedAfterFailure = db
    .query<{ data: string }, [Repo, number]>("SELECT data FROM metrics WHERE repo=? AND num=?")
    .get(repo, 21)?.data;
  expect(storedAfterFailure).toBe(JSON.stringify(summarize(prWithRollup("FAILURE"), repo)));

  // CI recovers from FAILURE back to SUCCESS with the exact same revision and updatedAt.
  const passQueries = await runLightweightRollup("SUCCESS");
  expect(passQueries).toHaveLength(2);
  expect(passQueries[1]).toContain("query OpenPRConflicts");
  expect(metrics.pullRows(repo, 21)[0].ciPassedHead).toBe(headSha);
  const storedAfterSuccess = db
    .query<{ data: string }, [Repo, number]>("SELECT data FROM metrics WHERE repo=? AND num=?")
    .get(repo, 21)?.data;
  expect(storedAfterSuccess).toBe(JSON.stringify(summarize(prWithRollup("SUCCESS"), repo)));

  // If statusCheckRollup is denied during OpenPRConflicts, retry without rollup and discard stale ciPassedHead.
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(baseTime).toISOString()]);
  const openConflictHints: boolean[] = [];
  await metrics.sync(repo, (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.query.includes("query OpenPRConflicts")) {
      const hasRollup = body.query.includes("statusCheckRollup");
      openConflictHints.push(hasRollup);
      if (hasRollup) {
        return Response.json({
          errors: [
            {
              type: "FORBIDDEN",
              path: [
                "repository",
                "pullRequests",
                "nodes",
                0,
                "commits",
                "nodes",
                0,
                "commit",
                "statusCheckRollup",
              ],
            },
          ],
          data: {
            repository: {
              pullRequests: { nodes: [prWithRollup("SUCCESS")], pageInfo: { hasNextPage: false } },
            },
          },
        });
      }
      return pageResponse(
        [
          {
            number: 21,
            state: "OPEN",
            updatedAt: olderUpdated,
            headRefName: "stitch/pr-21",
            headRefOid: headSha,
            baseRefName: "develop",
            baseRefOid: "base-dev-21",
            isCrossRepository: false,
            mergeable: "MERGEABLE",
          },
        ],
        false,
        null,
      );
    }
    return pageResponse(
      [makePR(900, { state: "CLOSED", updatedAt: new Date(baseTime - 600_000).toISOString() })],
      true,
      "c-stale",
    );
  }) as typeof fetch);
  expect(openConflictHints).toEqual([true, false]);
  expect(metrics.pullRows(repo, 21)[0].ciPassedHead).toBeUndefined();
});

test("Actions refreshes a denied rollup during cooldown without trusting skipped jobs or stale results", async () => {
  const db = new Database(":memory:");
  const metrics = new Metrics(db, { GITHUB_TOKEN: "test-actions-priority" });
  const project = "asaichi-coffee";
  const sha = "a".repeat(40),
    base = "b".repeat(40);
  const pr = makePR(547, { headRefOid: sha, baseRefOid: base });
  let denied = 0,
    scans = 0,
    jobs = 0;
  let outcome = "success";
  const request = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/graphql")) {
      const { query } = JSON.parse(String(init.body));
      if (query.includes("statusCheckRollup")) {
        denied++;
        return Response.json({
          errors: [
            {
              type: "FORBIDDEN",
              path: [
                "repository",
                "pullRequests",
                "nodes",
                0,
                "commits",
                "nodes",
                0,
                "commit",
                "statusCheckRollup",
                "contexts",
                "nodes",
                0,
                "conclusion",
              ],
            },
          ],
        });
      }
      if (query.includes("OpenPRConflicts")) scans++;
      return pageResponse([pr]);
    }
    if (url.endsWith("/actions/runs?event=pull_request&head_sha=" + sha + "&per_page=100")) {
      return Response.json({
        total_count: 1,
        workflow_runs: [
          {
            id: 42,
            run_attempt: 1,
            path: ".github/workflows/checks.yml",
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            head_sha: sha,
            head_branch: pr.headRefName,
            head_repository: { full_name: "franprince/" + project },
            pull_requests: [{ number: 547, head: { sha }, base: { ref: "develop", sha: base } }],
          },
        ],
      });
    }
    if (!url.endsWith("/actions/runs/42/jobs?per_page=100")) throw Error("unexpected request");
    jobs++;
    if (outcome === "denied") return new Response("", { status: 403 });
    return Response.json({
      total_count: 4,
      jobs: ["Verify", "Integration tests", "Security audit", "Container image"].map((name, i) => ({
        run_id: 42,
        run_attempt: 1,
        head_sha: sha,
        name,
        status: "completed",
        conclusion: i === 1 ? outcome : "success",
      })),
    });
  }) as typeof fetch;
  for (outcome of ["success", "skipped", "success", "denied"]) {
    await metrics.sync(project, request);
    expect(metrics.rows()[0].ciPassedHead).toBe(outcome === "success" ? sha : undefined);
  }
  expect([denied, scans, jobs]).toEqual([1, 3, 4]);
});

test("GitHub polling slows only on clean empty inventories and suppresses unchanged passes", async () => {
  const metrics = new Metrics(new Database(":memory:"));
  const log = new Activity();
  metrics.activity = log;
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((_fn: (...args: unknown[]) => void, delay?: number) => {
    delays.push(Number(delay));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  let pulls: ReturnType<typeof makePR>[] = [];
  let failed = false;
  let historyPending = true;
  const poll = () =>
    metrics.poll(
      [repo],
      () => false,
      Object.assign(
        async (_url: unknown, init?: RequestInit) => {
          if (failed) return new Response("private", { status: 502 });
          if (JSON.parse(String(init?.body)).query.includes("query Merges"))
            return pageResponse([], historyPending, historyPending ? "next" : null);
          return pageResponse(pulls);
        },
        { preconnect: fetch.preconnect },
      ),
      "loop",
    );
  try {
    await poll();
    await poll();
    metrics.merges.recordCursor(repo, "legacy");
    await poll();
    historyPending = false;
    await poll();
    expect(log.snapshot().events).toHaveLength(0);
    failed = true;
    await poll();
    expect(log.snapshot().events[0].description).toContain("Error al actualizar");
    failed = false;
    pulls = [makePR(9, { updatedAt: new Date().toISOString() })];
    await poll();
    await poll();
    expect(log.snapshot().events).toHaveLength(2);
    expect(delays).toEqual([120_000, 120_000, 60_000, 120_000, 60_000, 60_000, 60_000]);
  } finally {
    globalThis.setTimeout = original;
    await metrics.stop();
  }
});
