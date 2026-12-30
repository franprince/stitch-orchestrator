import type { Database } from "bun:sqlite";
import type { BatchState } from "./project-batch";
import { hasTable } from "./schema";
// Migrate once, with the binding that owned each selection at upgrade time.
// A workspace reused by a different repository cannot inherit its prior state.
export function ensureBatchState(db: Database) {
  if (hasTable(db, "project_batch_state")) return;
  db.transaction(() => {
    if (hasTable(db, "project_batch_state")) return;
    db.run(
      "CREATE TABLE project_batch_state(repo TEXT NOT NULL,workspace TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(repo,workspace))",
    );
    if (hasTable(db, "bookmark_groups") && hasTable(db, "loop_imports"))
      db.run(
        "INSERT INTO project_batch_state SELECT i.repo,g.workspace,g.data FROM bookmark_groups g JOIN loop_imports i USING(workspace)",
      );
  }).immediate();
}

export function batchState(db: Database, repo: string, workspace: string): BatchState | undefined {
  if (!hasTable(db, "project_batch_state")) return;
  const row = db
    .query<{ data: string }, [string, string]>(
      "SELECT data FROM project_batch_state WHERE repo=? AND workspace=?",
    )
    .get(repo, workspace);
  return row ? JSON.parse(row.data) : undefined;
}

export function activeProjectBatch(db: Database, repo: string) {
  if (!hasTable(db, "project_batch_state") || !hasTable(db, "loop_imports")) return;
  const row = db
    .query<{ data: string }, [string]>(
      "SELECT data FROM project_batch_state JOIN loop_imports USING(repo,workspace) WHERE repo=?",
    )
    .get(repo);
  const state: BatchState | undefined = row ? JSON.parse(row.data) : undefined;
  return state?.active;
}

// Both PC claimants and the worker consult the same receipts. Queued offers
// are not running. An unconfirmed submission retains its existing hour lease.
export function runningRoutine(db: Database, repo: string) {
  if (!hasTable(db, "loop_effects")) return;
  return db
    .query<
      {
        state: string;
        created: number;
        kind: string;
        subject: string;
        pr: number | null;
        sha: string | null;
      },
      [string, number]
    >(`
  SELECT state,created,kind,subject,json_extract(result,'$.pr') pr,json_extract(result,'$.sha') sha
  FROM loop_effects e WHERE repo=? AND created>? AND state IN ('sent','unknown')
  AND (kind IN ('routine-review','routine-opinion','routine-selection','routine-dependency','routine-scope')
    OR (kind IN ('review','dependency-review','dependency-diagnosis') AND json_extract(result,'$.claim') IS NOT NULL))
  AND (state='unknown' OR json_extract(result,'$.session') IS NOT NULL OR json_extract(result,'$.claim') IS NOT NULL)
  AND json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.decision') IS NULL
  AND json_extract(result,'$.empty') IS NULL AND json_extract(result,'$.failed') IS NULL
  AND e.rowid=(SELECT rowid FROM loop_effects WHERE repo=e.repo AND kind=e.kind AND subject=e.subject ORDER BY created DESC,rowid DESC LIMIT 1)
  ORDER BY created,rowid LIMIT 1`)
    .get(repo, Date.now() - 3600000);
}
