import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, openDatabase, type Pull, Queue, SQLITE_BUSY_TIMEOUT_MS } from "./queue";
import { loopBudget } from "./review/loop-budget";
import * as routine from "./review/routine";

const { dispatch, fireRoutine } = routine;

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

  expect(
    await fireRoutine(loopBudget(new Database()), "trig_my-routine", "tok", '{"ok":true}', mock),
  ).toBe("cse_abc-123");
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
  expect(
    await fireRoutine(loopBudget(new Database()), "trig_my-routine", "tok", "payload", missing),
  ).toBeUndefined();

  const invalid = (async () =>
    Response.json({ claude_code_session_id: "bad_123" })) as unknown as typeof fetch;
  expect(
    await fireRoutine(loopBudget(new Database()), "trig_my-routine", "tok", "payload", invalid),
  ).toBeUndefined();

  const failing = (async () => new Response("fail", { status: 502 })) as unknown as typeof fetch;
  await expect(
    fireRoutine(loopBudget(new Database()), "trig_my-routine", "tok", "payload", failing),
  ).rejects.toThrow("Routine HTTP 502");
});

test("fireRoutine checks AbortSignal before sending and lets an in-flight POST finish", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let preCalls = 0;
  const neverCalled = (async () => {
    preCalls++;
    return Response.json({ claude_code_session_id: "cse_never" });
  }) as unknown as typeof fetch;
  await expect(
    fireRoutine(
      loopBudget(new Database()),
      "trig_my-routine",
      "tok",
      "payload",
      neverCalled,
      preAborted.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(preCalls).toBe(0);

  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  let finishRequest!: (response: Response) => void;
  const inFlight = ((_url: string, init?: RequestInit) => {
    seenSignal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      finishRequest = resolve;
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const pending = fireRoutine(
    loopBudget(new Database()),
    "trig_my-routine",
    "tok",
    "payload",
    inFlight,
    controller.signal,
  );
  await Bun.sleep(0);
  expect(seenSignal).toBeInstanceOf(AbortSignal);
  expect(seenSignal?.aborted).toBeFalse();
  controller.abort();
  expect(seenSignal?.aborted).toBeFalse();
  finishRequest(Response.json({ claude_code_session_id: "cse_saved-1" }));
  expect(await pending).toBe("cse_saved-1");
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
      expect(
        await fireRoutine(loopBudget(new Database()), "trig_test", "fake-secret", "test", request),
      ).toBeUndefined();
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

test("claim enforces configurable global concurrency cap across repos using covering index", () => {
  const q = new Queue();
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const sha3 = "3".repeat(40);
  q.replace(repo, [
    { ...p, number: 1, head: { ...p.head, sha: sha1 } },
    { ...p, number: 2, head: { ...p.head, sha: sha2 } },
  ]);
  q.replace("spoty-stats", [
    {
      ...p,
      number: 3,
      head: { sha: sha3, ref: "stitch/c", repo: { full_name: "franprince/spoty-stats" } },
    },
  ]);

  const plan = explainPlan(
    q.db,
    `UPDATE jobs SET state='starting'
     WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state='queued'
     AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('starting','running','unknown') AND state='unknown')
     AND (SELECT COUNT(*) FROM jobs WHERE state IN ('starting','running','unknown')) < ?`,
    repo,
    1,
    sha1,
    2,
  ).join(" | ");
  expect(plan).toContain("USING COVERING INDEX idx_jobs_in_flight");
  expect(plan).not.toMatch(/\bSCAN jobs\b/);

  q.claim(repo, 1, sha1, 2);
  q.claim("spoty-stats", 3, sha3, 2);
  expect(q.inFlightCount()).toBe(2);
  expect(() => q.claim(repo, 2, sha2, 2)).toThrow("Busy, draft, stale or already dispatched");

  q.finish(repo, 1, sha1, "done");
  expect(q.inFlightCount()).toBe(1);
  q.claim(repo, 2, sha2, 2);
  expect(q.inFlightCount()).toBe(2);
});

test("unknown dispatch outcome blocks other PRs globally even when maxConcurrent > 1 until manually resolved", async () => {
  const q = new Queue();
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const pr1: Pull = { ...p, number: 1, head: { ...p.head, sha: sha1 } };
  const pr2: Pull = { ...p, number: 2, head: { ...p.head, sha: sha2 } };
  q.replace(repo, [pr1, pr2]);

  const timeoutFetch = (async () => {
    throw Error("timeout");
  }) as unknown as typeof fetch;
  await expect(dispatch(q, repo, 1, sha1, "trig_test", "mock", timeoutFetch, 2)).rejects.toThrow(
    "timeout",
  );
  expect(q.list().find((j) => j.num === 1)?.state).toBe("unknown");
  expect(q.list().find((j) => j.num === 2)?.state).toBe("queued");

  let secondFetchCalls = 0;
  const okFetch = (async () => {
    secondFetchCalls++;
    return Response.json({ claude_code_session_id: "session_pr2" });
  }) as unknown as typeof fetch;

  // With maxConcurrent = 2, the second PR must still be blocked while the first is unknown.
  expect(() => q.claim(repo, 2, sha2, 2)).toThrow("Busy, draft, stale or already dispatched");
  await expect(dispatch(q, repo, 2, sha2, "trig_test", "mock", okFetch, 2)).rejects.toThrow(
    "Busy, draft, stale or already dispatched",
  );
  expect(secondFetchCalls).toBe(0);
  expect(q.list().find((j) => j.num === 2)?.state).toBe("queued");

  // Manual resolution of PR #1 lifts the global block so PR #2 can be dispatched.
  q.finish(repo, 1, sha1, "done");
  expect(await dispatch(q, repo, 2, sha2, "trig_test", "mock", okFetch, 2)).toBe("session_pr2");
  expect(secondFetchCalls).toBe(1);
  expect(q.list().find((j) => j.num === 2)).toMatchObject({
    state: "running",
    session: "session_pr2",
  });
});

test("openDatabase configures busy_timeout for memory, readwrite, and readonly connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-busy-timeout-"));
  const dbPath = join(dir, "queue.sqlite");
  try {
    const memory = openDatabase(":memory:");
    expect(memory.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(
      SQLITE_BUSY_TIMEOUT_MS,
    );
    memory.close();

    const seed = new Queue(dbPath);
    expect(seed.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(
      SQLITE_BUSY_TIMEOUT_MS,
    );
    seed.db.close();

    const readwrite = openDatabase(dbPath, { readwrite: true, create: false });
    expect(readwrite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(
      SQLITE_BUSY_TIMEOUT_MS,
    );
    readwrite.close();

    const readonly = openDatabase(dbPath, { readonly: true });
    expect(readonly.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(
      SQLITE_BUSY_TIMEOUT_MS,
    );
    readonly.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude account limits persist across connections and never shorten a longer wait", async () => {
  const root = mkdtempSync(join(tmpdir(), "stitch-limit-"));
  const path = join(root, "queue.sqlite");
  const first = new Queue(path);
  const second = new Queue(path);
  const start = Date.parse("2026-12-25T10:00:00Z");
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    const budget = loopBudget(first.db);
    const other = loopBudget(second.db);
    let sent = 0;
    const request = Object.assign(
      async () => {
        sent++;
        return Response.json(
          { error: { message: "You've hit your 5-hour limit · resets 12:15pm (UTC)" } },
          { status: 403, headers: { "Retry-After": "600" } },
        );
      },
      { preconnect: fetch.preconnect },
    );
    await expect(fireRoutine(budget, "trig_first", "private", "", request)).rejects.toThrow(
      "Routine HTTP 403",
    );
    const until = Date.parse("2026-12-25T12:15:00Z");
    other.limitRoutine(undefined, start + 300_000);
    expect(other.routineRetryAt("trig_second")).toBe(until);
    await expect(fireRoutine(other, "trig_second", "private", "", request)).rejects.toThrow(
      "Routine HTTP 429",
    );
    expect(sent).toBe(1);
    expect(other.routineRetryAt("trig_second", until)).toBeUndefined();
    expect(other.usage().used).toBe(0);
  } finally {
    clock.mockRestore();
    first.db.close();
    second.db.close();
    rmSync(root, { recursive: true });
  }
});

test("a routine 429 honors seconds and HTTP dates, with a five minute fallback scoped to its trigger", async () => {
  const now = Date.parse("2026-12-25T10:00:00Z");
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    for (const [value, seconds] of [
      ["7200", 7200],
      ["Fri, 25 Dec 2026 11:00:00 GMT", 3600],
      ["invalid", 300],
      ["0", 300],
    ] as const) {
      const budget = loopBudget(new Database());
      const request = Object.assign(
        async () => new Response(null, { status: 429, headers: { "Retry-After": value } }),
        { preconnect: fetch.preconnect },
      );
      await expect(fireRoutine(budget, "trig_one", "private", "", request)).rejects.toThrow(
        "Routine HTTP 429",
      );
      expect(budget.routineRetryAt("trig_one")).toBe(now + seconds * 1000);
      expect(budget.routineRetryAt("trig_two")).toBeUndefined();
    }
  } finally {
    clock.mockRestore();
  }
});

test("routine dispatch encapsulates mandatory reservation and credential validation and sends no requests for unclaimed jobs", async () => {
  expect(Object.keys(routine).filter((name) => name.startsWith("dispatch"))).toEqual(["dispatch"]);

  const q = new Queue();
  q.replace(repo, [p]);
  let calls = 0;
  const request = Object.assign(
    async () => {
      calls++;
      return Response.json({ claude_code_session_id: "session_unclaimed" });
    },
    { preconnect: fetch.preconnect },
  );

  // Unreserved / non-existent job must fail claim without issuing any HTTP request.
  await expect(dispatch(q, repo, 999, sha, "trig_test", "mock", request)).rejects.toThrow(
    "Busy, draft, stale or already dispatched",
  );
  expect(calls).toBe(0);

  // Invalid credentials must fail before running reservation hooks or sending requests.
  let beforeClaimRan = false;
  let afterClaimRan = false;
  await expect(
    dispatch(q, repo, 1, sha, "bad_id", "mock", request, 1, {
      beforeClaim: () => {
        beforeClaimRan = true;
      },
      afterClaim: () => {
        afterClaimRan = true;
      },
    }),
  ).rejects.toThrow("Missing routine credentials");
  expect(calls).toBe(0);
  expect(beforeClaimRan).toBe(false);
  expect(afterClaimRan).toBe(false);
  expect(q.list()[0].state).toBe("queued");

  // Aborted beforeClaim gate blocks claim and sends no requests.
  await expect(
    dispatch(q, repo, 1, sha, "trig_test", "mock", request, 1, {
      beforeClaim: () => {
        throw Error("blocked-by-gate");
      },
      afterClaim: () => {
        afterClaimRan = true;
      },
    }),
  ).rejects.toThrow("blocked-by-gate");
  expect(calls).toBe(0);
  expect(afterClaimRan).toBe(false);
  expect(q.list()[0].state).toBe("queued");

  // Failing afterClaim rolls back the claim atomically and sends no requests.
  await expect(
    dispatch(q, repo, 1, sha, "trig_test", "mock", request, 1, {
      afterClaim: () => {
        throw Error("record-failed");
      },
    }),
  ).rejects.toThrow("record-failed");
  expect(calls).toBe(0);
  expect(q.list()[0].state).toBe("queued");

  // Releasing the reservation inside afterClaim aborts dispatch and sends no requests.
  await expect(
    dispatch(q, repo, 1, sha, "trig_test", "mock", request, 1, {
      afterClaim: () => {
        q.finish(repo, 1, sha, "queued");
      },
    }),
  ).rejects.toThrow("Busy, draft, stale or already dispatched");
  expect(calls).toBe(0);
  expect(q.list()[0].state).toBe("queued");

  // Rejected routine response runs onRejected atomically with returning the job to queued.
  let rejectedHookRan = false;
  const rejectedRequest = Object.assign(async () => new Response("{}", { status: 429 }), {
    preconnect: fetch.preconnect,
  });
  await expect(
    dispatch(q, repo, 1, sha, "trig_test", "mock", rejectedRequest, 1, {
      onRejected: () => {
        rejectedHookRan = true;
      },
    }),
  ).rejects.toThrow("Routine HTTP 429");
  expect(rejectedHookRan).toBe(true);
  expect(q.list()[0].state).toBe("queued");

  // Already-claimed job (concurrency cap reached) must not send any request.
  q.claim(repo, 1, sha, 1);
  await expect(dispatch(q, repo, 1, sha, "trig_test", "mock", request, 1)).rejects.toThrow(
    "Busy, draft, stale or already dispatched",
  );
  expect(calls).toBe(0);
});
