import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, type Pull, Queue } from "./queue";
import { createQueueServerHandler, matchesIfNoneMatch, QueueSnapshotCache } from "./queue-cache";
import { dispatch, fireRoutine } from "./routine";

const repo = "nihongo-renshuu";
const sha = "a".repeat(40);
const p: Pull = {
  number: 1,
  title: "test",
  created_at: "2026-12-17",
  draft: false,
  base: { ref: "develop" },
  head: { sha, ref: "stitch/a", repo: { full_name: "franprince/" + repo } },
};

test("pagination ignores forks, other targets and non-Stitch branches", async () => {
  const rows = await collect(repo, async (n) =>
    n === 1
      ? Array(100).fill({ ...p, head: { ...p.head, repo: null } })
      : [p, { ...p, base: { ref: "main" } }, { ...p, head: { ...p.head, ref: "fix/x" } }],
  );
  expect(rows).toEqual([p]);
});
test("resync, changed SHA and closed PR", () => {
  const q = new Queue();
  q.replace(repo, [p]);
  q.replace(repo, [p]);
  expect(q.list()).toHaveLength(1);
  q.replace(repo, [{ ...p, head: { ...p.head, sha: "b".repeat(40) } }]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
  q.replace(repo, []);
  expect(q.list()).toHaveLength(0);
});
test("draft is held", () => {
  const q = new Queue();
  q.replace(repo, [{ ...p, draft: true }]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
});
test("one session across repos, including after closing the active PR", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  q.replace("spoty-stats", [p]);
  const mock = (async () =>
    Response.json({ claude_code_session_id: "session_123" })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).toBe("session_123");
  q.replace(repo, []);
  expect(() => q.claim("spoty-stats", 1, sha)).toThrow();
  q.finish(repo, 1, sha, "done");
  q.replace(repo, [p]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
  q.claim("spoty-stats", 1, sha);
});
test("ambiguous delivery blocks duplicate review", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const mock = (async () => {
    throw Error("timeout");
  }) as unknown as typeof fetch;
  await expect(dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).rejects.toThrow();
  q.replace(repo, [p]);
  expect(q.list()[0].state).toBe("unknown");
  expect(() => q.claim(repo, 1, sha)).toThrow();
});

test("accepts Claude cloud cse IDs and records the run", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const mock = (async () =>
    Response.json({
      type: "routine_fire",
      claude_code_session_id: "cse_123",
      claude_code_session_url: "https://claude.ai/code/cse_123",
    })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).toBe("cse_123");
  expect(q.list()[0]).toMatchObject({ state: "running", session: "cse_123" });
});

test("fireRoutine sends Anthropic beta headers and validates hyphenated IDs", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const mock = (async (url: string, init?: RequestInit) => {
    seenUrl = url;
    seenInit = init;
    return Response.json({ claude_code_session_id: "cse_abc-123" });
  }) as unknown as typeof fetch;

  expect(await fireRoutine("trig_my-routine", "tok", '{"ok":true}', mock)).toBe("cse_abc-123");
  expect(seenUrl).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_my-routine/fire");
  expect(seenInit?.method).toBe("POST");
  expect(seenInit?.redirect).toBe("error");
  expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(seenInit?.headers);
  expect(headers.get("Authorization")).toBe("Bearer tok");
  expect(headers.get("anthropic-version")).toBe("2023-06-01");
  expect(headers.get("anthropic-beta")).toBe("experimental-cc-routine-2026-04-01");
  expect(headers.get("content-type")).toBe("application/json");
  expect(seenInit?.body).toBe(JSON.stringify({ text: '{"ok":true}' }));
});

