import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  FEEDBACK_BASE_BACKOFF_MS,
  FEEDBACK_MAX_ATTEMPTS,
  FEEDBACK_MAX_PAGES,
  feedback,
  initFeedbackTable,
  sweepFeedback,
} from "./stitch";
import type { Batch } from "./worker";

const sha = "a".repeat(40);

function makeDb() {
  const db = new Database(":memory:");
  db.run(
    "CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)",
  );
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
    db.run(
      "INSERT INTO feedback(id, state, attempts, next_retry) VALUES(?, 'sent', 0, 0)",
      [b.id],
    );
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
  const mock = (async (url: string, options: any) => {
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

  await sweepFeedback(
    db,
    ["nihongo-renshuu", "asaichi-coffee"],
    () => "shared-ws",
    "tok",
    { request: mock },
  );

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
    .query<{ state: string }, [string]>(
      "SELECT state FROM feedback WHERE id=?",
    )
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
    .query<{ id: string; state: string }, []>(
      "SELECT id, state FROM feedback ORDER BY id",
    )
    .all();
  expect(rows).toEqual([
    { id: "new-batch", state: "sent" },
    { id: "old-sending", state: "sending" },
    { id: "old-sent", state: "sent" },
    { id: "old-unknown", state: "unknown" },
  ]);
});

test("401/403/429 clear lock for retry while 500 and network errors never double-post", async () => {
  const db = makeDb();
  for (const status of [401, 403, 429]) {
    insertBatch(db, makeBatch("retry-" + status, status, [status]));
  }
  insertBatch(db, makeBatch("err-500", 500, [500]));
  insertBatch(db, makeBatch("err-net", 501, [501]));

  const postCounts = new Map<string, number>();
  let failRetryables = true;
  const mock = (async (_url: string, options: any) => {
    if (options?.method === "POST") {
      const id = JSON.parse(options.body).annotations.batch as string;
      postCounts.set(id, (postCounts.get(id) ?? 0) + 1);
      if (id === "err-500") return new Response("fail", { status: 500 });
      if (id === "err-net") throw Error("network timeout");
      if (failRetryables && id.startsWith("retry-")) {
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

  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
  });

  // 401/403/429 locks deleted; 500 -> unknown; network error -> sending
  expect(
    db.query("SELECT state FROM feedback WHERE id=?").get("retry-401"),
  ).toBeNull();
  expect(
    db.query("SELECT state FROM feedback WHERE id=?").get("retry-403"),
  ).toBeNull();
  expect(
    db.query("SELECT state FROM feedback WHERE id=?").get("retry-429"),
  ).toBeNull();
  expect(
    (db.query("SELECT state FROM feedback WHERE id=?").get("err-500") as any)
      .state,
  ).toBe("unknown");
  expect(
    (db.query("SELECT state FROM feedback WHERE id=?").get("err-net") as any)
      .state,
  ).toBe("sending");

  // Second sweep: 401/403/429 succeed; err-500 and err-net are NEVER re-posted
  failRetryables = false;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", {
    request: mock,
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

  const mock = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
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

test("single-batch feedback() respects backoff and PR alias matching", async () => {
  const db = new Database(":memory:");
  const b = makeBatch("brave-1", 18, [11], "brave-video-downloader");
  let gets = 0;
  const mockMiss = (async () => {
    gets++;
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  const t0 = 5_000_000;
  await expect(
    feedback(db, b, "ws", "AQ.key", mockMiss, () => false, t0),
  ).rejects.toThrow("No matching Stitch task");
  expect(gets).toBe(1);

  // Backed off -> no-op without throwing or calling API
  await feedback(db, b, "ws", "AQ.key", mockMiss, () => false, t0 + 1000);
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

  await feedback(
    db,
    b,
    "ws",
    "AQ.key",
    mockHit,
    () => false,
    t0 + FEEDBACK_BASE_BACKOFF_MS,
  );
  expect(postedHeaders["x-goog-api-key"]).toBe("AQ.key");
  const data = JSON.parse(postedBody.data);
  expect(data.sources).toEqual([
    "https://github.com/franprince/video-downloader-plugin/pull/11",
  ]);
  expect(data.integration).toBe(
    "https://github.com/franprince/video-downloader-plugin/pull/18",
  );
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
        artifacts: [{ pullRequest: { url: "https://github.com/franprince/nihongo-renshuu/pull/" + pr } }],
      })),
    });
  }) as unknown as typeof fetch;
  await sweepFeedback(db, ["nihongo-renshuu"], () => "ws", "tok", { request });
  expect(pages).toBe(2);
  expect(delivered).toEqual(["complete"]);
  expect(db.query("SELECT id FROM feedback").all()).toEqual([{ id: "complete" }]);
});
