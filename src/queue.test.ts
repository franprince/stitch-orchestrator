import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueueHandler } from "./main";
import { collect, type Pull, Queue } from "./queue";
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

test("unified snapshot exposes syncs, active jobs, and accurate summary counts", () => {
  const q = new Queue();
  const doneSha = "1".repeat(40);
  const readySha = "2".repeat(40);
  const draftSha = "3".repeat(40);
  const runningSha = "4".repeat(40);
  const historicalSha = "5".repeat(40);

  // Seed a historical completed inactive job that must not appear in the active snapshot.
  q.db.run(
    `INSERT INTO jobs(repo,num,sha,title,created,draft,active,state,session)
     VALUES(?, 10, ?, 'historical', '2026-01-01T00:00:00Z', 0, 0, 'done', 'session_hist')`,
    [repo, historicalSha],
  );

  const readyPull: Pull = {
    ...p,
    number: 11,
    title: "ready pr",
    created_at: "2026-12-17T10:00:00Z",
    head: { ...p.head, sha: readySha },
  };
  const draftPull: Pull = {
    ...p,
    number: 12,
    title: "draft pr",
    draft: true,
    created_at: "2026-12-17T11:00:00Z",
    head: { ...p.head, sha: draftSha },
  };
  const doneActivePull: Pull = {
    ...p,
    number: 13,
    title: "done still open",
    created_at: "2026-12-17T12:00:00Z",
    head: { ...p.head, sha: doneSha },
  };
  const spotyPull: Pull = {
    ...p,
    number: 20,
    title: "spoty running",
    created_at: "2026-12-17T09:00:00Z",
    head: { sha: runningSha, ref: "stitch/spoty", repo: { full_name: "franprince/spoty-stats" } },
  };

  q.replace(repo, [readyPull, draftPull, doneActivePull]);
  q.claim(repo, 13, doneSha);
  q.finish(repo, 13, doneSha, "done", "session_done");

  q.replace("spoty-stats", [spotyPull]);
  q.claim("spoty-stats", 20, runningSha);
  q.finish("spoty-stats", 20, runningSha, "running", "session_live");
  // Close spoty-stats PR while still running: stays visible as outdated in-flight.
  q.replace("spoty-stats", []);

  const snap = q.snapshot();
  expect(snap.syncs.map((s) => s.repo)).toEqual([repo, "spoty-stats"]);
  expect(snap.jobs.map((j) => `${j.repo}#${j.num}`)).toEqual([
    "spoty-stats#20",
    `${repo}#11`,
    `${repo}#12`,
    `${repo}#13`,
  ]);
  expect(snap.summary).toEqual({
    total: 4,
    active: 3,
    outdated: 1,
    ready: 1,
    draft: 1,
    inFlight: 1,
    byState: {
      queued: 2,
      starting: 0,
      running: 1,
      unknown: 0,
      done: 1,
    },
    byRepo: {
      "spoty-stats": 1,
      [repo]: 3,
    },
  });
});