test("fireRoutine returns undefined on missing or invalid session ID and throws on HTTP error", async () => {
  const missing = (async () => Response.json({ type: "routine_fire" })) as unknown as typeof fetch;
  expect(await fireRoutine("trig_my-routine", "tok", "payload", missing)).toBeUndefined();

  const invalid = (async () =>
    Response.json({ claude_code_session_id: "bad_123" })) as unknown as typeof fetch;
  expect(await fireRoutine("trig_my-routine", "tok", "payload", invalid)).toBeUndefined();

  const failing = (async () => new Response("fail", { status: 502 })) as unknown as typeof fetch;
  await expect(fireRoutine("trig_my-routine", "tok", "payload", failing)).rejects.toThrow(
    "Routine HTTP 502",
  );
});

test("dispatch accepts hyphenated trigger and session IDs, rejects bad credentials before claim, and marks missing session unknown", async () => {
  const q = new Queue();
  q.replace(repo, [p]);

  let called = false;
  const unexpected = (async () => {
    called = true;
    return Response.json({ claude_code_session_id: "session_1" });
  }) as unknown as typeof fetch;
  await expect(dispatch(q, repo, 1, sha, "bad_id", "tok", unexpected)).rejects.toThrow(
    "Missing routine credentials",
  );
  expect(called).toBe(false);
  expect(q.list()[0].state).toBe("queued");

  const hyphenMock = (async () =>
    Response.json({
      claude_code_session_id: "session_run-42",
    })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_sonnet-v2", "tok", hyphenMock)).toBe(
    "session_run-42",
  );
  expect(q.list()[0]).toMatchObject({
    state: "running",
    session: "session_run-42",
  });

  const q2 = new Queue();
  q2.replace(repo, [p]);
  const missingMock = (async () => Response.json({})) as unknown as typeof fetch;
  await expect(dispatch(q2, repo, 1, sha, "trig_sonnet-v2", "tok", missingMock)).rejects.toThrow(
    "Missing session ID",
  );
  expect(q2.list()[0].state).toBe("unknown");
});

test("malformed session fields cannot copy response data or credentials into logs", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const session of [{ token: "fake-secret" }, "Bearer fake-secret", "fake-secret"]) {
      const request = Object.assign(
        async () =>
          Response.json(
            { claude_code_session_id: session },
            { headers: { "request-id": "req_123" } },
          ),
        { preconnect: fetch.preconnect },
      );
      expect(await fireRoutine("trig_test", "fake-secret", "test", request)).toBeUndefined();
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fake-secret");
    expect(JSON.stringify(warn.mock.calls)).toContain("req_123");
  } finally {
    warn.mockRestore();
  }
});

function dispatchWithStatus(status: number) {
  const q = new Queue();
  q.replace(repo, [p]);
  const request = Object.assign(async () => new Response("{}", { status }), {
    preconnect: fetch.preconnect,
  });
  return { q, result: dispatch(q, repo, 1, sha, "trig_test", "mock", request) };
}

test("rejected dispatch frees the queue and can be retried", async () => {
  for (const status of [400, 401, 403, 404, 429]) {
    const { q, result } = dispatchWithStatus(status);
    await expect(result).rejects.toThrow("Routine HTTP " + status);
    expect(q.list()[0].state).toBe("queued");
    q.claim(repo, 1, sha);
  }
});

test("server errors and malformed success stay unknown", async () => {
  for (const status of [200, 500, 503]) {
    const { q, result } = dispatchWithStatus(status);
    await expect(result).rejects.toThrow();
    expect(q.list()[0].state).toBe("unknown");
  }
});

test("freshness requires a recent sync of every repo", () => {
  const q = new Queue();
  q.replace(repo, []);
  expect(q.fresh([repo, "spoty-stats"], 1000)).toBe(false);
  q.replace("spoty-stats", []);
  expect(q.fresh([repo, "spoty-stats"], 1000)).toBe(true);
  expect(q.fresh([repo, "spoty-stats"], 1000, Date.now() + 5000)).toBe(false);
});

function explainPlan(db: Database, sql: string, ...params: (string | number)[]) {
  const stmt = db.prepare<{ detail: string }, (string | number)[]>("EXPLAIN QUERY PLAN " + sql);
  try {
    return stmt.all(...params).map((r) => r.detail);
  } finally {
    stmt.finalize();
  }
}

