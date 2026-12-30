import type { Database } from "bun:sqlite";
import { activeSql, hasTable } from "./schema";

// A single worker replica runs independent timers. Claim synchronously before
// the first await. Persisted workflow state protects work between callbacks.
type Workflow = "batch" | "loop" | "dependency" | "release" | "repair" | "review" | "task";

export class RepoTurns {
  private owners = new Set<string>();
  blocked = (_repo: string, _flow: Workflow) => false;

  planner?: {
    db: Database;
    limit: () => number;
    elapsed?: (repo: string, since: number) => number;
  };
  private waiting = new Set<() => void>();
  async acquire(repo: string, flow: Workflow, current: () => boolean) {
    while (current()) {
      const done = this.claim(repo, flow);
      if (done || !this.planner || !this.owners.size || this.blocked(repo, flow)) return done;
      await new Promise<void>((wake) => this.waiting.add(wake));
    }
  }
  claim(repo: string, flow: Workflow) {
    if (this.owners.has(repo) || this.blocked(repo, flow)) return;
    const release =
      this.planner && reserveProject(this.planner.db, repo, flow, this.planner.limit());
    if (this.planner && !release) return;
    this.owners.add(repo);
    return () => {
      if (!this.owners.delete(repo)) return;
      release?.();
      for (const wake of this.waiting) wake();
      this.waiting.clear();
    };
  }
}

import { activeProjectBatch, runningRoutine } from "./project-evidence";
import { independentReview, pcCapacity, reserveProject } from "./project-planner";

export { activeProjectBatch, runningRoutine } from "./project-evidence";

// A PC offer can predate a batch. Check again inside the claim transaction,
// since the worker may have advanced during the PC's GitHub preflight.
export function pcReviewBlocked(
  db: Database,
  repo: string,
  pr?: number,
  offered?: number,
  identity?: string,
  kind?: string,
) {
  const independent = !!(pr && identity && independentReview(db, repo, pr, identity));
  if (!pcCapacity(db, repo, offered, independent, kind)) return true;
  const group = activeProjectBatch(db, repo);
  if (group && (independent || !group.members.some((m) => m.pr === pr))) return true;
  if (
    !independent &&
    hasTable(db, "loop_busy") &&
    db.query("SELECT 1 FROM loop_busy WHERE repo=?").get(repo)
  )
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
