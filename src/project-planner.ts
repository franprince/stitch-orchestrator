import type { Database } from "bun:sqlite";
import { type Board, type LoopTask, occupiesTurn, ownRepo, soleLoopTask } from "./loop-api";
import { activeProjectBatch, runningRoutine } from "./project-evidence";
import { verifiedProjects } from "./project-registry";
import { feedbackField, reviewMessages } from "./review/contract";
import { fingerprint } from "./review/receipts";
import { activeSql, hasTable } from "./schema";

export type ProjectWork = {
  repo: string;
  stage: string;
  pr?: number;
  tasks?: number;
  reviewPR?: number;
  stale?: boolean;
};
type Entry = {
  repo: string;
  tasks: number;
  task_pr: number | null;
  ci_at: number | null;
  ci_pr: number | null;
  observed: number;
  lease: number;
  flow: string | null;
};
const entries = (db: Database) =>
  db
    .query<Entry, []>(
      "SELECT r.* FROM project_registry r JOIN loop_imports i USING(repo,workspace) WHERE r.status='ready' ORDER BY last_turn,r.rowid",
    )
    .all();

// Reconstruct ownership from the same receipts used at pickup. Never turn
// a queued offer, a polling callback or an uncertain send into activity.
export function projectUsage(db: Database, now = Date.now()) {
  const active: ProjectWork[] = [],
    reserved: string[] = [];
  if (!hasTable(db, "project_registry")) return { active, reserved };
  const tables = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name),
  );
  const paused = new Set(
    tables.has("pauses")
      ? db
          .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
          .all()
          .map((r) => r.scope)
      : [],
  );
  const batches = new Map(
    tables.has("batches")
      ? db
          .query<{ repo: string; pr: number; state: string; session?: string }, []>(
            `SELECT json_extract(data,'$.repo') repo,json_extract(data,'$.pr') pr,json_extract(data,'$.state') state,json_extract(data,'$.session') session FROM batches WHERE json_extract(data,'$.state') IN (${activeSql})`,
          )
          .all()
          .map((b) => [b.repo, b])
      : [],
  );
  for (const entry of entries(db)) {
    const { repo, tasks, task_pr, observed } = entry;
    if (paused.has("*") || paused.has(repo)) continue;
    const batch = batches.get(repo);
    const add = (stage: string, pr?: number | null) =>
      active.push({ repo, stage, pr: pr ?? undefined });
    if (batch) {
      if (batch.state === "awaiting" && !batch.session) reserved.push(repo);
      else add(batch.state === "checking" ? "CI" : "Integración", batch.pr);
      continue;
    }
    const job = runningRoutine(db, repo);
    if (tasks > 0) {
      const reviewPR =
        (job?.state === "sent" && job.kind === "routine-review" && job.pr) || undefined;
      active.push({
        repo,
        stage: tasks === 1 ? "Tarea de Stitch" : tasks + " tareas de Stitch",
        tasks,
        reviewPR,
        pr: task_pr ?? undefined,
        stale: observed < now - 180000,
      });
      continue;
    }
    if (job?.state === "sent") {
      add(
        job.kind === "routine-selection"
          ? "Selección de tarea"
          : job.kind.includes("dependency")
            ? "Dependabot"
            : job.kind === "routine-scope"
              ? "Verificación de alcance"
              : job.kind === "routine-opinion"
                ? "Segunda opinión"
                : "Revisión",
        job.pr,
      );
      continue;
    }
    const group = activeProjectBatch(db, repo);
    if (group) {
      add("Integración conjunta", group.pr);
      continue;
    }
    const release =
      tables.has("releases") &&
      db
        .query(
          "SELECT 1 FROM releases WHERE repo=? AND json_extract(data,'$.state') IN ('creating','checking','merging','monitoring') LIMIT 1",
        )
        .get(repo);
    if (release) {
      add("Publicación");
      continue;
    }
    if (entry.ci_pr && entry.ci_at && entry.ci_at > now - 180000) {
      add("CI", entry.ci_pr);
      continue;
    }
    const review =
      repo === ownRepo && tables.has("metrics") && tables.has("orchestrator_reviews")
        ? db
            .query<
              { num: number; running: number },
              [string, number]
            >(`SELECT m.num,json_extract(data,'$.${feedbackField}')='RUNNING' running
        FROM metrics m LEFT JOIN orchestrator_reviews o ON o.num=m.num AND o.sha=json_extract(data,'$.sha')
        WHERE m.repo=? AND json_extract(data,'$.state')='OPEN' AND (json_extract(data,'$.${feedbackField}')='RUNNING'
        OR (json_extract(data,'$.${feedbackField}') IS NULL AND o.requested>?)) ORDER BY running DESC LIMIT 1`)
            .get(repo, now - 3600000)
        : null;
    if (review?.running) {
      add(reviewMessages.feedbackTitle, review.num);
      continue;
    }
    if (
      entry.lease > now ||
      job ||
      review ||
      (tables.has("loop_orders") &&
        db.query("SELECT 1 FROM loop_orders WHERE repo=? AND state='UNKNOWN' LIMIT 1").get(repo)) ||
      (tables.has("loop_busy") && db.query("SELECT 1 FROM loop_busy WHERE repo=?").get(repo))
    )
      reserved.push(repo);
  }
  return { active, reserved };
}

export function occupiedSlots(usage: ReturnType<typeof projectUsage>) {
  return usage.active.reduce((n, p) => n + (p.reviewPR ? 2 : 1), usage.reserved.length);
}