test("active queue list and in-flight claim checks use partial indexes without full history scans", () => {
  const q = new Queue();
  const insertDone = q.db.prepare(
    `INSERT INTO jobs(repo,num,sha,title,created,draft,active,state,session)
     VALUES(?,?,?,?,?,0,0,'done',?)`,
  );
  q.db.transaction(() => {
    for (let i = 0; i < 5000; i++) {
      const r = i % 2 === 0 ? repo : "spoty-stats";
      insertDone.run(
        r,
        i + 1,
        i.toString(16).padStart(40, "0"),
        "completed " + i,
        "2026-01-01T00:00:00Z",
        "session_" + i,
      );
    }
  })();

  const activeA: Pull = {
    ...p,
    number: 10001,
    title: "second",
    created_at: "2026-12-18T10:00:00Z",
    head: { ...p.head, sha: "b".repeat(40) },
  };
  const activeB: Pull = {
    ...p,
    number: 10002,
    title: "first",
    created_at: "2026-12-17T10:00:00Z",
    head: { ...p.head, sha: "c".repeat(40) },
  };
  const draftPull: Pull = {
    ...p,
    number: 10003,
    title: "draft",
    draft: true,
    created_at: "2026-12-16T10:00:00Z",
    head: { ...p.head, sha: "d".repeat(40) },
  };
  q.replace(repo, [activeA, activeB, draftPull]);

  const listPlan = explainPlan(
    q.db,
    `SELECT * FROM jobs WHERE active=1 OR state IN ('starting','running','unknown')
     ORDER BY created,repo,num`,
  ).join(" | ");
  expect(listPlan).toContain("USING INDEX idx_jobs_active_queue");
  expect(listPlan).not.toMatch(/\bSCAN jobs\b(?!\s+USING\s+INDEX\s+idx_jobs_active_queue)/);
  expect(listPlan).not.toContain("TEMP B-TREE");

  const claimPlan = explainPlan(
    q.db,
    `UPDATE jobs SET state='starting'
     WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='queued'
     AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('starting','running','unknown'))`,
    repo,
    activeB.number,
    activeB.head.sha,
  ).join(" | ");
  expect(claimPlan).toContain("USING COVERING INDEX idx_jobs_in_flight");
  expect(claimPlan).not.toMatch(/\bSCAN jobs\b/);

  const replacePlan = explainPlan(
    q.db,
    "UPDATE jobs SET active=0 WHERE repo=? AND active=1",
    repo,
  ).join(" | ");
  expect(replacePlan).toContain("USING INDEX idx_jobs_repo_active");
  expect(replacePlan).not.toMatch(/\bSCAN jobs\b/);

  const deactivated = q.db.run("UPDATE jobs SET active=0 WHERE repo=? AND active=1", [repo]);
  expect(deactivated.changes).toBe(3);
  q.replace(repo, [activeA, activeB, draftPull]);

  expect(q.list()).toEqual([
    {
      repo,
      num: 10003,
      sha: "d".repeat(40),
      title: "draft",
      created: "2026-12-16T10:00:00Z",
      draft: 1,
      active: 1,
      state: "queued",
      session: null,
    },
    {
      repo,
      num: 10002,
      sha: "c".repeat(40),
      title: "first",
      created: "2026-12-17T10:00:00Z",
      draft: 0,
      active: 1,
      state: "queued",
      session: null,
    },
    {
      repo,
      num: 10001,
      sha: "b".repeat(40),
      title: "second",
      created: "2026-12-18T10:00:00Z",
      draft: 0,
      active: 1,
      state: "queued",
      session: null,
    },
  ]);

  expect(() => q.claim(repo, draftPull.number, draftPull.head.sha)).toThrow();
  q.claim(repo, activeB.number, activeB.head.sha);
  expect(() => q.claim(repo, activeA.number, activeA.head.sha)).toThrow();
  q.finish(repo, activeB.number, activeB.head.sha, "done", "session_live");
  expect(() => q.claim(repo, activeB.number, activeB.head.sha)).toThrow();
  q.claim(repo, activeA.number, activeA.head.sha);
});

