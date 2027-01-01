import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatchStore, newerBatchLookup } from "./batch-store";
import { PlanningNotes } from "./planning-notes";
import { Queue } from "./queue";
import { ensureWorkerSchema, SCHEMA_VERSION, schemaVersion } from "./schema";
import { type Batch, Worker } from "./worker";

const repo = "nihongo-renshuu";
const base = "b".repeat(40);
const sha1 = "a".repeat(40);
const sha2 = "c".repeat(40);

function makeBatch(id: string, pr: number, state: string, r = repo): Batch {
  return {
    id,
    repo: r,
    base_sha: base,
    items: [{ pr, head_sha: sha1, paths: ["src/a.ts"] }],
    attempt: 1,
    started: Date.now(),
    state,
  };
}

test("BatchStore persists eligibility with preserveExcluded and queries batches accurately", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const store = new BatchStore(q.db);

  store.recordEligibility(repo, 1, sha1, {
    status: "excluded",
    source: "worker",
    reasons: ["astra-manual"],
  });
  store.recordEligibility(repo, 1, sha1, { status: "eligible", source: "worker" }, true);
  expect(store.eligibility(new Set([repo])).get(`${repo}:1:${sha1}`)).toEqual({
    status: "excluded",
    source: "worker",
    reasons: ["astra-manual"],
  });

  store.recordEligibility(repo, 2, sha2, { status: "eligible", source: "worker" });
  expect(store.eligibility(new Set(["other-repo"])).size).toBe(0);

  worker.save(makeBatch("b-sup", 10, "superseded"), "superseded");
  const withPr = { ...makeBatch("b-sup-pr", 11, "superseded"), pr: 99 };
  worker.save(withPr, "superseded");
  worker.save(makeBatch("b-active", 12, "checking"), "checking");
  worker.save(makeBatch("b-pending", 13, "retryQueued"), "retryQueued");
  worker.save(makeBatch("b-done", 12, "done"), "done");

  expect(store.findActive().map((b) => b.id)).toEqual(["b-active"]);
  expect(store.findPending(repo)?.id).toBe("b-pending");
  expect(store.listPending(repo).map((b) => b.id)).toEqual(["b-pending"]);
  expect(store.listForPRs(repo, [12]).map((b) => b.id)).toEqual(["b-done", "b-active"]);
  expect([...store.supersededPRs(repo)]).toEqual([99]);
  expect(store.hasPendingOrRecovering([repo])).toBe(true);
  expect(store.hasPendingOrRecovering(["other-repo"])).toBe(false);
  expect(store.hasNewerBatchForPRs(makeBatch("b-active", 12, "checking"))).toBe(true);
  expect(store.hasNewerBatchForPRs(makeBatch("b-done", 12, "done"))).toBe(false);

  const history = store.all();
  const hasNewer = newerBatchLookup(history);
  expect(hasNewer(makeBatch("b-active", 12, "checking"))).toBe(true);
  expect(hasNewer(makeBatch("b-done", 12, "done"))).toBe(false);
});

test("PlanningNotes tracks revision, project fallback, expiry, deletion, and planning state", () => {
  const notes = new PlanningNotes();
  expect(notes.revision).toBe(0);
  expect(notes.isPlanning(repo)).toBe(false);
  expect(notes.nextExpiry(Date.now())).toBeNull();

  notes.startPlanning(repo);
  expect(notes.isPlanning(repo)).toBe(true);
  expect(notes.revision).toBe(1);

  notes.finishPlanning(repo);
  expect(notes.isPlanning(repo)).toBe(false);
  expect(notes.revision).toBe(2);

  notes.set(repo, { status: "eligible", reason: "Project wait" });
  expect(notes.hasProjectNote(repo)).toBe(true);
  expect(notes.hasAny(repo)).toBe(true);
  expect(notes.get({ repo, num: 5, sha: sha1 })).toEqual({
    status: "eligible",
    reason: "Project wait",
    until: undefined,
  });

  notes.set(
    repo,
    { status: "blocked", reason: "PR wait", until: Date.now() + 60_000 },
    { num: 5, sha: sha1 },
  );
  expect(notes.get({ repo, num: 5, sha: sha1 })?.reason).toBe("PR wait");
  expect(notes.nextExpiry(Date.now())).not.toBeNull();

  expect(notes.deleteSource(repo, 5, sha1)).toBe(true);
  expect(notes.deleteSource(repo, 5, sha1)).toBe(false);
  expect(notes.clear(repo)).toBe(true);
  expect(notes.clear(repo)).toBe(false);
  expect(notes.hasAny(repo)).toBe(false);
});

