import type { Database } from "bun:sqlite";
import { activeBookmarkGroup, runningRoutine } from "./project-evidence";
import { verifiedProjects } from "./project-registry";
import { activeSql, hasTable } from "./schema";

export type ProjectWork = {
  repo: string;
  stage: string;
  pr?: number;
  tasks?: number;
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
  mode: string;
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
    if (tasks > 0) {
      active.push({
        repo,
        stage: tasks === 1 ? "Tarea de Stitch" : tasks + " tareas de Stitch",
        tasks,
        pr: task_pr ?? undefined,
        stale: observed < now - 180000,
      });
      continue;
    }
    const job = runningRoutine(db, repo);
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
    const group = activeBookmarkGroup(db, repo);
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
      entry.mode === "protected" && tables.has("metrics") && tables.has("orchestrator_reviews")
        ? db
            .query<
              { num: number; running: number },
              [string, number]
            >(`SELECT m.num,json_extract(data,'$.codexReview')='RUNNING' running
        FROM metrics m LEFT JOIN orchestrator_reviews o ON o.num=m.num AND o.sha=json_extract(data,'$.sha')
        WHERE m.repo=? AND json_extract(data,'$.state')='OPEN' AND (json_extract(data,'$.codexReview')='RUNNING'
        OR (json_extract(data,'$.codexReview') IS NULL AND o.requested>?)) ORDER BY running DESC LIMIT 1`)
            .get(repo, now - 3600000)
        : null;
    if (review?.running) {
      add("Revisión de Codex", review.num);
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

function available(db: Database, repo: string, limit: number, pc: boolean) {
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
  const { active, reserved } = projectUsage(db);
  if (active.some((a) => a.repo === repo) || reserved.includes(repo)) return !pc;
  return active.length + reserved.length < limit;
}

// Called inside the PC's BEGIN IMMEDIATE, just before replacing the offer.
export function pcCapacity(db: Database, repo: string, offered?: number) {
  if (!hasTable(db, "project_registry")) return true;
  if (
    offered !== undefined &&
    db.query("SELECT 1 FROM project_registry WHERE repo=? AND removed_at>=?").get(repo, offered)
  )
    return false;
  const controls = db
    .query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1")
    .get();
  return available(db, repo, controls ? (JSON.parse(controls.data).parallelBatches ?? 4) : 4, true);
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

export function recordTasks(db: Database, repo: string, items: { state: string; pr?: number }[]) {
  if (!hasTable(db, "project_registry")) return;
  const tasks = items.filter((t) => ["ACTIVE", "RUNNING", "IN_PROGRESS"].includes(t.state));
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