test("consecutive queue status requests reuse cached snapshot without re-reading or re-serializing", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const handle = createQueueHandler(q, [repo], () => true);

  const listSpy = spyOn(q, "list");
  const syncsSpy = spyOn(q, "syncs");
  const stringifySpy = spyOn(JSON, "stringify");
  try {
    // First request populates cache and serializes once.
    const res1 = handle(new Request("http://127.0.0.1:3180/queue"));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Cache-Control")).toBe("no-store");
    expect(res1.headers.get("Content-Type")).toContain("application/json");
    const body1 = await res1.text();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(syncsSpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    // Consecutive requests with no state change hit cache with zero table reads or serialization.
    const res2 = handle(new Request("http://127.0.0.1:3180/queue"));
    const res3 = handle(new Request("http://127.0.0.1:3180/queue"));
    expect(await res2.text()).toBe(body1);
    expect(await res3.text()).toBe(body1);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(syncsSpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(q.snapshot()).toBe(q.snapshot());

    // In-service mutations invalidate cache immediately.
    q.claim(repo, 1, sha);
    const res4 = handle(new Request("http://127.0.0.1:3180/queue"));
    const parsed4 = await res4.json();
    expect(parsed4.jobs[0].state).toBe("starting");
    expect(parsed4.summary.inFlight).toBe(1);
    expect(parsed4.summary.ready).toBe(0);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(syncsSpy).toHaveBeenCalledTimes(2);
    expect(stringifySpy).toHaveBeenCalledTimes(2);

    q.finish(repo, 1, sha, "done", "session_1");
    const res5 = handle(new Request("http://127.0.0.1:3180/queue"));
    const parsed5 = await res5.json();
    expect(parsed5.jobs[0].state).toBe("done");
    expect(parsed5.summary.inFlight).toBe(0);
    expect(listSpy).toHaveBeenCalledTimes(3);
  } finally {
    listSpy.mockRestore();
    syncsSpy.mockRestore();
    stringifySpy.mockRestore();
  }
});

test("external CLI process mutations invalidate cached queue snapshot on the very next request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-queue-xproc-"));
  const dbPath = join(dir, "queue.sqlite");
  const serverQueue = new Queue(dbPath);
  const handle = createQueueHandler(serverQueue, [repo], () => true);

  const runChild = (code: string) => {
    const proc = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: dir },
      stderr: "pipe",
      stdout: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw Error(`Child failed: ${proc.stderr.toString()}`);
    }
  };

  try {
    // Prime cache while empty.
    const emptyRes = await handle(new Request("http://127.0.0.1:3180/queue")).json();
    expect(emptyRes.jobs).toHaveLength(0);
    expect(emptyRes.summary.total).toBe(0);

    // 1. Separate process runs a sync (replace).
    runChild(`
      import { Queue } from "./src/queue";
      const q = new Queue(${JSON.stringify(dbPath)});
      q.replace(${JSON.stringify(repo)}, [{
        number: 42,
        title: "cli synced pr",
        draft: false,
        created_at: "2026-12-20T00:00:00Z",
        base: { ref: "develop" },
        head: { ref: "stitch/cli", sha: ${JSON.stringify(sha)}, repo: { full_name: "franprince/${repo}" } },
      }]);
      q.db.close();
    `);
    const afterSync = await handle(new Request("http://127.0.0.1:3180/queue")).json();
    expect(afterSync.jobs).toHaveLength(1);
    expect(afterSync.jobs[0]).toMatchObject({ num: 42, state: "queued", active: 1 });
    expect(afterSync.summary.ready).toBe(1);

    // 2. Separate process starts a review (claim + running).
    runChild(`
      import { Queue } from "./src/queue";
      const q = new Queue(${JSON.stringify(dbPath)});
      q.claim(${JSON.stringify(repo)}, 42, ${JSON.stringify(sha)});
      q.finish(${JSON.stringify(repo)}, 42, ${JSON.stringify(sha)}, "running", "session_cli");
      q.db.close();
    `);
    const afterStart = await handle(new Request("http://127.0.0.1:3180/queue")).json();
    expect(afterStart.jobs[0]).toMatchObject({
      num: 42,
      state: "running",
      session: "session_cli",
    });
    expect(afterStart.summary.inFlight).toBe(1);
    expect(afterStart.summary.ready).toBe(0);

    // 3. Separate CLI process runs `bun src/main.ts review <repo> 42 <sha> --done`.
    const doneProc = Bun.spawnSync(
      [process.execPath, "src/main.ts", "review", repo, "42", sha, "--done"],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATA_DIR: dir },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    expect(doneProc.exitCode).toBe(0);

    const afterDone = await handle(new Request("http://127.0.0.1:3180/queue")).json();
    expect(afterDone.jobs[0]).toMatchObject({ num: 42, state: "done", session: "session_cli" });
    expect(afterDone.summary.inFlight).toBe(0);
    expect(afterDone.summary.byState.done).toBe(1);
  } finally {
    serverQueue.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queue snapshot stays fast (<10ms) with 5,000+ completed historical records", async () => {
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

  q.replace(repo, [
    { ...p, number: 9001, title: "active 1", head: { ...p.head, sha: "b".repeat(40) } },
    { ...p, number: 9002, title: "active 2", head: { ...p.head, sha: "c".repeat(40) } },
  ]);
  const handle = createQueueHandler(q, [repo], () => true);

  // Measure cold cache miss under 5,000 completed records.
  q.invalidate();
  const tCold = performance.now();
  const coldRes = handle(new Request("http://127.0.0.1:3180/queue"));
  const coldMs = performance.now() - tCold;
  const coldPayload = await coldRes.json();
  expect(coldPayload.jobs).toHaveLength(2);
  expect(coldPayload.summary.total).toBe(2);
  expect(coldPayload.summary.ready).toBe(2);
  expect(coldMs).toBeLessThan(10);

  // Measure warm cache hit.
  const tWarm = performance.now();
  const warmRes = handle(new Request("http://127.0.0.1:3180/queue"));
  const warmMs = performance.now() - tWarm;
  expect(warmRes.status).toBe(200);
  expect(warmMs).toBeLessThan(5);
});
