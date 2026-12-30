import type { Database } from "bun:sqlite";
import { legacyGroup } from "./project-registry";
import { hasTable } from "./schema";
export function activeBookmarkGroup(db: Database, repo: string) {
  if (!hasTable(db, "bookmark_groups")) return;
  if (hasTable(db, "project_registry")) {
    const group = db
      .query<{ active: string }, [string]>(
        `SELECT json_extract(data,'$.active') active FROM bookmark_groups JOIN loop_imports USING(workspace) WHERE repo=?`,
      )
      .get(repo);
    if (group?.active)
      return JSON.parse(group.active) as { pr?: number; members: { pr: number }[] };
    return;
  }
  if (repo !== legacyGroup) return;
  const row = db
    .query<{ active: string }, []>(
      "SELECT json_extract(data,'$.active') active FROM bookmark_groups WHERE json_extract(data,'$.active') IS NOT NULL LIMIT 1",
    )
    .get();
  if (row) return JSON.parse(row.active) as { pr?: number; members: { pr: number }[] };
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
