import type { Database } from "bun:sqlite";
import { type Board, type LoopTask, occupiesTurn, ownRepo, soleLoopTask } from "./loop-api";
import {
  activeDependencySql,
  activeProjectBatch,
  activeProjectBatches,
  dependencyCutoff,
  runningBotReview,
  runningRoutine,
  runningRoutines,
  uncertainWriteMs,
} from "./project-evidence";
import { verifiedProjects } from "./project-registry";
import { feedbackField, reviewMessages } from "./review/contract";
import { fingerprint } from "./review/receipts";
import { rolloutPhase } from "./rollout-guard";
import { activeSql, hasTable, tableNames } from "./schema";

export type ProjectWork = {
  repo: string;
  stage: string;
  pr?: number;
};
type BackgroundWork = ProjectWork & {
  flow: "task" | "release";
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
  flow: string | null;
};
const entries = (db: Database) =>
  db
    .query<Entry, []>(
      "SELECT r.* FROM project_registry r JOIN loop_imports i USING(repo,workspace) WHERE r.status='ready' ORDER BY last_turn,r.rowid",
    )
    .all();

export function taskRoutine(kind: string) {
  return kind === "routine-selection" || kind === "review";
}

function claimedGroups(db: Database, now: number) {
  return new Set(
    db
      .query<{ repo: string }, [number]>("SELECT repo FROM pc_group_claims WHERE expires>?")
      .all(now)
      .map((row) => row.repo),
  );
}

function projectEvidence(db: Database, now: number, claims?: Set<string>, tables = tableNames(db)) {
  claims ??= tables.has("pc_group_claims") ? claimedGroups(db, now) : new Set<string>();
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
  const releases = new Map(
    tables.has("releases")
      ? db
          .query<{ repo: string; state: string }, []>(
            "SELECT repo,json_extract(data,'$.state') state FROM releases WHERE json_extract(data,'$.state') NOT IN ('done','skipped','failed','blocked') AND json_extract(data,'$.state') IN ('creating','checking','merging','monitoring')",
          )
          .all()
          .map((r) => [r.repo, r])
      : [],
  );
  const routines = runningRoutines(db, now, tables);
  const projectBatches = activeProjectBatches(db, tables);
  const busyRepos = new Set(
    tables.has("loop_busy")
      ? db
          .query<{ repo: string }, []>("SELECT repo FROM loop_busy")
          .all()
          .map((r) => r.repo)
      : [],
  );
  return { tables, batches, claims, releases, routines, projectBatches, busyRepos };
}