test("replace only updates active rows for the synced repo when historical inactive rows exist", () => {
  const q = new Queue();
  const totalChanges = () =>
    q.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
  const insertDone = q.db.prepare(
    `INSERT INTO jobs(repo,num,sha,title,created,draft,active,state,session)
     VALUES(?,?,?,?,?,0,0,'done',?)`,
  );
  q.db.transaction(() => {
    for (let i = 0; i < 5000; i++) {
      const r = i % 2 === 0 ? repo : "spoty-stats";
      insertDone.run(
        r,
        i + 1,
        i.toString(16).padStart(40, "0"),
        "completed " + i,
        "2026-01-01T00:00:00Z",
        "session_" + i,
      );
    }
  })();

  const activeA: Pull = {
    ...p,
    number: 10001,
    title: "active-a",
    created_at: "2026-12-17T10:00:00Z",
    head: { ...p.head, sha: "b".repeat(40) },
  };
  const activeB: Pull = {
    ...p,
    number: 10002,
    title: "active-b",
    created_at: "2026-12-18T10:00:00Z",
    head: { ...p.head, sha: "c".repeat(40) },
  };
  const activeC: Pull = {
    ...p,
    number: 10003,
    title: "active-c",
    created_at: "2026-12-19T10:00:00Z",
    head: { ...p.head, sha: "d".repeat(40) },
  };
  const otherRepoPull: Pull = {
    ...p,
    number: 20001,
    title: "other-repo",
    created_at: "2026-12-16T10:00:00Z",
    head: {
      sha: "e".repeat(40),
      ref: "stitch/other",
      repo: { full_name: "franprince/spoty-stats" },
    },
  };

  q.replace("spoty-stats", [otherRepoPull]);
  q.replace(repo, [activeA, activeB]);

  const beforeUpdate = totalChanges();
  q.replace(repo, [activeA, activeC]);
  const afterUpdate = totalChanges();
  // 2 previously active rows deactivated + 2 upserted rows + 1 syncs row = 5.
  expect(afterUpdate - beforeUpdate).toBe(2 + 2 + 1);
  expect(q.list().map((j) => `${j.repo}#${j.num}`)).toEqual([
    "spoty-stats#20001",
    `${repo}#10001`,
    `${repo}#10003`,
  ]);

  const beforeClear = totalChanges();
  q.replace(repo, []);
  const afterClear = totalChanges();
  // 2 previously active rows deactivated + 0 upserted rows + 1 syncs row = 3.
  expect(afterClear - beforeClear).toBe(2 + 0 + 1);
  expect(q.list().map((j) => `${j.repo}#${j.num}`)).toEqual(["spoty-stats#20001"]);
});

