import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  DEFAULT_STITCH_BACKOFF_MS,
  FEEDBACK_BASE_BACKOFF_MS,
  FEEDBACK_MAX_ATTEMPTS,
  FEEDBACK_MAX_PAGES,
  initFeedbackTable,
  recordStitchBackoff,
  StitchLimitCollector,
  stitchBackoffUntil,
  stitchHeaders,
  sweepFeedback,
} from "./stitch";
import type { Batch } from "./worker";

const sha = "a".repeat(40);

function makeDb() {
  const db = new Database(":memory:");
  db.run("CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  return db;
}

function makeBatch(
  id: string,
  pr: number,
  sourcePrs: number[],
  repo = "nihongo-renshuu",
  state = "done",
): Batch {
  return {
    id,
    repo,
    base_sha: sha,
    items: sourcePrs.map((p) => ({ pr: p, head_sha: sha, paths: ["src/a.ts"] })),
    attempt: 1,
    started: 1,
    state,
    pr,
  };
}

function insertBatch(db: Database, b: Batch) {
  db.run("INSERT INTO batches(id, data) VALUES(?, ?)", [b.id, JSON.stringify(b)]);
}

test("200-batch benchmark: zero per-batch DDL, one unsent query, capped GET /tasks, and backoff to zero", async () => {
  const db = makeDb();
  initFeedbackTable(db);

  // 190 already sent
  for (let i = 1; i <= 190; i++) {
    const b = makeBatch("sent-" + i, 1000 + i, [i]);
    insertBatch(db, b);
    db.run("INSERT INTO feedback(id, state, attempts, next_retry) VALUES(?, 'sent', 0, 0)", [b.id]);
  }
  // 5 unsent matching on page 10
  for (let i = 1; i <= 5; i++) {
    insertBatch(db, makeBatch("unsent-" + i, 2000 + i, [500 + i]));
  }
  // 5 unmatched
  for (let i = 1; i <= 5; i++) {
    insertBatch(db, makeBatch("unmatched-" + i, 3000 + i, [900 + i]));
  }

  let ddlCount = 0;
  let batchSelectCount = 0;
  const origExec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    if (/\b(CREATE|ALTER)\b/i.test(sql)) ddlCount++;
    return origExec(sql);
  }) as typeof db.exec;
  const origRun = db.run.bind(db);
  db.run = ((sql: string, ...params: any[]) => {
    if (/\b(CREATE|ALTER)\b/i.test(sql)) ddlCount++;
    return origRun(sql, ...params);
  }) as typeof db.run;
  const origQuery = db.query.bind(db);
  db.query = ((sql: string) => {
    if (/\bFROM\s+batches\b/i.test(sql)) batchSelectCount++;
    return origQuery(sql);
  }) as typeof db.query;

  let getTasksCalls = 0;
  const postedBatches: string[] = [];
  const mock = (async (url: string, options: any) => {
    if (options?.method === "POST") {
      postedBatches.push(JSON.parse(options.body).annotations.batch);
      return Response.json({});
    }
    getTasksCalls++;
    const pageToken = new URL(url).searchParams.get("pageToken") || "1";
    const pageNum = Number(pageToken);
    const tasks =
      pageNum === 10
        ? [1, 2, 3, 4, 5].map((i) => ({
            name: "task-unsent-" + i,
            artifacts: [
              {
                pullRequest: {
                  url: `https://github.com/franprince/nihongo-renshuu/pull/${500 + i}`,
                },
              },
            ],
          }))
        : [];
    return Response.json({
      tasks,
      nextPageToken: pageNum < 25 ? String(pageNum + 1) : "",
    });
  }) as unknown as typeof fetch;

  const t0 = 1_700_000_000_000;
  // Sweep 1
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-1", "tok", {
    request: mock,
    now: t0,
  });
  expect(ddlCount).toBe(0);
  expect(batchSelectCount).toBe(1);
  expect(getTasksCalls).toBe(FEEDBACK_MAX_PAGES);
  expect(postedBatches.sort()).toEqual([
    "unsent-1",
    "unsent-2",
    "unsent-3",
    "unsent-4",
    "unsent-5",
  ]);

  // Sweep 2 (5 minutes later): unmatched batches are backed off -> 0 GET /tasks
  getTasksCalls = 0;
  batchSelectCount = 0;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-1", "tok", {
    request: mock,
    now: t0 + 5 * 60_000,
  });
  expect(ddlCount).toBe(0);
  expect(batchSelectCount).toBe(1);
  expect(getTasksCalls).toBe(0);

  // Advance through remaining attempts until retry cap is exhausted
  let now = t0;
  for (let attempt = 2; attempt <= FEEDBACK_MAX_ATTEMPTS; attempt++) {
    now += FEEDBACK_BASE_BACKOFF_MS * 2 ** (attempt - 2);
    getTasksCalls = 0;
    await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-1", "tok", {
      request: mock,
      now,
    });
    expect(getTasksCalls).toBe(FEEDBACK_MAX_PAGES);
  }

  // All 5 unmatched batches are now permanently 'unmatched'
  const states = db
    .query<{ state: string; attempts: number }, []>(
      "SELECT state, attempts FROM feedback WHERE id LIKE 'unmatched-%'",
    )
    .all();
  expect(states).toHaveLength(5);
  for (const row of states) {
    expect(row.state).toBe("unmatched");
    expect(row.attempts).toBe(FEEDBACK_MAX_ATTEMPTS);
  }

  // Far-future sweep issues zero GET /tasks calls
  getTasksCalls = 0;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-1", "tok", {
    request: mock,
    now: now + 365 * 24 * 3600_000,
  });
  expect(getTasksCalls).toBe(0);
});

