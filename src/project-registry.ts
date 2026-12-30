import type { Database } from "bun:sqlite";
import { hasTable } from "./schema";

export type Integration = "batch" | "protected" | "group" | "individual";
type Registration = {
  repo: string;
  workspace: string;
  mode: Integration;
  last_turn: number;
  removed_at: number;
  status: "pending" | "ready" | "readonly" | "conflict" | "removed";
};

export function registrations(db: Database, includeRemoved = false) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<Registration, []>(
      `SELECT repo,workspace,mode,status,last_turn,removed_at FROM project_registry
       ${includeRemoved ? "" : "WHERE status!='removed'"} ORDER BY rowid`,
    )
    .all();
}

// A registry with zero members is authoritative too. Never fall back to
// deployment flags after the initial import, even during a failed refresh.
export function verifiedProjects(db: Database) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<Registration, []>(
      "SELECT r.repo,r.workspace,r.status,r.mode,r.last_turn,r.removed_at FROM project_registry r JOIN loop_imports i USING(repo,workspace) WHERE status='ready' ORDER BY r.last_turn,r.rowid",
    )
    .all();
}

export function integration(db: Database, repo: string) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<{ mode: Integration }, [string]>(
      "SELECT mode FROM project_registry JOIN loop_imports USING(repo,workspace) WHERE repo=? AND status='ready'",
    )
    .get(repo)?.mode;
}

// Only pre-registry databases used a fixed repository for grouped work.
export const legacyGroup = "bookmark-save";
export function groupedIntegration(db: Database, repo: string, mode: Integration | undefined) {
  return mode === "group" || (!mode && repo === legacyGroup && !hasTable(db, "project_registry"));
}

// Remember past direct routes so a paused or removed project can have its
// worker-managed routing variable cleared. Only a live binding can enable it.
function recordRoute(db: Database, repo: string, workspace: string, direct: boolean) {
  if (direct)
    db.run("INSERT OR REPLACE INTO project_routes(repo,workspace,enabled) VALUES(?,?,1)", [
      repo,
      workspace,
    ]);
  else db.run("UPDATE project_routes SET enabled=0 WHERE repo=?", [repo]);
}

export function directRoutes(db: Database) {
  if (!hasTable(db, "project_routes")) return new Set<string>();
  const rows = db
    .query<
      { repo: string },
      []
    >(`SELECT repo FROM project_routes JOIN project_registry USING(repo,workspace)
    JOIN loop_imports USING(repo,workspace)
    WHERE status='ready' AND mode='group' AND enabled=1`)
    .all();
  return new Set(rows.map((r) => r.repo));
}

export function knownRoutes(db: Database) {
  if (!hasTable(db, "project_routes")) return;
  return db
    .query<{ repo: string }, []>("SELECT repo FROM project_routes ORDER BY repo")
    .all()
    .map((r) => r.repo);
}

type Binding = { repo: string; workspace: string };
export type ProjectImport = Binding & {
  status: "ready" | "readonly";
  mode: Integration;
  direct: boolean;
};

export function bindings(db: Database) {
  return db.query<Binding, []>("SELECT repo,workspace FROM loop_imports ORDER BY rowid").all();
}

// Use deployment settings only when creating the registry. A subsequent
// empty registry means the operator removed every project.
export function initializeRegistry(
  db: Database,
  seeds: Iterable<string>,
  native: string[],
  configured: (repo: string) => string,
) {
  db.transaction(() => {
    db.run(
      "CREATE TABLE IF NOT EXISTS project_routes(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL,enabled INTEGER NOT NULL)",
    );
    if (hasTable(db, "project_registry")) return;
    db.run(`CREATE TABLE project_registry(
      repo TEXT PRIMARY KEY, workspace TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
      last_turn INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, flow TEXT,
      tasks INTEGER NOT NULL DEFAULT 0, task_pr INTEGER, observed INTEGER NOT NULL DEFAULT 0,
      removed_at INTEGER NOT NULL DEFAULT 0,ci_pr INTEGER,ci_at INTEGER,completed INTEGER NOT NULL DEFAULT 0)`);
    const saved = new Map(bindings(db).map(({ repo, workspace }) => [repo, workspace]));
    for (const repo of new Set([...seeds, ...saved.keys()])) {
      db.run("INSERT INTO project_registry(repo,workspace,mode,status) VALUES(?,?,?,'pending')", [
        repo,
        configured(repo) || saved.get(repo) || "",
        native.includes(repo) ? "batch" : "individual",
      ]);
    }
  }).immediate();
}

