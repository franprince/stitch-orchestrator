import type { Database } from "bun:sqlite";
import { activeSql, hasTable } from "./schema";

// A single worker replica runs independent timers. Claim synchronously before
// the first await. Persisted workflow state protects work between callbacks.
type Workflow = "batch" | "loop" | "dependency" | "release" | "repair" | "review";

export class RepoTurns {
  private owners = new Set<string>();
  blocked = (_repo: string, _flow: Workflow) => false;

  claim(repo: string, flow: Workflow) {
    if (this.owners.has(repo) || this.blocked(repo, flow)) return;
    this.owners.add(repo);
    return () => this.owners.delete(repo);
  }
}

export function activeBookmarkGroup(db: Database, repo: string) {
  if (repo !== "bookmark-save" || !hasTable(db, "bookmark_groups")) return;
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
      { kind: string; subject: string; pr: number | null; sha: string | null },
      [string, number]
    >(`
  SELECT kind,subject,json_extract(result,'$.pr') pr,json_extract(result,'$.sha') sha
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

// A PC offer can predate a batch. Check again inside the claim transaction,
// since the worker may have advanced during the PC's GitHub preflight.
export function pcReviewBlocked(db: Database, repo: string, pr?: number) {
  const group = activeBookmarkGroup(db, repo);
  if (group && !group.members.some((m) => m.pr === pr)) return true;
  if (hasTable(db, "loop_busy") && db.query("SELECT 1 FROM loop_busy WHERE repo=?").get(repo))
    return true;
  if (
    hasTable(db, "loop_orders") &&
    db.query("SELECT 1 FROM loop_orders WHERE repo=? AND state='UNKNOWN' LIMIT 1").get(repo)
  )
    return true;
  if (runningRoutine(db, repo)) return true;
  if (
    hasTable(db, "batches") &&
    db
      .query(`SELECT 1 FROM batches
    WHERE json_extract(data,'$.repo')=? AND (json_extract(data,'$.state') IN (${activeSql})
    OR (json_extract(data,'$.state') IN ('hold','waiting') AND json_extract(data,'$.pc') IS NOT NULL
      AND json_extract(data,'$.started')>?)) LIMIT 1`)
      .get(repo, Date.now() - 7200000)
  )
    return true;
  if (
    hasTable(db, "releases") &&
    db
      .query(
        "SELECT 1 FROM releases WHERE repo=? AND json_extract(data,'$.state') IN ('creating','checking','merging','monitoring') LIMIT 1",
      )
      .get(repo)
  )
    return true;
  return (
    hasTable(db, "loop_pc") &&
    !!db
      .query(
        "SELECT 1 FROM loop_pc WHERE repo=? AND updated>? AND NOT coalesce(json_extract(pc,'$.inactive'),0)",
      )
      .get(repo, Date.now() - 180000)
  );
}