test("shared workspace pagination exits early once all pending batches match", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("b1", 10, [1], "nihongo-renshuu"));
  insertBatch(db, makeBatch("b2", 11, [2, 3], "asaichi-coffee"));

  let pagesFetched = 0;
  const delivered: Record<string, any> = {};
  const mock = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      const body = JSON.parse(options.body);
      delivered[body.annotations.batch] = JSON.parse(body.data);
      return Response.json({});
    }
    pagesFetched++;
    if (pagesFetched === 1) {
      return Response.json({
        tasks: [
          {
            name: "t1",
            artifacts: [
              {
                pullRequest: {
                  url: "https://github.com/franprince/nihongo-renshuu/pull/1",
                },
              },
            ],
          },
          {
            name: "t2",
            artifacts: [
              {
                pullRequest: {
                  url: "https://github.com/franprince/asaichi-coffee/pull/2",
                },
              },
            ],
          },
        ],
        nextPageToken: "page-2",
      });
    }
    if (pagesFetched === 2) {
      return Response.json({
        tasks: [
          {
            name: "t3",
            artifacts: [
              {
                pullRequest: {
                  url: "https://github.com/franprince/asaichi-coffee/pull/3",
                },
              },
            ],
          },
        ],
        nextPageToken: "page-3",
      });
    }
    throw Error("Should have stopped after page 2");
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu", "asaichi-coffee"], () => "shared-ws", "tok", {
    request: mock,
  });

  expect(pagesFetched).toBe(2);
  expect(delivered.b1.tasks).toEqual(["t1"]);
  expect(delivered.b2.tasks.sort()).toEqual(["t2", "t3"]);
});

test("unmatched batch backs off and recovers when task appears on a later retry", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("delayed", 42, [7]));

  let taskAvailable = false;
  let posts = 0;
  let gets = 0;
  const mock = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      posts++;
      return Response.json({});
    }
    gets++;
    return Response.json({
      tasks: taskAvailable
        ? [
            {
              name: "task-7",
              artifacts: [
                {
                  pullRequest: {
                    url: "https://github.com/franprince/nihongo-renshuu/pull/7",
                  },
                },
              ],
            },
          ]
        : [],
    });
  }) as unknown as typeof fetch;

  const t0 = 1_000_000;
  // Miss 1
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: t0,
  });
  expect(gets).toBe(1);
  expect(posts).toBe(0);
  const row1 = db
    .query<{ state: string; attempts: number; next_retry: number }, [string]>(
      "SELECT state, attempts, next_retry FROM feedback WHERE id=?",
    )
    .get("delayed")!;
  expect(row1.state).toBe("retry");
  expect(row1.attempts).toBe(1);
  expect(row1.next_retry).toBe(t0 + FEEDBACK_BASE_BACKOFF_MS);

  // Before backoff expires -> skipped
  taskAvailable = true;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: row1.next_retry - 1,
  });
  expect(gets).toBe(1);
  expect(posts).toBe(0);

  // Once backoff expires -> matches and delivers
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: row1.next_retry,
  });
  expect(gets).toBe(2);
  expect(posts).toBe(1);
  const row2 = db
    .query<{ state: string }, [string]>("SELECT state FROM feedback WHERE id=?")
    .get("delayed")!;
  expect(row2.state).toBe("sent");
});