test("startup upgrades an existing persistent queue store automatically and idempotently", () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-queue-upgrade-"));
  const dbPath = join(dir, "queue.sqlite");
  const doneSha = "e".repeat(40);
  const queuedSha = "f".repeat(40);
  const runningSha = "1".repeat(40);
  try {
    // Create a legacy persistent queue database without the partial indexes.
    const legacy = new Database(dbPath);
    legacy.run(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE jobs(
        repo TEXT, num INTEGER, sha TEXT, title TEXT, created TEXT,
        draft INTEGER, active INTEGER, state TEXT DEFAULT 'queued', session TEXT,
        PRIMARY KEY(repo,num,sha)
      );
      CREATE TABLE syncs(repo TEXT PRIMARY KEY, synced TEXT);
    `);
    legacy.run(
      `INSERT INTO jobs(repo,num,sha,title,created,draft,active,state,session) VALUES
        (?, 1, ?, 'historical done', '2026-01-01T00:00:00Z', 0, 0, 'done', 'session_old'),
        (?, 2, ?, 'queued active', '2026-12-19T00:00:00Z', 0, 1, 'queued', NULL),
        (?, 3, ?, 'inactive running', '2026-12-18T00:00:00Z', 0, 0, 'running', 'session_run')`,
      [repo, doneSha, repo, queuedSha, "spoty-stats", runningSha],
    );
    legacy.close();

    // First startup applies indexes automatically without losing historical rows.
    const q1 = new Queue(dbPath);
    const indexes = q1.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jobs'",
      )
      .all()
      .map((r) => r.name);
    expect(indexes).toContain("idx_jobs_active_queue");
    expect(indexes).toContain("idx_jobs_in_flight");
    expect(indexes).toContain("idx_jobs_repo_active");

    expect(q1.list().map((j) => `${j.repo}#${j.num}:${j.state}`)).toEqual([
      "spoty-stats#3:running",
      `${repo}#2:queued`,
    ]);
    // Historical completed row is still present and blocks duplicate dispatch.
    const total = q1.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM jobs").get();
    expect(total?.n).toBe(3);
    expect(() => q1.claim(repo, 1, doneSha)).toThrow();
    // Existing inactive running job still blocks claiming the queued job.
    expect(() => q1.claim(repo, 2, queuedSha)).toThrow();
    q1.db.close();

    // Repeated startups against the same persistent store succeed cleanly.
    const q2 = new Queue(dbPath);
    const q3 = new Queue(dbPath);
    expect(q2.list().map((j) => j.num)).toEqual([3, 2]);
    expect(q3.list().map((j) => j.num)).toEqual([3, 2]);

    const listPlan = explainPlan(
      q3.db,
      `SELECT * FROM jobs WHERE active=1 OR state IN ('starting','running','unknown')
       ORDER BY created,repo,num`,
    ).join(" | ");
    expect(listPlan).toContain("USING INDEX idx_jobs_active_queue");
    expect(listPlan).not.toContain("TEMP B-TREE");

    const replacePlan = explainPlan(
      q3.db,
      "UPDATE jobs SET active=0 WHERE repo=? AND active=1",
      repo,
    ).join(" | ");
    expect(replacePlan).toContain("USING INDEX idx_jobs_repo_active");
    expect(replacePlan).not.toMatch(/\bSCAN jobs\b/);

    q2.db.close();
    q3.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queue feed returns 200 with ETag and private no-cache, and serves 304 without re-reading jobs", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const listSpy = spyOn(q, "list");
  const handle = createQueueServerHandler({
    q,
    repos: [repo],
    pollMs: 900_000,
    isHealthy: () => true,
  });

  // First unconditional request populates the cache and returns HTTP 200.
  const first = handle(new Request("http://127.0.0.1/queue"));
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("private, no-cache");
  expect(first.headers.get("content-type")).toBe("application/json; charset=utf-8");
  const etag = first.headers.get("etag");
  expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]{24}"$/);
  expect(listSpy).toHaveBeenCalledTimes(1);

  const firstBody = (await first.json()) as {
    syncs: { repo: string; synced: string }[];
    jobs: unknown[];
  };
  expect(firstBody.syncs).toHaveLength(1);
  expect(firstBody.jobs).toHaveLength(1);

  // Repeat unconditional request reuses cached snapshot without re-reading jobs.
  const second = handle(new Request("http://127.0.0.1/queue"));
  expect(second.status).toBe(200);
  expect(second.headers.get("etag")).toBe(etag);
  expect(second.headers.get("cache-control")).toBe("private, no-cache");
  expect(await second.json()).toEqual(firstBody);
  expect(listSpy).toHaveBeenCalledTimes(1);

  // Conditional request with matching ETag returns 304 with empty body and zero DB reads.
  const third = handle(
    new Request("http://127.0.0.1/queue", { headers: { "If-None-Match": etag! } }),
  );
  expect(third.status).toBe(304);
  expect(third.headers.get("etag")).toBe(etag);
  expect(third.headers.get("cache-control")).toBe("private, no-cache");
  expect(await third.text()).toBe("");
  expect(listSpy).toHaveBeenCalledTimes(1);

  // Strong form, comma-separated list, and wildcard all match per RFC 9110 weak comparison.
  const strongEtag = etag!.replace(/^W\//, "");
  for (const header of [strongEtag, `"other", ${etag}, "another"`, "*"]) {
    const res = handle(
      new Request("http://127.0.0.1/queue", { headers: { "If-None-Match": header } }),
    );
    expect(res.status).toBe(304);
    expect(await res.text()).toBe("");
  }
  expect(listSpy).toHaveBeenCalledTimes(1);

  // Non-matching If-None-Match returns 200 with cached body and still avoids re-reading jobs.
  const mismatch = handle(
    new Request("http://127.0.0.1/queue", { headers: { "If-None-Match": 'W/"stale-tag"' } }),
  );
  expect(mismatch.status).toBe(200);
  expect(await mismatch.json()).toEqual(firstBody);
  expect(listSpy).toHaveBeenCalledTimes(1);

  // HEAD requests support conditional 304 and unconditional 200 with empty body.
  const headHit = handle(
    new Request("http://127.0.0.1/queue", { method: "HEAD", headers: { "If-None-Match": etag! } }),
  );
  expect(headHit.status).toBe(304);
  expect(await headHit.text()).toBe("");
  const headMiss = handle(new Request("http://127.0.0.1/queue", { method: "HEAD" }));
  expect(headMiss.status).toBe(200);
  expect(headMiss.headers.get("etag")).toBe(etag);
  expect(await headMiss.text()).toBe("");
  expect(listSpy).toHaveBeenCalledTimes(1);

  expect(matchesIfNoneMatch(null, etag!)).toBe(false);
  listSpy.mockRestore();
});