function available(db: Database, repo: string, limit: number, pc: boolean, independent = false) {
  const entry = db
    .query<{ lease: number }, [string]>(
      "SELECT lease FROM project_registry JOIN loop_imports USING(repo,workspace) WHERE repo=? AND status='ready'",
    )
    .get(repo);
  if (!entry || entry.lease > Date.now()) return false;
  if (
    hasTable(db, "pauses") &&
    db.query("SELECT 1 FROM pauses WHERE scope IN ('*',?) AND ended IS NULL").get(repo)
  )
    return false;
  const usage = projectUsage(db);
  const work = usage.active.find((a) => a.repo === repo);
  if (usage.reserved.includes(repo)) return !pc;
  if (work && !(pc && independent && work.tasks === 1 && !work.stale && !work.reviewPR)) return !pc;
  return occupiedSlots(usage) < limit;
}

// Called inside the PC's BEGIN IMMEDIATE, just before replacing the offer.
export function pcCapacity(db: Database, repo: string, offered?: number, independent = false) {
  if (!hasTable(db, "project_registry")) return true;
  if (
    offered !== undefined &&
    db.query("SELECT 1 FROM project_registry WHERE repo=? AND removed_at>=?").get(repo, offered)
  )
    return false;
  const controls = db
    .query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1")
    .get();
  return available(
    db,
    repo,
    controls ? (JSON.parse(controls.data).parallelBatches ?? 4) : 4,
    true,
    independent,
  );
}

export function reserveProject(db: Database, repo: string, flow: string, limit: number) {
  return db
    .transaction(() => {
      if (!available(db, repo, limit, false)) return;
      const until = Date.now() + 180000;
      db.run("UPDATE project_registry SET lease=?,flow=? WHERE repo=?", [until, flow, repo]);
      return () => {
        db.run("UPDATE project_registry SET lease=0,flow=NULL WHERE repo=? AND lease=?", [
          repo,
          until,
        ]);
      };
    })
    .immediate();
}

// Persist only a fingerprint. A new association or a changed task must
// invalidate an offer even if the PR still points to the same commit.
export function reviewIdentity(board: Board, task: LoopTask) {
  return fingerprint(
    board.workspace,
    task.id,
    task.assessment,
    task.pr,
    task.state,
    task.updated,
    task.insights.map((k) => [k, board.etags?.get(k)]),
  );
}

export function independentReviews(board: Board) {
  const active = board.tasks.filter(occupiesTurn);
  if (
    active.length !== 1 ||
    active[0].state !== "ACTIVE" ||
    active[0].ambiguousPR ||
    active[0].remoteArchived
  )
    return [];
  return board.tasks.filter(
    (t) =>
      t.assessment !== active[0].assessment &&
      (t.state === "COMPLETED" || t.state === "FAILED") &&
      soleLoopTask(board, t),
  );
}

export function clearIndependentReviews(db: Database, repo: string) {
  if (hasTable(db, "loop_review_peers"))
    db.run("DELETE FROM loop_review_peers WHERE repo=?", [repo]);
}

// Recheck inside the PC claim transaction. Only a fresh, confirmed task
// permits an independent review. Unknown sends retain their exclusive lock.
export function independentReview(db: Database, repo: string, pr: number, identity: string) {
  if (!hasTable(db, "loop_review_peers") || !hasTable(db, "project_registry")) return false;
  const now = Date.now();
  return !!db
    .query(`SELECT 1 FROM loop_review_peers p JOIN project_registry r USING(repo,workspace)
    WHERE repo=? AND p.pr=? AND p.identity=? AND r.tasks=1 AND r.task_pr IS NOT ?
    AND r.observed>? AND r.observed<=? AND (r.ci_at IS NULL OR r.ci_at<=?)`)
    .get(repo, pr, identity, pr, now - 180000, now, now - 180000);
}

export function recordTasks(
  db: Database,
  repo: string,
  items: { state: string; pr?: number }[],
  board?: Board,
) {
  if (!hasTable(db, "project_registry")) return;
  clearIndependentReviews(db, repo);
  const tasks = items.filter((t) => ["ACTIVE", "RUNNING", "IN_PROGRESS"].includes(t.state));
  if (board && tasks.length === 1) {
    db.run(`CREATE TABLE IF NOT EXISTS loop_review_peers(
      repo TEXT NOT NULL,workspace TEXT NOT NULL,pr INTEGER NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(repo,pr))`);
    const insert = db.query("INSERT INTO loop_review_peers VALUES(?,?,?,?)");
    for (const t of independentReviews(board))
      insert.run(repo, board.workspace, t.pr!, reviewIdentity(board, t));
  }
  db.run("UPDATE project_registry SET tasks=?,task_pr=?,observed=? WHERE repo=?", [
    tasks.length,
    tasks.find((t) => t.pr)?.pr ?? null,
    Date.now(),
    repo,
  ]);
}

export function rotateProjects<T extends { repo: string }>(db: Database, items: T[]) {
  const members = verifiedProjects(db);
  if (!members) return items;
  const positions = new Map(members.map(({ repo, last_turn }) => [repo, last_turn]));
  return items
    .slice()
    .sort((a, b) => (positions.get(a.repo) ?? Infinity) - (positions.get(b.repo) ?? Infinity));
}
export function dispatched(db: Database, repo: string) {
  if (hasTable(db, "project_registry"))
    db.run("UPDATE project_registry SET last_turn=? WHERE repo=?", [Date.now(), repo]);
}
