import type { Database } from "bun:sqlite";
import { ownRepo } from "./loop-api";
import type { BatchState } from "./project-batch";
import { hasTable } from "./schema";

const runningStates = ["sync", "review", "waiting", "diagnosing"];
export const runningDependency = (status: string) => runningStates.includes(status);
export const runningDependencySql = runningStates.map((status) => `'${status}'`).join(",");
export const activeDependencySql = `status IN (${runningDependencySql}) AND updated>?`;
export const dependencyCutoff = (now: number) => now - 3 * 60_000;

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

export function importedBatchState(
  db: Database,
  repo: string,
  tables?: Set<string>,
): BatchState | undefined {
  if (
    tables
      ? !tables.has("project_batch_state") || !tables.has("loop_imports")
      : !hasTable(db, "project_batch_state") || !hasTable(db, "loop_imports")
  )
    return;
  const row = db
    .query<{ data: string }, [string]>(
      "SELECT data FROM project_batch_state JOIN loop_imports USING(repo,workspace) WHERE repo=?",
    )
    .get(repo);
  return row ? JSON.parse(row.data) : undefined;
}

// Source checks precede publication, when there is no batch record yet.
// Re-read the binding and exact revision under the same write lock.
export function recordSourceCheck(
  db: Database,
  repo: string,
  pr: number,
  sha: string,
  pending: boolean,
) {
  db.transaction(() => {
    const state = importedBatchState(db, repo);
    const member = state?.turn?.find((m) => m.pr === pr && m.sha === sha);
    if (!member || state?.active || (!pending && !member.sourceCI)) return;
    if (pending) member.sourceCI = { observed: Date.now() };
    else delete member.sourceCI;
    db.run(
      "UPDATE project_batch_state SET data=? WHERE repo=? AND workspace=(SELECT workspace FROM loop_imports WHERE repo=?)",
      [JSON.stringify(state), repo, repo],
    );
  }).immediate();
}

export function activeProjectBatch(db: Database, repo: string) {
  return importedBatchState(db, repo)?.active;
}

export function activeProjectBatches(db: Database, tables?: Set<string>) {
  const active = new Map<string, NonNullable<BatchState["active"]>>();
  if (
    tables
      ? !tables.has("project_batch_state") || !tables.has("loop_imports")
      : !hasTable(db, "project_batch_state") || !hasTable(db, "loop_imports")
  )
    return active;
  const rows = db
    .query<{ repo: string; data: string }, []>(
      "SELECT repo,data FROM project_batch_state JOIN loop_imports USING(repo,workspace) WHERE json_extract(data,'$.active') IS NOT NULL",
    )
    .all();
  for (const row of rows) {
    const state: BatchState = JSON.parse(row.data);
    if (state.active) active.set(row.repo, state.active);
  }
  return active;
}

// Only the worker reconciles holds, expiry and head changes. Readers outside
// the Loop cycle use liveSelection, which never infers a free project from
// the selection's own age.
export function selectedMembers(state?: BatchState) {
  if (state?.active) return state.active.members;
  const solo = state?.separate?.[0];
  if (solo) return [state?.turn?.find((m) => m.pr === solo.pr) ?? solo];
  return state?.turn ?? [];
}

// A lost protected POST must use wall time, even across pauses.
export const uncertainWriteMs = 15 * 60_000;

// Only the Loop cycle expires or releases a selection. Once Loop can no
// longer advance a project, nothing else would return it to the other workers.
// Count from the first poll that found Loop unable, never from the last pass,
// so a restart, a slow poll or a rate limit cannot release a live selection.
export const selectionStaleMs = 15 * 60_000;

function idleTable(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS project_selection_idle(repo TEXT NOT NULL,workspace TEXT NOT NULL,since INTEGER NOT NULL,PRIMARY KEY(repo,workspace))",
  );
}

export function selectionIdle(db: Database, repo: string, now: number) {
  if (!hasTable(db, "loop_imports")) return;
  idleTable(db);
  db.run(
    "INSERT OR IGNORE INTO project_selection_idle SELECT repo,workspace,? FROM loop_imports WHERE repo=?",
    [now, repo],
  );
}

export function selectionAdvancing(db: Database, repo: string) {
  if (hasTable(db, "project_selection_idle"))
    db.run("DELETE FROM project_selection_idle WHERE repo=?", [repo]);
}

function idleExpired(since: number | null | undefined, now: number) {
  return since != null && now - since >= selectionStaleMs;
}

// Read selections once per dashboard snapshot, including projects without
// linked rows. Older databases may predate the idle timer or the planner.
export function liveSelections(db: Database, now = Date.now()) {
  const selections = new Map<string, ReturnType<typeof selectedMembers>>();
  const tables = new Set(
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('loop_imports','project_batch_state','project_selection_idle')",
      )
      .all()
      .map((t) => t.name),
  );
  if (!tables.has("loop_imports") || !tables.has("project_batch_state")) return selections;
  const idle = tables.has("project_selection_idle");
  const rows = db
    .query<{ repo: string; data: string; since: number | null }, []>(
      `SELECT repo,data,${idle ? "since" : "NULL"} AS since FROM project_batch_state JOIN loop_imports USING(repo,workspace) ${idle ? "LEFT JOIN project_selection_idle USING(repo,workspace)" : ""}`,
    )
    .all();
  for (const row of rows) {
    const state: BatchState = JSON.parse(row.data);
    if (state.active || !idleExpired(row.since, now))
      selections.set(row.repo, selectedMembers(state));
  }
  return selections;
}