test("idle sync refreshes sync timestamps while preserving ETag and returning 304", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const handle = createQueueServerHandler({
    q,
    repos: [repo],
    pollMs: 900_000,
    isHealthy: () => true,
  });

  const initial = handle(new Request("http://127.0.0.1/queue"));
  const initialEtag = initial.headers.get("etag")!;
  const initialPayload = (await initial.json()) as {
    syncs: { repo: string; synced: string }[];
    jobs: unknown[];
  };

  // Simulate a later 15-minute scheduled sync with identical PR jobs and a newer timestamp.
  q.replace(repo, [p]);
  q.db.run("UPDATE syncs SET synced = ? WHERE repo = ?", ["2099-01-01T00:00:00.000Z", repo]);

  // Conditional poll still gets 304 with the exact same ETag.
  const conditional = handle(
    new Request("http://127.0.0.1/queue", { headers: { "If-None-Match": initialEtag } }),
  );
  expect(conditional.status).toBe(304);
  expect(conditional.headers.get("etag")).toBe(initialEtag);
  expect(conditional.headers.get("cache-control")).toBe("private, no-cache");
  expect(await conditional.text()).toBe("");

  // Unconditional poll reflects the updated sync timestamp while keeping the same ETag.
  const fresh = handle(new Request("http://127.0.0.1/queue"));
  expect(fresh.status).toBe(200);
  expect(fresh.headers.get("etag")).toBe(initialEtag);
  const freshPayload = (await fresh.json()) as {
    syncs: { repo: string; synced: string }[];
    jobs: unknown[];
  };
  expect(freshPayload.syncs[0].synced).toBe("2099-01-01T00:00:00.000Z");
  expect(freshPayload.syncs[0].synced).not.toBe(initialPayload.syncs[0].synced);
  expect(freshPayload.jobs).toEqual(initialPayload.jobs);
});

test("snapshot rebuild reads jobs and syncs inside a single SQLite transaction", () => {
  const q = new Queue();
  q.replace(repo, [p]);
  let inTransactionDuringList = false;
  const origList = q.list.bind(q);
  const listSpy = spyOn(q, "list").mockImplementation(() => {
    inTransactionDuringList = q.db.inTransaction;
    return origList();
  });

  const cache = new QueueSnapshotCache(q);
  cache.get();
  expect(inTransactionDuringList).toBe(true);
  expect(q.db.inTransaction).toBe(false);
  listSpy.mockRestore();
});