// Only active and reserved PR work consumes global capacity. Other work
// still owns the project and must be checked again at pickup.
export function projectUsage(db: Database, now = Date.now(), claims?: Set<string>) {
  const active: ProjectWork[] = [],
    reserved: string[] = [],
    background: BackgroundWork[] = [],
    locked: string[] = [];
  const usage = { active, reserved, background, locked };
  const tables = tableNames(db);
  if (!tables.has("project_registry")) return usage;
  const {
    batches,
    releases,
    claims: held,
    routines,
    projectBatches,
    busyRepos,
  } = projectEvidence(db, now, claims, tables);
  const paused = new Set(
    tables.has("pauses")
      ? db
          .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
          .all()
          .map((r) => r.scope)
      : [],
  );
  const unknownOrders = new Set(
    tables.has("loop_orders")
      ? db
          .query<{ repo: string }, []>(
            "SELECT DISTINCT repo FROM loop_orders WHERE state='UNKNOWN'",
          )
          .all()
          .map((r) => r.repo)
      : [],
  );
  const queuedPC =
    projectBatches.size > 0 && tables.has("loop_pc")
      ? new Set(
          db
            .query<{ repo: string; pr: number; head: string; base: string; branch: string }, []>(
              "SELECT repo,pr,head,base,branch FROM loop_pc WHERE updated>0 AND pc IS NOT NULL AND NOT coalesce(json_extract(pc,'$.inactive'),0)",
            )
            .all()
            .map((r) => `${r.repo}\0${r.pr}\0${r.head}\0${r.base}\0${r.branch}`),
        )
      : undefined;
  const unbound = new Set(held);
  for (const entry of entries(db)) {
    const { repo, tasks, task_pr, observed } = entry;
    unbound.delete(repo);
    if (paused.has("*") || paused.has(repo)) continue;
    const batch = batches.get(repo);
    const add = (stage: string, pr?: number | null) =>
      active.push({ repo, stage, pr: pr ?? undefined });
    if (tasks > 0) {
      background.push({
        repo,
        flow: "task",
        stage: tasks === 1 ? "Tarea de Stitch" : tasks + " tareas de Stitch",
        tasks,
        pr: task_pr ?? undefined,
        stale: observed < now - 180000,
      });
    }
    // A task can link to a PR without preparing it. Look for independent
    // evidence of review, integration or CI even when the task is active.
    if (batch) {
      if (batch.state === "awaiting" && !batch.session) reserved.push(repo);
      else add(batch.state === "checking" ? "CI" : "Integración", batch.pr);
      continue;
    }
    const job = routines.get(repo);
    const taskJob = job && taskRoutine(job.kind);
    if (job?.state === "sent") {
      if (taskJob) {
        background.push({
          repo,
          flow: "task",
          stage: job.kind === "routine-selection" ? "Selección de tarea" : "Revisión de tarea",
        });
      } else {
        if (job.kind.includes("dependency")) add("Dependabot", job.pr);
        else if (job.kind === "routine-scope") add("Verificación de alcance", job.pr);
        else if (job.kind === "routine-opinion") add("Segunda opinión", job.pr);
        else add(tasks ? reviewMessages.feedbackTitle : "Revisión", job.pr);
        continue;
      }
    }
    const group = projectBatches.get(repo);
    if (group) {
      // A queued PC request protects the group, but only confirmed execution
      // spends a PR turn. Match the exact integration rather than a sibling.
      const queued =
        group.pr &&
        group.head &&
        group.lastPCWait !== undefined &&
        queuedPC?.has(
          `${repo}\0${group.pr}\0${group.head}\0${group.base}\0stitch/integration-${group.id}`,
        );
      if (queued && !(entry.ci_pr === group.pr && entry.ci_at && entry.ci_at > now - 180000)) {
        locked.push(repo);
        if (held.has(repo) || (entry.lease > now && entry.flow !== "task")) reserved.push(repo);
      } else add("Integración conjunta", group.pr);
      continue;
    }
    if (held.has(repo)) {
      reserved.push(repo);
      locked.push(repo);
      continue;
    }
    const release = releases.get(repo);
    if (release) {
      if (release.state === "monitoring")
        background.push({ repo, flow: "release", stage: "Publicación" });
      else add("Publicación");
      continue;
    }
    if (entry.ci_pr && entry.ci_at && entry.ci_at > now - 180000) {
      add("CI", entry.ci_pr);
      continue;
    }
    const bot =
      repo === ownRepo && tables.has("orchestrator_running") && tables.has("metrics")
        ? runningBotReview(db, now)
        : undefined;
    if (bot !== undefined) {
      add(reviewMessages.feedbackTitle, bot);
      continue;
    }
    const review =
      repo === ownRepo && tables.has("metrics") && tables.has("orchestrator_reviews")
        ? db
            .query<
              { num: number; running: number },
              [string, number, number]
            >(`SELECT m.num,json_extract(data,'$.${feedbackField}')='RUNNING' running
        FROM metrics m LEFT JOIN orchestrator_reviews o ON o.num=m.num AND o.sha=json_extract(data,'$.sha')
        WHERE m.repo=? AND json_extract(data,'$.state')='OPEN' AND (json_extract(data,'$.${feedbackField}')='RUNNING'
        OR (json_extract(data,'$.${feedbackField}') IS NULL AND o.requested>CASE WHEN o.comment_id IS NULL THEN ? ELSE ? END)) ORDER BY running DESC LIMIT 1`)
            .get(repo, now - uncertainWriteMs, now - 3600000)
        : null;
    if (review?.running) {
      add(reviewMessages.feedbackTitle, review.num);
      continue;
    }
    if ((entry.lease > now && entry.flow !== "task") || (job && !taskJob) || review)
      reserved.push(repo);
    else if (
      entry.lease > now ||
      job?.state === "unknown" ||
      unknownOrders.has(repo) ||
      (!tasks && busyRepos.has(repo))
    )
      locked.push(repo);
  }
  // Removing an import revokes new offers but cannot cancel a dispatched VM.
  reserved.push(...unbound);
  return usage;
}

export function occupiedSlots(usage: ReturnType<typeof projectUsage>) {
  return usage.active.length + usage.reserved.length;
}

function available(
  db: Database,
  repo: string,
  limit: number,
  flow: string,
  pc?: { independent: boolean },
) {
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
  if (
    flow !== "loop" &&
    usage.locked.includes(repo) &&
    (usage.reserved.includes(repo) || activeProjectBatch(db, repo))
  )
    return false;
  if (usage.reserved.includes(repo) || usage.active.some((a) => a.repo === repo))
    return !pc && flow !== "task";
  const work = usage.background.find((a) => a.repo === repo);
  if (work?.flow === "release") return !pc && flow === "release";
  if (pc) {
    if (usage.locked.includes(repo)) return false;
    if (work && !(pc.independent && work.tasks === 1 && !work.stale)) return false;
  } else if (flow !== "loop" && flow !== "task" && (work || usage.locked.includes(repo)))
    return false;
  return flow === "task" || occupiedSlots(usage) < limit;
}