test("legacy feedback table migrates safely without losing sent or unknown rows", async () => {
  const db = makeDb();
  // Create legacy 2-column feedback table
  db.run("CREATE TABLE feedback(id TEXT PRIMARY KEY, state TEXT)");
  db.run("INSERT INTO feedback VALUES('old-sent', 'sent')");
  db.run("INSERT INTO feedback VALUES('old-unknown', 'unknown')");
  db.run("INSERT INTO feedback VALUES('old-sending', 'sending')");

  insertBatch(db, makeBatch("old-sent", 1, [1]));
  insertBatch(db, makeBatch("old-unknown", 2, [2]));
  insertBatch(db, makeBatch("old-sending", 3, [3]));
  insertBatch(db, makeBatch("new-batch", 4, [4]));

  const posted: string[] = [];
  const mock = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      posted.push(JSON.parse(options.body).annotations.batch);
      return Response.json({});
    }
    return Response.json({
      tasks: [1, 2, 3, 4].map((n) => ({
        name: "t" + n,
        artifacts: [
          {
            pullRequest: {
              url: `https://github.com/franprince/nihongo-renshuu/pull/${n}`,
            },
          },
        ],
      })),
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
  });

  expect(posted).toEqual(["new-batch"]);
  const rows = db
    .query<{ id: string; state: string }, []>("SELECT id, state FROM feedback ORDER BY id")
    .all();
  expect(rows).toEqual([
    { id: "new-batch", state: "sent" },
    { id: "old-sending", state: "sending" },
    { id: "old-sent", state: "sent" },
    { id: "old-unknown", state: "unknown" },
  ]);
});

test("401/403/429 persist retry backoff and 429 records shared loop_backoff while 500 and network errors never double-post", async () => {
  const db = makeDb();
  for (const status of [401, 403, 429]) {
    insertBatch(db, makeBatch("retry-" + status, status, [status]));
  }
  insertBatch(db, makeBatch("err-500", 500, [500]));
  insertBatch(db, makeBatch("err-net", 501, [501]));

  const postCounts = new Map<string, number>();
  let failRetryables = true;
  let fail429 = true;
  const mock = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      const id = JSON.parse(options.body).annotations.batch as string;
      postCounts.set(id, (postCounts.get(id) ?? 0) + 1);
      if (id === "err-500") return new Response("fail", { status: 500 });
      if (id === "err-net") throw Error("network timeout");
      if (fail429 && id === "retry-429") {
        return new Response("rate", { status: 429, headers: { "Retry-After": "120" } });
      }
      if (failRetryables && id.startsWith("retry-") && id !== "retry-429") {
        return new Response("auth/rate", { status: Number(id.split("-")[1]) });
      }
      return Response.json({});
    }
    return Response.json({
      tasks: [401, 403, 429, 500, 501].map((n) => ({
        name: "t" + n,
        artifacts: [
          {
            pullRequest: {
              url: `https://github.com/franprince/nihongo-renshuu/pull/${n}`,
            },
          },
        ],
      })),
    });
  }) as unknown as typeof fetch;

  const t0 = 2_000_000;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: t0,
  });

  // Order is b.rowid DESC: err-net (5), err-500 (4), retry-429 (3) triggers global loop_backoff,
  // stopping retry-403 (2) and retry-401 (1) before posting during the same sweep.
  expect(
    db.query("SELECT state, attempts, next_retry FROM feedback WHERE id=?").get("retry-429"),
  ).toEqual({
    state: "retry",
    attempts: 1,
    next_retry: t0 + 120_000,
  });
  expect(stitchBackoffUntil(db, t0)).toBe(t0 + 120_000);
  expect(db.query("SELECT state FROM feedback WHERE id=?").get("retry-403")).toBeNull();
  expect(db.query("SELECT state FROM feedback WHERE id=?").get("retry-401")).toBeNull();
  expect((db.query("SELECT state FROM feedback WHERE id=?").get("err-500") as any).state).toBe(
    "unknown",
  );
  expect((db.query("SELECT state FROM feedback WHERE id=?").get("err-net") as any).state).toBe(
    "sending",
  );

  // While 429 cooldown is active, a second sweep skips entirely
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: t0 + 60_000,
  });
  expect(postCounts.get("retry-429")).toBe(1);
  expect(postCounts.get("retry-403") ?? 0).toBe(0);

  // After cooldown expires: 429 succeeds, 403 and 401 persist durable retry rows with backoff
  fail429 = false;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: t0 + 120_000,
  });
  expect(db.query("SELECT state FROM feedback WHERE id=?").get("retry-429")).toEqual({
    state: "sent",
  });
  expect(
    db.query("SELECT state, attempts, next_retry FROM feedback WHERE id=?").get("retry-403"),
  ).toEqual({
    state: "retry",
    attempts: 1,
    next_retry: t0 + 120_000 + FEEDBACK_BASE_BACKOFF_MS,
  });
  expect(
    db.query("SELECT state, attempts, next_retry FROM feedback WHERE id=?").get("retry-401"),
  ).toEqual({
    state: "retry",
    attempts: 1,
    next_retry: t0 + 120_000 + FEEDBACK_BASE_BACKOFF_MS,
  });

  // Once backoff expires, all retryables succeed; err-500 and err-net are NEVER re-posted
  failRetryables = false;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
    now: t0 + 120_000 + FEEDBACK_BASE_BACKOFF_MS,
  });

  expect(postCounts.get("retry-401")).toBe(2);
  expect(postCounts.get("retry-403")).toBe(2);
  expect(postCounts.get("retry-429")).toBe(2);
  expect(postCounts.get("err-500")).toBe(1);
  expect(postCounts.get("err-net")).toBe(1);
});

