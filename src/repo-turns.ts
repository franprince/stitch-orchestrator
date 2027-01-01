import type { Database } from "bun:sqlite";
import { activeSql, tableNames } from "./schema";

// A single worker replica runs independent timers. Claim synchronously before
// the first await. Persisted workflow state protects work between callbacks.
type Workflow = "batch" | "loop" | "dependency" | "release" | "repair" | "review" | "task";

export class RepoTurns {
  private owners = new Map<
    string,
    {
      current?: () => boolean;
      effect?: { release: () => void; pending: number; flow: "loop" | "task" };
    }
  >();
  get busy() {
    return this.owners.size > 0;
  }
  blocked = (_repo: string, _flow: Workflow) => false;

  planner?: {
    db: Database;
    limit: () => number;
    elapsed?: (repo: string, since: number) => number;
  };
  private waiting = new Set<() => void>();
  async acquire(repo: string, request: Workflow | "scan", current: () => boolean) {
    const flow = request === "scan" ? "loop" : request;
    while (current()) {
      const done = this.enter(repo, flow, request === "scan" ? current : undefined);
      if (done || !this.planner || !this.owners.size || this.blocked(repo, flow)) return done;
      await new Promise<void>((wake) => this.waiting.add(wake));
    }
  }

  // The worker keeps its local mutex during discovery. The PC can take a
  // queued offer right up to the transaction that authorizes a real send.
  reserveLoop(repo: string, flow: "task" | "loop") {
    const owner = this.owners.get(repo);
    if (!this.planner) return () => {};
    if (!owner) return;
    if (!owner.current) return () => {}; // Already leased by a task-only pass.
    if (!owner.current() || this.blocked(repo, flow)) return;
    // One operation can update several insights concurrently.
    if (!owner.effect) {
      const { db, limit } = this.planner;
      const release = reserveProject(db, repo, flow, limit(), true);
      if (!release) return;
      owner.effect = { release, pending: 0, flow };
    }
    const effect = owner.effect;
    if (flow !== effect.flow || (flow !== "task" && effect.pending)) return;
    effect.pending++;
    return () => {
      if (--effect.pending === 0) {
        effect.release();
        delete owner.effect;
      }
    };
  }

  claim(repo: string, flow: Workflow) {
    return this.enter(repo, flow);
  }

  private enter(repo: string, flow: Workflow, current?: () => boolean) {
    if (this.owners.has(repo) || this.blocked(repo, flow)) return;
    let release: (() => void) | undefined;
    if (!current && this.planner) {
      release = reserveProject(this.planner.db, repo, flow, this.planner.limit());
      if (!release) return;
    }
    this.owners.set(repo, { current });
    return () => {
      if (!this.owners.delete(repo)) return;
      release?.();
      for (const wake of this.waiting) wake();
      this.waiting.clear();
    };
  }
}

import { importedBatchState, liveSelection, runningRoutine } from "./project-evidence";
import { independentReview, pcCapacity, reserveProject } from "./project-planner";

export { activeProjectBatch, runningRoutine } from "./project-evidence";

// A PC offer can predate a batch. Check again inside the claim transaction,
// since the worker may have advanced during the PC's GitHub preflight.
export function pcReviewBlocked(
  db: Database,
  repo: string,
  pr?: number,
  {
    offered,
    identity,
    kind,
    sha,
  }: { offered?: number; identity?: string; kind?: string; sha?: string } = {},
) {
  const independent = !!(pr && identity && independentReview(db, repo, pr, identity));
  if (!pcCapacity(db, repo, offered, independent, kind)) return true;
  const tables = tableNames(db);
  const now = Date.now();
  const state = importedBatchState(db, repo, tables);
  const selected = liveSelection(db, repo, now, state, tables);
  if (state?.active && independent) return true;
  if (state && kind === "routine-review" && !selected.length) return true;
  if (
    selected.length &&
    (pr !== undefined || state?.active) &&
    !selected.some((m) => m.pr === pr && (!sha || m.sha === sha))
  )
    return true;
  if (
    !independent &&
    tables.has("loop_busy") &&
    db.query("SELECT 1 FROM loop_busy WHERE repo=?").get(repo)
  )
    return true;
  if (
    tables.has("loop_orders") &&
    db.query("SELECT 1 FROM loop_orders WHERE repo=? AND state='UNKNOWN' LIMIT 1").get(repo)
  )
    return true;
  if (runningRoutine(db, repo, tables)) return true;
  if (
    tables.has("batches") &&
    db
      .query(`SELECT 1 FROM batches
    WHERE json_extract(data,'$.repo')=? AND (json_extract(data,'$.state') IN (${activeSql})
    OR (json_extract(data,'$.state') IN ('hold','waiting') AND json_extract(data,'$.pc') IS NOT NULL
      AND json_extract(data,'$.started')>?)) LIMIT 1`)
      .get(repo, now - 7200000)
  )
    return true;
  if (
    tables.has("releases") &&
    db
      .query(
        "SELECT 1 FROM releases WHERE repo=? AND json_extract(data,'$.state') NOT IN ('done','skipped','failed','blocked') AND json_extract(data,'$.state') IN ('creating','checking','merging','monitoring') LIMIT 1",
      )
      .get(repo)
  )
    return true;
  return (
    tables.has("loop_pc") &&
    !!db
      .query(
        "SELECT 1 FROM loop_pc WHERE repo=? AND updated>? AND NOT coalesce(json_extract(pc,'$.inactive'),0)",
      )
      .get(repo, now - 180000)
  );
}
