import type { Database } from "bun:sqlite";

export const SCHEMA_VERSION = 1;

export const activeSql = "'awaiting','checking','merging','closing'";
export const pendingSql = "'retryQueued','requeued'";
export const activePendingSql = `${activeSql},${pendingSql}`;

export function hasTable(db: Database, name: string): boolean {
  return !!db
    .query<{ 1: number }, [string]>("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
}

export function tableNames(db: Database): Set<string> {
  return new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
}

export function schemaVersion(db: Database): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

export function ensureQueueSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS jobs(
      repo TEXT, num INTEGER, sha TEXT, title TEXT, created TEXT,
      draft INTEGER, active INTEGER, state TEXT DEFAULT 'queued', session TEXT,
      PRIMARY KEY(repo,num,sha)
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_active_queue
      ON jobs(created, repo, num)
      WHERE active=1 OR state IN ('starting','running','unknown');
    CREATE INDEX IF NOT EXISTS idx_jobs_in_flight
      ON jobs(state)
      WHERE state IN ('starting','running','unknown');
    CREATE INDEX IF NOT EXISTS idx_jobs_repo_active
      ON jobs(repo)
      WHERE active=1;
    CREATE TABLE IF NOT EXISTS syncs(repo TEXT PRIMARY KEY, synced TEXT);
  `);
}

// Queue-only commands never advertise a complete worker migration.
export function ensureWorkerSchema(db: Database): void {
  db.transaction(() => {
    const version = schemaVersion(db);
    if (version > SCHEMA_VERSION) throw Error("Unsupported worker schema version");
    ensureQueueSchema(db);
    db.run(`
    CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS open_integrations(repo TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pr_retirements(
      repo TEXT,pr INTEGER,head TEXT,requested INTEGER,PRIMARY KEY(repo,pr,head)
    );
    CREATE TABLE IF NOT EXISTS pr_eligibility(repo TEXT, num INTEGER, sha TEXT, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(repo, num, sha));
    CREATE INDEX IF NOT EXISTS idx_pr_eligibility_updated
      ON pr_eligibility(updated);
    CREATE INDEX IF NOT EXISTS idx_batches_repo_state
      ON batches(json_extract(data, '$.repo'), json_extract(data, '$.state'));
    CREATE INDEX IF NOT EXISTS idx_batches_repo
      ON batches(json_extract(data, '$.repo'));
    CREATE INDEX IF NOT EXISTS idx_batches_started
      ON batches(json_extract(data, '$.started'), json_extract(data, '$.repo'));
    CREATE INDEX IF NOT EXISTS idx_batches_repo_started
      ON batches(json_extract(data, '$.repo'), json_extract(data, '$.started') DESC);
    CREATE INDEX IF NOT EXISTS idx_batches_active_pending
      ON batches(json_extract(data, '$.state'), json_extract(data, '$.repo'))
      WHERE json_extract(data, '$.state') IN (${activePendingSql});
  `);
    if (version < SCHEMA_VERSION) db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}