test("transient GET /tasks failure does not record unmatched misses", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("b1", 10, [1]));

  const mock = (async () =>
    new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
  });

  expect(db.query("SELECT * FROM feedback").all()).toHaveLength(0);
});

test("stopped() aborts before GET /tasks, mid-pagination, and before POST /contexts without mutating state", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("b1", 10, [1]));

  // 1. Stopped before sweep
  let calls = 0;
  const mock1 = (async () => {
    calls++;
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock1,
    stopped: () => true,
  });
  expect(calls).toBe(0);
  expect(db.query("SELECT * FROM feedback").all()).toHaveLength(0);

  // 2. Stopped mid-pagination (after page 1, before page 2)
  let paused = false;
  let gets = 0;
  let posts = 0;
  const mock2 = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      posts++;
      return Response.json({});
    }
    gets++;
    paused = true;
    return Response.json({ tasks: [], nextPageToken: "page-2" });
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock2,
    stopped: () => paused,
  });
  expect(gets).toBe(1);
  expect(posts).toBe(0);
  expect(db.query("SELECT * FROM feedback").all()).toHaveLength(0);

  // 3. Stopped after matching on page 1, before POST /contexts
  paused = false;
  gets = 0;
  posts = 0;
  const mock3 = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      posts++;
      return Response.json({});
    }
    gets++;
    paused = true;
    return Response.json({
      tasks: [
        {
          name: "t1",
          artifacts: [
            {
              pullRequest: {
                url: "https://github.com/franprince/nihongo-renshuu/pull/1",
              },
            },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock3,
    stopped: () => paused,
  });
  expect(gets).toBe(1);
  expect(posts).toBe(0);
  expect(db.query("SELECT * FROM feedback").all()).toHaveLength(0);
});

test("sweepFeedback respects backoff, API key auth, and PR alias matching", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("brave-1", 18, [11], "brave-video-downloader"));
  let gets = 0;
  const mockMiss = (async () => {
    gets++;
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  const t0 = 5_000_000;
  await sweepFeedback(db, ["brave-video-downloader"], () => "ws", "AQ.key", {
    request: mockMiss,
    now: t0,
  });
  expect(gets).toBe(1);

  // Backed off -> no-op without calling API
  await sweepFeedback(db, ["brave-video-downloader"], () => "ws", "AQ.key", {
    request: mockMiss,
    now: t0 + 1000,
  });
  expect(gets).toBe(1);

  // After backoff expires -> matches pre-rename alias and posts canonical slug
  let postedBody: any;
  let postedHeaders: any;
  const mockHit = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      postedBody = JSON.parse(options.body);
      postedHeaders = options.headers;
      return Response.json({});
    }
    return Response.json({
      tasks: [
        {
          name: "task-brave",
          artifacts: [
            {
              pullRequest: {
                url: "https://github.com/franprince/brave-video-downloader/pull/11",
              },
            },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["brave-video-downloader"], () => "ws", "AQ.key", {
    request: mockHit,
    now: t0 + FEEDBACK_BASE_BACKOFF_MS,
  });
  expect(postedHeaders["x-goog-api-key"]).toBe("AQ.key");
  const data = JSON.parse(postedBody.data);
  expect(data.sources).toEqual(["https://github.com/franprince/video-downloader-plugin/pull/11"]);
  expect(data.integration).toBe("https://github.com/franprince/video-downloader-plugin/pull/18");
});

test("a failed second page delivers only batches with every source accounted for", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("complete", 10, [1]));
  insertBatch(db, makeBatch("partial", 11, [2, 3]));
  let pages = 0;
  const delivered: string[] = [];
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      delivered.push(JSON.parse(String(init.body)).annotations.batch);
      return Response.json({});
    }
    if (++pages > 1) return new Response(null, { status: 503 });
    return Response.json({
      nextPageToken: "second",
      tasks: [1, 2, 2].map((pr, i) => ({
        name: "task-" + i,
        artifacts: [
          { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/" + pr } },
        ],
      })),
    });
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request });
  expect(pages).toBe(2);
  expect(delivered).toEqual(["complete"]);
  expect(db.query("SELECT id FROM feedback").all()).toEqual([{ id: "complete" }]);
});