test("failed job updates roll back batch writes and stale recovery cannot win", () => {
  const q = new Queue();
  new Worker(q);
  const store = new BatchStore(q.db);
  const batch = makeBatch("atomic", 7, "waiting");
  q.db.run("INSERT INTO jobs(repo,num,sha) VALUES(?,?,?)", [repo, 7, sha1]);
  q.db.run(
    "CREATE TRIGGER reject_job BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT, 'job rejected'); END",
  );
  expect(() => store.save(batch)).toThrow("job rejected");
  expect(store.findById(batch.id)).toBeUndefined();
  q.db.run("DROP TRIGGER reject_job");
  store.save(batch);
  const original = JSON.stringify(batch);
  store.replaceIfCurrent(batch.id, original, { ...batch, state: "observing" });
  expect(() => store.replaceIfCurrent(batch.id, original, batch)).toThrow(
    "Recovery already claimed",
  );
  expect(store.findById(batch.id)?.state).toBe("observing");
  expect(q.db.query("SELECT state FROM jobs").get()).toEqual({ state: "waiting" });
});

function trackIndexRebuilds(db: Database): () => number {
  let rebuilds = 0;
  const origQuery = db.query.bind(db);
  db.query = ((sql: string) => {
    const stmt = origQuery(sql);
    if (sql.includes("json_each")) {
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...args: Parameters<typeof origAll>) => {
        rebuilds++;
        return origAll(...args);
      }) as typeof stmt.all;
    }
    return stmt;
  }) as typeof db.query;
  return () => rebuilds;
}