// Manual import, migration and refresh all commit the same verified result.
// Never replace the row containing the planner's leases and history.
function saveProject(db: Database, project: ProjectImport) {
  const { repo, workspace, status, mode, direct } = project;
  db.run(
    `INSERT INTO project_registry(repo,workspace,mode,status) VALUES(?,?,?,?)
    ON CONFLICT(repo) DO UPDATE SET workspace=excluded.workspace,status=excluded.status,mode=excluded.mode`,
    [repo, workspace, mode, status],
  );
  recordRoute(db, repo, workspace, direct);
}

export function refreshProjects(
  db: Database,
  checks: { record: Registration; project?: ProjectImport }[],
) {
  db.transaction(() => {
    const current = db.query(
      "SELECT 1 FROM project_registry WHERE repo=? AND workspace=? AND removed_at=? AND status!='removed'",
    );
    for (const { record, project } of checks) {
      const { repo, workspace, removed_at } = record;
      if (!current.get(repo, workspace, removed_at)) continue;
      if (project) {
        db.run("INSERT OR IGNORE INTO loop_imports(repo,workspace) VALUES(?,?)", [
          repo,
          project.workspace,
        ]);
        if (
          db
            .query("SELECT 1 FROM loop_imports WHERE repo=? AND workspace=?")
            .get(repo, project.workspace)
        ) {
          saveProject(db, project);
          continue;
        }
      }
      db.run("UPDATE project_registry SET status='conflict' WHERE repo=?", [repo]);
    }
  }).immediate();
}

export function addProjects(db: Database, projects: ProjectImport[]) {
  return db
    .transaction(() => {
      const bound = db.query("SELECT 1 FROM loop_imports WHERE repo=? OR workspace=?");
      const registered = registrations(db);
      if (
        projects.some(
          ({ repo, workspace }) =>
            bound.get(repo, workspace) || registered?.some((r) => r.repo === repo),
        )
      )
        return false;
      for (const project of projects) {
        db.run("INSERT INTO loop_imports(repo,workspace) VALUES(?,?)", [
          project.repo,
          project.workspace,
        ]);
        if (registered) saveProject(db, project);
      }
      return true;
    })
    .immediate();
}

export function removeProjects(db: Database, repos: string[], legacyEnabled: Set<string>) {
  return db
    .transaction(() => {
      const records = registrations(db);
      if (records && repos.some((repo) => !records.some((r) => r.repo === repo))) return false;
      const now = Date.now();
      for (const repo of repos) {
        db.run("DELETE FROM loop_imports WHERE repo=?", [repo]);
        if (records) {
          db.run("UPDATE project_registry SET status='removed',removed_at=? WHERE repo=?", [
            now,
            repo,
          ]);
          // Expire dispatches but keep their exact job evidence for reconciliation.
          if (hasTable(db, "loop_pc")) db.run("UPDATE loop_pc SET updated=0 WHERE repo=?", [repo]);
          if (hasTable(db, "dependency_prs"))
            db.run(
              "UPDATE dependency_prs SET updated=0 WHERE repo=? AND status='waiting' AND pc IS NOT NULL",
              [repo],
            );
          if (hasTable(db, "loop_checks"))
            db.run("UPDATE loop_checks SET requested=0 WHERE repo=? AND confirmed=0", [repo]);
          if (hasTable(db, "loop_orders"))
            db.run("UPDATE loop_orders SET state='CANCELLED' WHERE repo=? AND state='PENDING'", [
              repo,
            ]);
        } else if (!legacyEnabled.has(repo) && hasTable(db, "pauses")) {
          db.run("UPDATE pauses SET ended=? WHERE scope=? AND ended IS NULL", [now, repo]);
        }
      }
      return true;
    })
    .immediate();
}