test("GET /tasks sends fields projection, omits empty pageToken, and uses json:false headers", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("b1", 10, [1]));
  const seenUrls: string[] = [];
  const seenHeaders: Record<string, string>[] = [];
  const request = (async (url: string, init: RequestInit) => {
    seenUrls.push(url);
    seenHeaders.push((init.headers ?? {}) as Record<string, string>);
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "AQ.key", {
    request,
    now: 1000,
  });

  const parsed = new URL(seenUrls[0]);
  expect(parsed.searchParams.get("pageSize")).toBe("100");
  expect(parsed.searchParams.get("fields")).toBe(
    "nextPageToken,tasks(name,artifacts(pullRequest(url)))",
  );
  expect(parsed.searchParams.has("pageToken")).toBe(false);
  expect(seenHeaders[0]["Content-Type"]).toBeUndefined();
  expect(seenHeaders[0]["x-goog-api-key"]).toBe("AQ.key");
});

test("truncated pagination skips partial delivery for multi-PR batches", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("multi", 10, [1, 2]));
  let posts = 0;
  let page = 0;
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      return Response.json({});
    }
    page++;
    return Response.json({
      nextPageToken: "page-" + (page + 1),
      tasks: [
        {
          name: "task-1",
          artifacts: [
            { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/1" } },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request, now: 1000 });
  expect(page).toBe(FEEDBACK_MAX_PAGES);
  expect(posts).toBe(0);
  expect(db.query("SELECT id FROM feedback WHERE id='multi'").get()).toBeNull();
});

test("nihongo-renshuu matches legacy japanese-practice PR URLs", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("legacy-jp", 55, [12], "nihongo-renshuu"));
  let postedData = "";
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      postedData = JSON.parse(String(init.body)).data;
      return Response.json({});
    }
    return Response.json({
      tasks: [
        {
          name: "jp-task",
          artifacts: [
            { pullRequest: { url: "https://github.com/franprince/japanese-practice/pull/12" } },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request, now: 1000 });
  expect(JSON.parse(postedData).tasks).toEqual(["jp-task"]);
  expect(JSON.parse(postedData).sources).toEqual([
    "https://github.com/franprince/nihongo-renshuu/pull/12",
  ]);
});

test("sweepFeedback skips all requests while loop_backoff is active", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("b1", 10, [1]));
  const now = 5_000_000;
  recordStitchBackoff(db, now, DEFAULT_STITCH_BACKOFF_MS);
  let calls = 0;
  const request = (async () => {
    calls++;
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request, now });
  expect(calls).toBe(0);
});

test("stitchHeaders honors explicit authMode, STITCH_AUTH_MODE, and json:false", () => {
  const prev = process.env.STITCH_AUTH_MODE;
  process.env.STITCH_AUTH_MODE = "api-key";
  try {
    expect(stitchHeaders("plain-token")).toEqual({
      "Content-Type": "application/json",
      "x-goog-api-key": "plain-token",
    });
    expect(stitchHeaders("AQ.token", { authMode: "bearer", json: false })).toEqual({
      Authorization: "Bearer AQ.token",
    });
  } finally {
    if (prev === undefined) delete process.env.STITCH_AUTH_MODE;
    else process.env.STITCH_AUTH_MODE = prev;
  }
});

test("sweepFeedback anchors 429 cooldowns to response arrival time rather than scan start", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("slow-429", 99, [99]));
  let responseAt = 0;
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      await new Promise((resolve) => setTimeout(resolve, 60));
      responseAt = Date.now();
      return new Response("limited", { status: 429, headers: { "Retry-After": "1" } });
    }
    return Response.json({
      tasks: [
        {
          name: "task-99",
          artifacts: [
            { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/99" } },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request });
  const row = db
    .query<{ state: string; next_retry: number }, [string]>(
      "SELECT state, next_retry FROM feedback WHERE id=?",
    )
    .get("slow-429")!;
  expect(row.state).toBe("retry");
  expect(row.next_retry).toBeGreaterThanOrEqual(responseAt + 990);
  expect(stitchBackoffUntil(db, responseAt)).toBeGreaterThanOrEqual(responseAt + 990);
});

test("sweepFeedback skips read-only workspaces and records loop_backoff on verifyWritable 429", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("ro-1", 10, [1]));
  let requests = 0;
  const request = (async () => {
    requests++;
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-ro", "tok", {
    request,
    verifyWritable: async () => false,
    now: 1000,
  });
  expect(requests).toBe(0);
  expect(db.query("SELECT id FROM feedback").all()).toEqual([]);

  const rateLimited = Object.assign(Error("Stitch 429"), { status: 429, retryAfterMs: 600_000 });
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-ro", "tok", {
    request,
    verifyWritable: async () => {
      throw rateLimited;
    },
    now: 2000,
  });
  expect(requests).toBe(0);
  expect(stitchBackoffUntil(db, 2000)).toBe(602_000);
});

test("sweepFeedback rechecks stopped() and workspace mapping immediately before POST /contexts", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("recheck-1", 20, [2]));
  let activeWs = "ws-ok";
  let isStopped = false;
  let posts = 0;
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      return Response.json({});
    }
    isStopped = true;
    activeWs = "ws-moved";
    return Response.json({
      tasks: [
        {
          name: "task-2",
          artifacts: [
            { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/2" } },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => activeWs, "tok", {
    request,
    stopped: () => isStopped,
    now: 5000,
  });
  expect(posts).toBe(0);
  expect(db.query("SELECT id FROM feedback").all()).toEqual([]);
});

test("feedback leaves the batch untouched when a cooldown starts during pagination", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("paused", 10, [1]));
  let requests = 0;
  const request = (async (_url: string) => {
    requests++;
    recordStitchBackoff(db);
    return Response.json(requests === 1 ? { nextPageToken: "next" } : {});
  }) as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request });
  expect(requests).toBe(1);
  expect(db.query("SELECT * FROM feedback").all()).toEqual([]);
});