// An integrating batch keeps its sources even if Loop cannot advance.
export function liveSelection(
  db: Database,
  repo: string,
  now = Date.now(),
  ...rest: [state?: BatchState, tables?: Set<string>]
) {
  const state = rest.length > 0 ? rest[0] : importedBatchState(db, repo);
  const tables = rest[1];
  const members = selectedMembers(state);
  if (
    state?.active ||
    !members.length ||
    (tables ? !tables.has("project_selection_idle") : !hasTable(db, "project_selection_idle"))
  )
    return members;
  const idle = db
    .query<{ since: number }, [string]>(
      "SELECT i.since FROM project_selection_idle i JOIN loop_imports USING(repo,workspace) WHERE repo=?",
    )
    .get(repo);
  return idleExpired(idle?.since, now) ? [] : members;
}

// An unlinked PR may use an idle project, but cannot join an existing selection.
export function selectionAllows(
  members: ReturnType<typeof selectedMembers>,
  num: number,
  sha: string,
) {
  return !members.length || members.some((m) => m.pr === num && m.sha === sha);
}

// External writers must receive the entire reviewed selection. A filtered
// queue can temporarily omit a member whose own checks are still pending.
export function completeSelection(
  db: Database,
  repo: string,
  items: { pr: number; head_sha: string }[],
) {
  const state = importedBatchState(db, repo);
  if (state?.active) return false;
  const members = liveSelection(db, repo, Date.now(), state);
  return (
    !members.length ||
    (items.length === (state?.selectedCount ?? members.length) &&
      items.length === members.length &&
      members.every((m) => items.some((i) => i.pr === m.pr && i.head_sha === m.sha)))
  );
}

export function queueReason(members: { pr: number }[]) {
  return "En cola. El proyecto termina primero " + members.map((m) => "#" + m.pr).join(", ") + ".";
}

// Use the same freshness window as running CI. A new head or a closed PR
// supersedes this observation even if GitHub has not updated the summary.
export function runningBotReview(db: Database, now: number) {
  if (!hasTable(db, "orchestrator_running") || !hasTable(db, "metrics")) return;
  return db
    .query<
      { num: number },
      [string, number]
    >(`SELECT r.num FROM orchestrator_running r JOIN metrics m ON m.repo=? AND m.num=r.num
      WHERE r.observed>? AND json_extract(m.data,'$.state')='OPEN'
        AND json_extract(m.data,'$.sha')=r.sha ORDER BY r.observed DESC LIMIT 1`)
    .get(ownRepo, now - 180000)?.num;
}

type RunningRoutine = {
  state: string;
  created: number;
  kind: string;
  id: string;
  subject: string;
  pr: number | null;
  sha: string | null;
};

const runningRoutineSelect =
  "SELECT id,state,created,kind,subject,json_extract(result,'$.pr') pr,json_extract(result,'$.sha') sha";
const runningRoutineWhere = `created>? AND state IN ('sent','unknown')
  AND (kind IN ('routine-review','routine-opinion','routine-selection','routine-dependency','routine-scope')
    OR (kind IN ('review','dependency-review','dependency-diagnosis') AND json_extract(result,'$.claim') IS NOT NULL))
  AND (state='unknown' OR json_extract(result,'$.session') IS NOT NULL OR json_extract(result,'$.claim') IS NOT NULL)
  AND json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.decision') IS NULL
  AND json_extract(result,'$.empty') IS NULL AND json_extract(result,'$.failed') IS NULL
  AND e.rowid=(SELECT rowid FROM loop_effects WHERE repo=e.repo AND kind=e.kind AND subject=e.subject ORDER BY created DESC,rowid DESC LIMIT 1)`;

// Both PC claimants and the worker consult the same receipts. Queued offers
// are not running. An unconfirmed submission retains its existing hour lease.
export function runningRoutine(db: Database, repo: string, tables?: Set<string>) {
  if (tables ? !tables.has("loop_effects") : !hasTable(db, "loop_effects")) return;
  return db
    .query<RunningRoutine, [string, number]>(
      `${runningRoutineSelect} FROM loop_effects e WHERE repo=? AND ${runningRoutineWhere} ORDER BY created,rowid LIMIT 1`,
    )
    .get(repo, Date.now() - 3600000);
}

export function runningRoutines(db: Database, now = Date.now(), tables?: Set<string>) {
  const routines = new Map<string, RunningRoutine>();
  if (tables ? !tables.has("loop_effects") : !hasTable(db, "loop_effects")) return routines;
  const rows = db
    .query<RunningRoutine & { repo: string }, [number]>(
      `${runningRoutineSelect},repo FROM loop_effects e WHERE ${runningRoutineWhere} ORDER BY e.created,e.rowid`,
    )
    .all(now - 3600000);
  for (const { repo, ...routine } of rows) {
    if (!routines.has(repo)) routines.set(repo, routine);
  }
  return routines;
}