test("cross-process file-backed mutations invalidate the queue cache and emit fresh ETags over HTTP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-queue-cache-"));
  const dbPath = join(dir, "queue.sqlite");
  const serverQueue = new Queue(dbPath);
  const externalQueue = new Queue(dbPath);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createQueueServerHandler({
      q: serverQueue,
      repos: [repo],
      pollMs: 900_000,
      isHealthy: () => true,
    }),
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    serverQueue.replace(repo, [p]);

    // 1. Initial fetch returns 200 with ETag and private revalidation Cache-Control.
    const r1 = await fetch(`${baseUrl}/queue`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("private, no-cache");
    const etag1 = r1.headers.get("etag")!;
    expect(etag1).toMatch(/^W\/"[A-Za-z0-9_-]{24}"$/);
    const body1 = (await r1.json()) as { jobs: { state: string; session: string | null }[] };
    expect(body1.jobs).toHaveLength(1);
    expect(body1.jobs[0].state).toBe("queued");

    // 2. Repeat conditional poll gets 304 Not Modified.
    const r2 = await fetch(`${baseUrl}/queue`, { headers: { "If-None-Match": etag1 } });
    expect(r2.status).toBe(304);
    expect(r2.headers.get("etag")).toBe(etag1);
    expect(await r2.text()).toBe("");

    // 3. External connection idle sync updates sync timestamp only -> ETag stays identical (304).
    externalQueue.replace(repo, [p]);
    externalQueue.db.run("UPDATE syncs SET synced = ? WHERE repo = ?", [
      "2099-06-01T00:00:00.000Z",
      repo,
    ]);
    const r3 = await fetch(`${baseUrl}/queue`, { headers: { "If-None-Match": etag1 } });
    expect(r3.status).toBe(304);
    expect(r3.headers.get("etag")).toBe(etag1);

    // 4. External connection claims the job -> cache invalidates via PRAGMA data_version -> 200 + new ETag.
    externalQueue.claim(repo, 1, sha);
    const r4 = await fetch(`${baseUrl}/queue`, { headers: { "If-None-Match": etag1 } });
    expect(r4.status).toBe(200);
    const etag2 = r4.headers.get("etag")!;
    expect(etag2).not.toBe(etag1);
    const body4 = (await r4.json()) as { jobs: { state: string; session: string | null }[] };
    expect(body4.jobs[0].state).toBe("starting");

    // 5. External CLI subprocess finishes the job (`review --done`) -> cache invalidates -> 200 + new ETag.
    const proc = Bun.spawn([process.execPath, "src/main.ts", "review", repo, "1", sha, "--done"], {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);

    const r5 = await fetch(`${baseUrl}/queue`, { headers: { "If-None-Match": etag2 } });
    expect(r5.status).toBe(200);
    const etag3 = r5.headers.get("etag")!;
    expect(etag3).not.toBe(etag2);
    const body5 = (await r5.json()) as { jobs: { state: string }[] };
    expect(body5.jobs[0].state).toBe("done");

    // 6. External connection removes the PR (empty active set) -> cache invalidates -> 200 + new ETag.
    externalQueue.replace(repo, []);
    const r6 = await fetch(`${baseUrl}/queue`, { headers: { "If-None-Match": etag3 } });
    expect(r6.status).toBe(200);
    const etag4 = r6.headers.get("etag")!;
    expect(etag4).not.toBe(etag3);
    const body6 = (await r6.json()) as { jobs: unknown[] };
    expect(body6.jobs).toHaveLength(0);

    // 7. Subsequent conditional poll with new ETag returns 304 again.
    const r7 = await fetch(`${baseUrl}/queue`, { headers: { "If-None-Match": etag4 } });
    expect(r7.status).toBe(304);
    expect(r7.headers.get("etag")).toBe(etag4);
  } finally {
    server.stop(true);
    externalQueue.db.close();
    serverQueue.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