test("feedback verifies the imported branch again after scanning and before claiming a send", async () => {
  for (const change of ["main", "limited", "removed", "paused"]) {
    const db = makeDb();
    insertBatch(db, makeBatch("import", 10, [1]));
    let checks = 0,
      posts = 0,
      paused = false,
      workspace = "ws";
    const request = (async (_url: string, init: RequestInit) => {
      if (init.method === "POST") posts++;
      return Response.json({
        tasks: [
          {
            name: "t",
            artifacts: [
              { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/1" } },
            ],
          },
        ],
      });
    }) as typeof fetch;
    await sweepFeedback(db, ["nihongo-renshuu"], () => workspace, "tok", {
      request,
      stopped: () => paused,
      verifyWritable: async () => {
        if (++checks === 1) return true;
        if (change === "limited") throw Object.assign(Error("Stitch 429"), { status: 429 });
        if (change === "removed") workspace = "";
        if (change === "paused") paused = true;
        return change !== "main";
      },
    });
    expect(checks).toBe(2);
    expect(posts).toBe(0);
    expect(db.query("SELECT * FROM feedback").all()).toEqual([]);
    expect(!!stitchBackoffUntil(db)).toBe(change === "limited");
  }
});

test("sweepFeedback verifies writability before each delivered batch when writable", async () => {
  const db = makeDb();
  for (let i = 1; i <= 5; i++) {
    insertBatch(db, makeBatch(`multi-${i}`, 100 + i, [i]));
  }
  let checks = 0;
  let posts = 0;
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      return Response.json({});
    }
    return Response.json({
      tasks: [1, 2, 3, 4, 5].map((i) => ({
        name: `task-${i}`,
        artifacts: [
          { pullRequest: { url: `https://github.com/franprince/nihongo-renshuu/pull/${i}` } },
        ],
      })),
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-multi", "tok", {
    request,
    verifyWritable: async () => {
      checks++;
      return true;
    },
    now: 5000,
  });

  expect(checks).toBe(6);
  expect(posts).toBe(5);
  expect(db.query("SELECT id FROM feedback WHERE state = 'sent'").all()).toHaveLength(5);
});