test("BatchStore updates PR index incrementally on save and replaceIfCurrent without rebuilding on unrelated table writes", () => {
  const q = new Queue();
  new Worker(q);
  const getRebuilds = trackIndexRebuilds(q.db);
  const store = new BatchStore(q.db);

  const b1 = makeBatch("b-1", 10, "hold");
  store.save(b1);

  // Cold read builds the index once.
  expect(store.listForPRs(repo, [10]).map((b) => b.id)).toEqual(["b-1"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(false);
  expect(getRebuilds()).toBe(1);

  // Incremental save (INSERT) updates both listForPRs and hasNewerBatchForPRs without rebuilding.
  const b2 = makeBatch("b-2", 10, "checking");
  store.save(b2);
  expect(store.listForPRs(repo, [10]).map((b) => b.id)).toEqual(["b-2", "b-1"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(true);
  expect(store.hasNewerBatchForPRs(b2)).toBe(false);
  expect(getRebuilds()).toBe(1);

  // Incremental save (ON CONFLICT UPDATE) changing PRs removes old PR and indexes new PR without rebuilding.
  const b2Updated: Batch = {
    ...b2,
    items: [{ pr: 20, head_sha: sha2, paths: ["src/b.ts"] }],
  };
  store.save(b2Updated);
  expect(store.listForPRs(repo, [10]).map((b) => b.id)).toEqual(["b-1"]);
  expect(store.listForPRs(repo, [20]).map((b) => b.id)).toEqual(["b-2"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(false);
  expect(getRebuilds()).toBe(1);

  // Incremental replaceIfCurrent updates index without rebuilding.
  const b2Replaced: Batch = {
    ...b2Updated,
    state: "observing",
    items: [
      { pr: 10, head_sha: sha1, paths: ["src/a.ts"] },
      { pr: 30, head_sha: sha2, paths: ["src/c.ts"] },
    ],
  };
  store.replaceIfCurrent(b2.id, JSON.stringify(b2Updated), b2Replaced);
  expect(store.listForPRs(repo, [10]).map((b) => b.id)).toEqual(["b-2", "b-1"]);
  expect(store.listForPRs(repo, [20])).toEqual([]);
  expect(store.listForPRs(repo, [30]).map((b) => b.id)).toEqual(["b-2"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(true);
  expect(getRebuilds()).toBe(1);

  // Mutations to unrelated tables (jobs, pr_eligibility, metrics) must not trigger a rebuild.
  q.db.run("INSERT INTO jobs(repo,num,sha) VALUES(?,?,?)", [repo, 99, sha1]);
  q.db.run("UPDATE jobs SET state='running' WHERE repo=? AND num=?", [repo, 99]);
  store.recordEligibility(repo, 99, sha1, { status: "eligible", source: "worker" });
  q.db.run("CREATE TABLE IF NOT EXISTS metrics(repo TEXT, num INTEGER, data TEXT)");
  q.db.run("INSERT INTO metrics VALUES(?,?,?)", [repo, 99, "{}"]);
  expect(store.listForPRs(repo, [10, 30]).map((b) => b.id)).toEqual(["b-2", "b-1"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(true);
  expect(getRebuilds()).toBe(1);

  // Direct SQL mutation on batches triggers a lazy rebuild on next read.
  const b3 = makeBatch("b-3", 30, "done");
  q.db.run("INSERT INTO batches VALUES(?,?)", [b3.id, JSON.stringify(b3)]);
  expect(store.listForPRs(repo, [30]).map((b) => b.id)).toEqual(["b-3", "b-2"]);
  expect(store.hasNewerBatchForPRs(b2Replaced)).toBe(true);
  expect(getRebuilds()).toBe(2);

  // Persistent schema remains unchanged.
  expect(schemaVersion(q.db)).toBe(SCHEMA_VERSION);
  expect(
    q.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE name LIKE '%batch_prs%' OR name LIKE 'trg_batches_%' OR name LIKE '_batch_store_%'",
      )
      .all(),
  ).toEqual([]);
  q.db.close();
});

test("rolled-back save leaves warm PR index intact and unpoisoned", () => {
  const q = new Queue();
  new Worker(q);
  const getRebuilds = trackIndexRebuilds(q.db);
  const store = new BatchStore(q.db);

  const initial = makeBatch("b-init", 7, "hold");
  store.save(initial);
  expect(store.listForPRs(repo, [7]).map((b) => b.id)).toEqual(["b-init"]);
  expect(store.hasNewerBatchForPRs(initial)).toBe(false);
  expect(getRebuilds()).toBe(1);

  q.db.run("INSERT INTO jobs(repo,num,sha) VALUES(?,?,?)", [repo, 7, sha1]);
  q.db.run(
    "CREATE TRIGGER reject_job_update BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT, 'job rejected'); END",
  );
  const failed = makeBatch("b-failed", 7, "waiting");
  expect(() => store.save(failed)).toThrow("job rejected");

  // Failed transaction rolled back both batches and TEMP gen counter; index must not contain b-failed.
  expect(store.listForPRs(repo, [7]).map((b) => b.id)).toEqual(["b-init"]);
  expect(store.hasNewerBatchForPRs(initial)).toBe(false);
  expect(store.hasNewerBatchForPRs(failed)).toBe(false);
  expect(getRebuilds()).toBe(1);
  q.db.close();
});

test("cross-connection writes invalidate BatchStore PR index via PRAGMA data_version", () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-store-xconn-"));
  const dbPath = join(dir, "queue.sqlite");
  const db1 = new Database(dbPath);
  const db2 = new Database(dbPath);
  try {
    ensureWorkerSchema(db1);
    const getRebuilds1 = trackIndexRebuilds(db1);
    const store1 = new BatchStore(db1);
    const store2 = new BatchStore(db2);

    const b1 = makeBatch("conn1-b1", 42, "hold");
    store1.save(b1);
    expect(store1.listForPRs(repo, [42]).map((b) => b.id)).toEqual(["conn1-b1"]);
    expect(store1.hasNewerBatchForPRs(b1)).toBe(false);
    expect(getRebuilds1()).toBe(1);

    // Another connection inserts a newer batch for PR 42.
    const b2 = makeBatch("conn2-b2", 42, "done");
    store2.save(b2);

    expect(store1.listForPRs(repo, [42]).map((b) => b.id)).toEqual(["conn2-b2", "conn1-b1"]);
    expect(store1.hasNewerBatchForPRs(b1)).toBe(true);
    expect(store1.hasNewerBatchForPRs(b2)).toBe(false);
    expect(getRebuilds1()).toBe(2);

    // Another connection deletes conn2-b2 directly via SQL.
    db2.run("DELETE FROM batches WHERE id = ?", [b2.id]);
    expect(store1.listForPRs(repo, [42]).map((b) => b.id)).toEqual(["conn1-b1"]);
    expect(store1.hasNewerBatchForPRs(b1)).toBe(false);
    expect(getRebuilds1()).toBe(3);
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multiple BatchStore instances on the same connection stay consistent and handle >500 matching rowids", () => {
  const q = new Queue();
  new Worker(q);
  const storeA = new BatchStore(q.db);
  const storeB = new BatchStore(q.db);

  const b1 = makeBatch("shared-1", 55, "hold");
  storeA.save(b1);
  expect(storeA.listForPRs(repo, [55]).map((b) => b.id)).toEqual(["shared-1"]);
  expect(storeB.listForPRs(repo, [55]).map((b) => b.id)).toEqual(["shared-1"]);

  // storeA writes incrementally; storeB detects the shared TEMP gen bump on next read.
  const b2 = makeBatch("shared-2", 55, "done");
  storeA.save(b2);
  expect(storeB.listForPRs(repo, [55]).map((b) => b.id)).toEqual(["shared-2", "shared-1"]);
  expect(storeB.hasNewerBatchForPRs(b1)).toBe(true);

  // Empty items and unknown batch IDs return false cleanly.
  expect(storeB.hasNewerBatchForPRs({ ...b1, items: [] })).toBe(false);
  expect(storeB.hasNewerBatchForPRs(makeBatch("missing-id", 55, "hold"))).toBe(false);

  // >500 matching rowids are fetched in 500-rowid chunks in descending rowid order.
  q.db.transaction(() => {
    const ins = q.db.prepare("INSERT INTO batches VALUES(?,?)");
    for (let i = 1; i <= 520; i++) {
      ins.run(`chunk-b-${i}`, JSON.stringify(makeBatch(`chunk-b-${i}`, 777, "done")));
    }
  })();
  const matched = storeA.listForPRs(repo, [777]);
  expect(matched.length).toBe(520);
  expect(matched[0]?.id).toBe("chunk-b-520");
  expect(matched[519]?.id).toBe("chunk-b-1");
  q.db.close();
});

test("first PR index read inside a rolled-back outer transaction does not break subsequent reads", () => {
  const q = new Queue();
  new Worker(q);
  const store = new BatchStore(q.db);
  const b1 = makeBatch("tx-1", 88, "hold");
  store.save(b1);

  expect(() =>
    q.db.transaction(() => {
      expect(store.hasNewerBatchForPRs(b1)).toBe(false);
      throw Error("outer rollback");
    })(),
  ).toThrow("outer rollback");

  // Subsequent reads recreate TEMP tracking cleanly and warm the cache.
  expect(store.listForPRs(repo, [88]).map((b) => b.id)).toEqual(["tx-1"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(false);
  q.db.close();
});

test("TEMP change-tracking triggers use unqualified UPDATE targets and invalidate on direct INSERT, UPDATE, and DELETE", () => {
  const q = new Queue();
  new Worker(q);
  const getRebuilds = trackIndexRebuilds(q.db);
  const store = new BatchStore(q.db);

  const b1 = makeBatch("trig-1", 101, "hold");
  store.save(b1);

  // First read initializes TEMP tracking and warms the per-repo index.
  expect(store.listForPRs(repo, [101]).map((b) => b.id)).toEqual(["trig-1"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(false);
  expect(getRebuilds()).toBe(1);

  // SQLite forbids schema-qualified table names on INSERT/UPDATE/DELETE statements inside triggers.
  const triggers = q.db
    .query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_temp_master WHERE type = 'trigger' AND name LIKE '_batch_store_gen_%' ORDER BY name",
    )
    .all();
  expect(triggers.map((t) => t.name)).toEqual([
    "_batch_store_gen_del",
    "_batch_store_gen_ins",
    "_batch_store_gen_upd",
  ]);
  const qualifiedDmlInTrigger =
    /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+\w+\./i;
  for (const trigger of triggers) {
    expect(trigger.sql).not.toMatch(qualifiedDmlInTrigger);
  }

  // Direct SQL INSERT invalidates the index.
  const b2 = makeBatch("trig-2", 101, "checking");
  q.db.run("INSERT INTO batches VALUES(?,?)", [b2.id, JSON.stringify(b2)]);
  expect(store.listForPRs(repo, [101]).map((b) => b.id)).toEqual(["trig-2", "trig-1"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(true);
  expect(getRebuilds()).toBe(2);

  // Direct SQL UPDATE invalidates the index.
  const b2Updated: Batch = {
    ...b2,
    items: [{ pr: 102, head_sha: sha2, paths: ["src/b.ts"] }],
  };
  q.db.run("UPDATE batches SET data = ? WHERE id = ?", [JSON.stringify(b2Updated), b2.id]);
  expect(store.listForPRs(repo, [101]).map((b) => b.id)).toEqual(["trig-1"]);
  expect(store.listForPRs(repo, [102]).map((b) => b.id)).toEqual(["trig-2"]);
  expect(store.hasNewerBatchForPRs(b1)).toBe(false);
  expect(getRebuilds()).toBe(3);

  // Direct SQL DELETE invalidates the index.
  q.db.run("DELETE FROM batches WHERE id = ?", [b2.id]);
  expect(store.listForPRs(repo, [102])).toEqual([]);
  expect(store.listForPRs(repo, [101]).map((b) => b.id)).toEqual(["trig-1"]);
  expect(getRebuilds()).toBe(4);
  q.db.close();
});

test("rolled-back outer transaction writes and reads do not poison warm PR index when a direct write reuses the same generation", () => {
  const q = new Queue();
  new Worker(q);
  const store = new BatchStore(q.db);

  const initial = makeBatch("outer-base", 201, "hold");
  store.save(initial);
  // Warm the in-memory PR index before entering the outer transaction.
  expect(store.listForPRs(repo, [201]).map((b) => b.id)).toEqual(["outer-base"]);
  expect(store.hasNewerBatchForPRs(initial)).toBe(false);

  // 1) save() inside an outer transaction that rolls back, followed by a direct SQL write reusing the same gen.
  const rolledBackSave = makeBatch("outer-rolled-back-save", 201, "checking");
  expect(() =>
    q.db.transaction(() => {
      store.save(rolledBackSave);
      // Reads inside the outer transaction must see the uncommitted write without caching it.
      expect(store.listForPRs(repo, [201]).map((b) => b.id)).toEqual([
        "outer-rolled-back-save",
        "outer-base",
      ]);
      expect(store.hasNewerBatchForPRs(initial)).toBe(true);
      throw Error("rollback outer save");
    })(),
  ).toThrow("rollback outer save");

  // Direct SQL write increments temp._batch_store_gen.gen to the exact value the rolled-back save had reached.
  const directAfterSave = makeBatch("direct-after-save", 202, "done");
  q.db.run("INSERT INTO batches VALUES(?,?)", [
    directAfterSave.id,
    JSON.stringify(directAfterSave),
  ]);

  expect(store.listForPRs(repo, [201]).map((b) => b.id)).toEqual(["outer-base"]);
  expect(store.listForPRs(repo, [202]).map((b) => b.id)).toEqual(["direct-after-save"]);
  expect(store.hasNewerBatchForPRs(initial)).toBe(false);
  expect(store.hasNewerBatchForPRs(rolledBackSave)).toBe(false);

  // 2) replaceIfCurrent() inside an outer transaction that rolls back, followed by a direct SQL write reusing the same gen.
  const replacedInOuter: Batch = {
    ...directAfterSave,
    state: "observing",
    items: [{ pr: 203, head_sha: sha2, paths: ["src/c.ts"] }],
  };
  expect(() =>
    q.db.transaction(() => {
      store.replaceIfCurrent(directAfterSave.id, JSON.stringify(directAfterSave), replacedInOuter);
      expect(store.listForPRs(repo, [203]).map((b) => b.id)).toEqual(["direct-after-save"]);
      expect(store.listForPRs(repo, [202])).toEqual([]);
      throw Error("rollback outer replace");
    })(),
  ).toThrow("rollback outer replace");

  const directAfterReplace = makeBatch("direct-after-replace", 201, "done");
  q.db.run("INSERT INTO batches VALUES(?,?)", [
    directAfterReplace.id,
    JSON.stringify(directAfterReplace),
  ]);

  expect(store.listForPRs(repo, [201]).map((b) => b.id)).toEqual([
    "direct-after-replace",
    "outer-base",
  ]);
  expect(store.listForPRs(repo, [202]).map((b) => b.id)).toEqual(["direct-after-save"]);
  expect(store.listForPRs(repo, [203])).toEqual([]);
  expect(store.hasNewerBatchForPRs(initial)).toBe(true);

  // 3) Committed outer transaction writes are visible on the next read outside the transaction.
  const committedInOuter = makeBatch("outer-committed", 202, "done");
  q.db.transaction(() => {
    store.save(committedInOuter);
  })();
  expect(store.listForPRs(repo, [202]).map((b) => b.id)).toEqual([
    "outer-committed",
    "direct-after-save",
  ]);
  expect(store.hasNewerBatchForPRs(directAfterSave)).toBe(true);
  q.db.close();
});

test("listForPRs uses one read snapshot so concurrent cross-connection PR updates cannot return non-matching batches", () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-store-snap-"));
  const dbPath = join(dir, "queue.sqlite");
  const db1 = new Database(dbPath);
  const db2 = new Database(dbPath);
  try {
    db1.run("PRAGMA journal_mode = WAL");
    db1.run("PRAGMA busy_timeout = 5000");
    db2.run("PRAGMA busy_timeout = 5000");
    ensureWorkerSchema(db1);

    const store1 = new BatchStore(db1);
    const store2 = new BatchStore(db2);

    const original = makeBatch("snap-b1", 301, "hold");
    store1.save(original);

    // Warm store1's PR index on PR 301.
    expect(store1.listForPRs(repo, [301]).map((b) => b.id)).toEqual(["snap-b1"]);

    // Interleave a cross-connection update changing snap-b1's PR from 301 to 302
    // right between index validation and the rowid fetch inside listForPRs.
    const moved: Batch = {
      ...original,
      items: [{ pr: 302, head_sha: sha2, paths: ["src/moved.ts"] }],
    };
    let interleaved = false;
    const origQuery = db1.query.bind(db1);
    db1.query = ((sql: string) => {
      const stmt = origQuery(sql);
      if (sql.includes("WHERE rowid IN")) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: Parameters<typeof origAll>) => {
          if (!interleaved) {
            interleaved = true;
            store2.save(moved);
          }
          return origAll(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db1.query;

    const snapshotBatches = store1.listForPRs(repo, [301]);
    db1.query = origQuery;

    expect(interleaved).toBe(true);
    // Because index validation and rowid fetch share one WAL read snapshot,
    // listForPRs must return snap-b1 as of that snapshot (still matching PR 301),
    // never the updated row whose items only contain PR 302.
    expect(snapshotBatches.map((b) => b.id)).toEqual(["snap-b1"]);
    expect(snapshotBatches.map((b) => b.items.map((item) => item.pr))).toEqual([[301]]);

    // Subsequent reads outside that snapshot observe db2's committed update via PRAGMA data_version.
    expect(store1.listForPRs(repo, [301])).toEqual([]);
    expect(store1.listForPRs(repo, [302]).map((b) => b.id)).toEqual(["snap-b1"]);
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BatchStore.findPendingForRepos fetches newest pending batch per repo in a single query", () => {
  const q = new Queue();
  const worker = new Worker(q);
  const store = new BatchStore(q.db);

  worker.save(makeBatch("a-old-pending", 1, "retryQueued", "repo-a"), "retryQueued");
  worker.save(makeBatch("a-new-pending", 2, "requeued", "repo-a"), "requeued");
  worker.save(makeBatch("b-active", 3, "checking", "repo-b"), "checking");
  worker.save(makeBatch("c-pending", 4, "retryQueued", "repo-c"), "retryQueued");
  worker.save(makeBatch("d-done", 5, "done", "repo-d"), "done");

  expect(store.findPendingForRepos([]).size).toBe(0);

  let queryCount = 0;
  const origQuery = q.db.query.bind(q.db);
  q.db.query = ((sql: string) => {
    queryCount++;
    return origQuery(sql);
  }) as typeof q.db.query;

  const byRepo = store.findPendingForRepos(["repo-a", "repo-b", "repo-c", "repo-d", "repo-a"]);
  q.db.query = origQuery;

  expect(queryCount).toBe(1);
  expect(byRepo.size).toBe(2);
  expect(byRepo.get("repo-a")?.id).toBe("a-new-pending");
  expect(byRepo.get("repo-b")).toBeUndefined();
  expect(byRepo.get("repo-c")?.id).toBe("c-pending");
  expect(byRepo.get("repo-d")).toBeUndefined();
});
