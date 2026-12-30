import type { Database } from "bun:sqlite";
import { ensureBatchState } from "./project-evidence";
import { hasTable } from "./schema";

type Registration = {
  repo: string;
  workspace: string;
  workflow_sha?: string | null;
  last_turn: number;
  removed_at: number;
  status: "pending" | "ready" | "readonly" | "conflict" | "removed";
};

export function registrations(db: Database, includeRemoved = false) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<Registration, []>(
      `SELECT * FROM project_registry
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
      "SELECT r.* FROM project_registry r JOIN loop_imports i USING(repo,workspace) WHERE status='ready' ORDER BY r.last_turn,r.rowid",
    )
    .all();
}

// The only directory of writable imports. An empty directory means no access.
export function projectMap(db: Database) {
  const members = verifiedProjects(db);
  return members && new Map(members.map((entry) => [entry.repo, entry]));
}

export function currentProject(db: Database, project: Registration) {
  return !!db
    .query(
      "SELECT 1 FROM project_registry JOIN loop_imports USING(repo,workspace) WHERE repo=? AND workspace=? AND workflow_sha IS ? AND status='ready'",
    )
    .get(project.repo, project.workspace, project.workflow_sha ?? null);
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
    WHERE status='ready' AND enabled=1`)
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
  workflow_sha?: string;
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
  configured: (repo: string) => string,
) {
  db.transaction(() => {
    ensureBatchState(db);
    db.run(
      "CREATE TABLE IF NOT EXISTS project_routes(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL,enabled INTEGER NOT NULL)",
    );
    if (hasTable(db, "project_registry")) {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(project_registry)").all();
      if (columns.some(({ name }) => name === "mode")) {
        // Old mode was an import-time guess. Preserve leases, turns, bindings and
        // live integration receipts. Rediscover workflows on the next refresh.
        db.run("ALTER TABLE project_registry DROP COLUMN mode");
        db.run("ALTER TABLE project_registry ADD COLUMN workflow_sha TEXT");
        db.run("UPDATE project_routes SET enabled=0");
      }
      return;
    }
    db.run(`CREATE TABLE project_registry(
      repo TEXT PRIMARY KEY, workspace TEXT NOT NULL, workflow_sha TEXT, status TEXT NOT NULL,
      last_turn INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, flow TEXT,
      tasks INTEGER NOT NULL DEFAULT 0, task_pr INTEGER, observed INTEGER NOT NULL DEFAULT 0,
      removed_at INTEGER NOT NULL DEFAULT 0,ci_pr INTEGER,ci_at INTEGER,completed INTEGER NOT NULL DEFAULT 0)`);
    const saved = new Map(bindings(db).map(({ repo, workspace }) => [repo, workspace]));
    for (const repo of new Set([...seeds, ...saved.keys()])) {
      db.run("INSERT INTO project_registry(repo,workspace,status) VALUES(?,?,'pending')", [
        repo,
        configured(repo) || saved.get(repo) || "",
      ]);
    }
  }).immediate();
}

// Manual import, migration and refresh all commit the same verified result.
// Never replace the row containing the planner's leases and history.
function saveProject(db: Database, project: ProjectImport) {
  const { repo, workspace, status, workflow_sha, direct } = project;
  // A board observation belongs to its workspace. Keep leases and CI receipts
  // for the repo, but do not inherit a task count from a retired binding.
  const rebound = db.run(
    "UPDATE project_registry SET tasks=0,task_pr=NULL,observed=0 WHERE repo=? AND workspace<>? AND workspace<>''",
    [repo, workspace],
  );
  if (rebound.changes && hasTable(db, "loop_busy"))
    db.run("DELETE FROM loop_busy WHERE repo=?", [repo]);
  db.run(
    `INSERT INTO project_registry(repo,workspace,workflow_sha,status) VALUES(?,?,?,?)
    ON CONFLICT(repo) DO UPDATE SET workspace=excluded.workspace,status=excluded.status,workflow_sha=excluded.workflow_sha`,
    [repo, workspace, workflow_sha ?? null, status],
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
          if (hasTable(db, "loop_approvals"))
            db.run("DELETE FROM loop_approvals WHERE key GLOB ?", [repo + "/*"]);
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