test("sweepFeedback post-scan false or 429 skips all batches for that repo without repeating checks", async () => {
  for (const mode of ["false", "429"] as const) {
    const db = makeDb();
    insertBatch(db, makeBatch("r2-b1", 201, [3], "asaichi-coffee"));
    insertBatch(db, makeBatch("r1-b1", 101, [1], "nihongo-renshuu"));
    insertBatch(db, makeBatch("r1-b2", 102, [2], "nihongo-renshuu"));
    const checksByRepo = new Map<string, number>();
    let posts = 0;
    const request = (async (_url: string, init: RequestInit) => {
      if (init.method === "POST") {
        posts++;
        return Response.json({});
      }
      return Response.json({
        tasks: [
          {
            name: "task-1",
            artifacts: [
              { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/1" } },
            ],
          },
          {
            name: "task-2",
            artifacts: [
              { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/2" } },
            ],
          },
          {
            name: "task-3",
            artifacts: [
              { pullRequest: { url: "https://github.com/franprince/asaichi-coffee/pull/3" } },
            ],
          },
        ],
      });
    }) as unknown as typeof fetch;

    await sweepFeedback(db, ["nihongo-renshuu", "asaichi-coffee"], () => "ws-shared", "tok", {
      request,
      verifyWritable: async (repo) => {
        const count = (checksByRepo.get(repo) ?? 0) + 1;
        checksByRepo.set(repo, count);
        if (repo === "nihongo-renshuu" && count === 2) {
          if (mode === "429") throw Object.assign(Error("Stitch 429"), { status: 429 });
          return false;
        }
        return true;
      },
      now: 6000,
    });

    expect(checksByRepo.get("nihongo-renshuu")).toBe(2);
    if (mode === "429") {
      expect(checksByRepo.get("asaichi-coffee")).toBe(1);
      expect(posts).toBe(0);
      expect(db.query("SELECT id FROM feedback").all()).toEqual([]);
      expect(stitchBackoffUntil(db, 6000)).toBeGreaterThan(6000);
    } else {
      expect(checksByRepo.get("asaichi-coffee")).toBe(2);
      expect(posts).toBe(1);
      expect(db.query("SELECT id FROM feedback WHERE state = 'sent'").all()).toEqual([
        { id: "r2-b1" },
      ]);
      expect(stitchBackoffUntil(db, 6000)).toBe(0);
    }
  }
});

test("sweepFeedback still enforces per-batch stopped, workspace, and backoff guards between batches", async () => {
  for (const guard of ["stopped", "workspace", "backoff"] as const) {
    const db = makeDb();
    insertBatch(db, makeBatch("g-1", 11, [1]));
    insertBatch(db, makeBatch("g-2", 12, [2]));
    let checks = 0;
    let posts = 0;
    let isStopped = false;
    let activeWs = "ws-guard";
    const request = (async (_url: string, init: RequestInit) => {
      if (init.method === "POST") {
        posts++;
        if (guard === "stopped") isStopped = true;
        if (guard === "workspace") activeWs = "ws-other";
        if (guard === "backoff") recordStitchBackoff(db, 7000, 60_000);
        return Response.json({});
      }
      return Response.json({
        tasks: [
          {
            name: "task-1",
            artifacts: [
              { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/1" } },
            ],
          },
          {
            name: "task-2",
            artifacts: [
              { pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/2" } },
            ],
          },
        ],
      });
    }) as unknown as typeof fetch;

    await sweepFeedback(db, ["nihongo-renshuu"], () => activeWs, "tok", {
      request,
      stopped: () => isStopped,
      verifyWritable: async () => {
        checks++;
        return true;
      },
      now: 7000,
    });

    expect(checks).toBe(2);
    expect(posts).toBe(1);
    expect(db.query("SELECT id, state FROM feedback").all()).toEqual([
      { id: "g-2", state: "sent" },
    ]);
  }
});

test("sweepFeedback skips remaining batches when the imported branch changes after the first delivery", async () => {
  const db = makeDb();
  insertBatch(db, makeBatch("branch-1", 301, [1]));
  insertBatch(db, makeBatch("branch-2", 302, [2]));
  insertBatch(db, makeBatch("branch-3", 303, [3]));
  let checks = 0;
  let posts = 0;
  let importedBranch = "develop";
  const request = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      importedBranch = "main";
      return Response.json({});
    }
    return Response.json({
      tasks: [1, 2, 3].map((i) => ({
        name: `task-${i}`,
        artifacts: [
          { pullRequest: { url: `https://github.com/franprince/nihongo-renshuu/pull/${i}` } },
        ],
      })),
    });
  }) as unknown as typeof fetch;

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws-branch", "tok", {
    request,
    verifyWritable: async () => {
      checks++;
      return importedBranch === "develop";
    },
    now: 8000,
  });

  expect(posts).toBe(1);
  expect(checks).toBe(3);
  expect(db.query("SELECT id, state FROM feedback").all()).toEqual([
    { id: "branch-3", state: "sent" },
  ]);
});

