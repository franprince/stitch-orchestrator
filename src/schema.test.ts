import { expect, test } from "bun:test";
import { pcWait } from "./pc-ci";
import { requests } from "./pc-queue";
import { Queue } from "./queue";
import { ReviewControls } from "./quota";
import {
  ensureQueueSchema,
  ensureWorkerSchema,
  hasTable,
  SCHEMA_VERSION,
  schemaVersion,
} from "./schema";
import type { Batch } from "./worker";

const sha = "a".repeat(40);
const base = "b".repeat(40);

function makeBatch(id: string, pr: number, state: string, repo = "asaichi-coffee"): Batch {
  return {
    id,
    repo,
    base_sha: base,
    items: [{ pr, head_sha: sha, paths: ["src/a.ts"] }],
    attempt: 1,
    started: 1,
    state,
    reviewVerdict: "ok",
    session: "cse_1",
    pr,
    head: sha,
    message: pcWait,
    pc: { run: 10, attempt: 1, checkIds: [101] },
  };
}

test("schema helpers initialize core tables, set user_version, and are idempotent", () => {
  const { db } = new Queue();
  expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  expect(hasTable(db, "jobs")).toBe(true);
  expect(hasTable(db, "syncs")).toBe(true);
  expect(hasTable(db, "batches")).toBe(false);

  ensureQueueSchema(db);
  ensureWorkerSchema(db);
  ensureWorkerSchema(db);

  expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  expect(hasTable(db, "batches")).toBe(true);
  expect(hasTable(db, "open_integrations")).toBe(true);
  expect(hasTable(db, "pr_retirements")).toBe(true);
  expect(hasTable(db, "pr_eligibility")).toBe(true);
  expect(hasTable(db, "nonexistent_table")).toBe(false);
});

test("pc-queue requests uses idx_batches_repo_state and avoids parsing historical batches", () => {
  const repo = "asaichi-coffee";
  const { db } = new Queue();
  new ReviewControls(db);
  ensureWorkerSchema(db);

  const insert = db.prepare("INSERT INTO batches(id, data) VALUES(?, ?)");
  for (let i = 1; i <= 500; i++) {
    const state = i % 2 === 0 ? "done" : "superseded";
    insert.run(
      `hist-${i}`,
      JSON.stringify({ ...makeBatch(`hist-${i}`, i, state, repo), pc: undefined }),
    );
  }

  const plan = db
    .query<{ detail: string }, [string]>(
      `EXPLAIN QUERY PLAN
       SELECT rowid, data FROM batches
       WHERE json_extract(data, '$.repo') IN (?)
         AND json_extract(data, '$.state') IN ('hold', 'waiting')
         AND json_extract(data, '$.pc') IS NOT NULL
       ORDER BY rowid DESC`,
    )
    .all(repo)
    .map((r) => r.detail)
    .join(" | ");
  expect(plan).toContain("USING INDEX idx_batches_repo_state");
  expect(plan).not.toMatch(/\bSCAN batches\b/);

  const origParse = JSON.parse;
  let batchParses = 0;
  JSON.parse = ((
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown,
  ) => {
    const result = origParse(text, reviver);
    batchParses += Number(typeof result === "object" && result !== null && "base_sha" in result);
    return result;
  }) as typeof JSON.parse;
  try {
    expect(requests(db, [repo])).toEqual([]);
    expect(batchParses).toBe(0);
  } finally {
    JSON.parse = origParse;
  }

  // Active waiting-on-PC batch is returned.
  insert.run("active-wait", JSON.stringify(makeBatch("active-wait", 900, "hold", repo)));
  const found = requests(db, [repo]);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ pr: 900, head: sha, base });

  // Older waiting-on-PC batch is suppressed when a newer batch touches the same PR.
  insert.run(
    "newer-done",
    JSON.stringify({ ...makeBatch("newer-done", 900, "done", repo), pc: undefined }),
  );
  expect(requests(db, [repo])).toEqual([]);
});