function prLimit(db: Database) {
  const controls = db
    .query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1")
    .get();
  return controls ? (JSON.parse(controls.data).parallelBatches ?? 4) : 4;
}

// Recheck free turns on each PC poll. Active groups already own their turn.
export function groupOffers(db: Database) {
  const now = Date.now();
  const claims = hasTable(db, "pc_group_claims") ? claimedGroups(db, now) : new Set<string>();
  const usage = projectUsage(db, now, claims);
  let free = prLimit(db) - occupiedSlots(usage);
  return (repo: string) => {
    if (claims.has(repo)) return false;
    if (!usage.locked.includes(repo)) return true;
    if (usage.reserved.includes(repo) || free <= 0) return false;
    free--;
    return true;
  };
}

// The planner omits paused projects and separates PR turns from background work.
// An update has to wait for both, including PC jobs claimed on another connection.
export function busyProjects(db: Database, now: number) {
  const { tables, batches, claims, releases, routines, projectBatches, busyRepos } =
    projectEvidence(db, now);
  const busy = new Set([...claims, ...batches.keys(), ...releases.keys()]);
  const collect = (table: string, query: string, ...params: number[]) => {
    if (tables.has(table))
      for (const row of db.query<{ repo: string }, number[]>(query).all(...params))
        busy.add(row.repo);
  };
  collect(
    "dependency_prs",
    `SELECT repo FROM dependency_prs WHERE ${activeDependencySql}`,
    dependencyCutoff(now),
  );
  collect(
    "loop_pc",
    "SELECT repo FROM loop_pc WHERE updated>? AND pc IS NOT NULL AND NOT coalesce(json_extract(pc,'$.inactive'),0)",
    now - 180000,
  );
  // An accepted task can precede its board entry. Only an explicit removal
  // or a different binding retires that evidence. Keep uncertain sends.
  collect(
    "loop_orders",
    tables.has("project_registry")
      ? `SELECT o.repo FROM loop_orders o LEFT JOIN project_registry r USING(repo)
         WHERE o.state='UNKNOWN' OR (o.state='ACCEPTED' AND
           (r.repo IS NULL OR (r.status!='removed' AND (r.workspace='' OR r.workspace=o.workspace))))`
      : "SELECT repo FROM loop_orders WHERE state IN ('ACCEPTED','UNKNOWN')",
  );
  if (tables.has("project_registry")) {
    for (const entry of db
      .query<Entry & { status: string }, []>("SELECT * FROM project_registry")
      .all()) {
      const { repo, lease, tasks, ci_pr, ci_at, status } = entry;
      if (busy.has(repo)) continue;
      if (
        lease > now ||
        routines.has(repo) ||
        projectBatches.has(repo) ||
        (status !== "removed" &&
          (tasks > 0 || (ci_pr && ci_at && ci_at > now - 180000) || busyRepos.has(repo)))
      )
        busy.add(repo);
    }
  }
  return busy;
}

// Called inside the PC's BEGIN IMMEDIATE, just before replacing the offer.
export function pcCapacity(
  db: Database,
  repo: string,
  offered?: number,
  independent = false,
  kind = "",
) {
  if (!hasTable(db, "project_registry")) return true;
  const now = Date.now();
  const phase = rolloutPhase(db, now);
  if (phase === "deploying") return false;
  // A drain waits for the work already running. Its reviews still have to
  // reach the PC, or the worker would wait for a review it refuses to hand out.
  if (phase === "draining" && !busyProjects(db, now).has(repo)) return false;
  if (
    offered !== undefined &&
    db.query("SELECT 1 FROM project_registry WHERE repo=? AND removed_at>=?").get(repo, offered)
  )
    return false;
  return available(db, repo, prLimit(db), taskRoutine(kind) ? "task" : "review", { independent });
}

export function reserveProject(
  db: Database,
  repo: string,
  flow: string,
  limit: number,
  fromScan = false,
) {
  return db
    .transaction(() => {
      if (
        fromScan &&
        (runningRoutine(db, repo) ||
          (hasTable(db, "pc_group_claims") && claimedGroups(db, Date.now()).has(repo)))
      )
        return;
      if (!available(db, repo, limit, flow)) return;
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