test("StitchLimitCollector prioritizes the longest 429 deadline and optionally records backoff", () => {
  const empty = new StitchLimitCollector();
  expect(empty.hasError).toBe(false);
  expect(() => empty.throwIfFailed()).not.toThrow();

  const nonLimit = new StitchLimitCollector();
  nonLimit.add(undefined);
  nonLimit.add(Error("second"));
  expect(nonLimit.hasError).toBe(true);
  let caughtUndefined: unknown = "sentinel";
  try {
    nonLimit.throwIfFailed();
  } catch (err) {
    caughtUndefined = err;
  }
  expect(caughtUndefined).toBeUndefined();

  const db = makeDb();
  const t0 = 1_700_000_000_000;
  const err500 = Error("Stitch 500");
  const errShort = Object.assign(Error("Stitch 429 short"), {
    status: 429,
    retryAfterMs: 30_000,
    receivedAt: t0,
  });
  const errLong = Object.assign(Error("Stitch 429 long"), {
    status: 429,
    retryAfterMs: 120_000,
    receivedAt: t0 + 10,
  });
  const errDefault = Object.assign(Error("Stitch 429 default"), {
    status: 429,
    receivedAt: t0,
  });

  const withDb = new StitchLimitCollector(db);
  expect(withDb.add(err500, t0)).toBe(false);
  expect(withDb.add(errShort, t0)).toBe(true);
  expect(stitchBackoffUntil(db, t0)).toBe(t0 + 30_000);
  expect(withDb.add(errLong, t0)).toBe(true);
  expect(stitchBackoffUntil(db, t0)).toBe(t0 + 10 + 120_000);
  expect(() => withDb.throwIfFailed()).toThrow(errLong);

  const withoutDb = new StitchLimitCollector();
  withoutDb.addSettled(
    [
      { status: "fulfilled", value: true },
      { status: "rejected", reason: errLong },
      { status: "rejected", reason: errDefault },
    ],
    t0,
  );
  // Missing retryAfterMs falls back to DEFAULT_STITCH_BACKOFF_MS (300_000 > 120_010).
  expect(() => withoutDb.throwIfFailed()).toThrow(errDefault);
});
