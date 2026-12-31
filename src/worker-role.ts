import type { Database } from "bun:sqlite";
import { controlProject } from "./project-profiles";
import { bindings, registrations } from "./project-registry";
import { hasTable } from "./schema";

export type WorkerRole = "combined" | "projects" | "maintainer";

export function workerRole(value = "combined"): WorkerRole {
  if (value === "combined" || value === "projects" || value === "maintainer") return value;
  throw Error("Invalid STITCH_WORKER_ROLE");
}

export function owns(role: WorkerRole, repo: string) {
  return role === "combined" || (role === "maintainer") === (repo === controlProject);
}

// Never silently transfer a project or reuse a split volume under another role.
export function bindRole(db: Database, role: WorkerRole, configured: string[]) {
  db.transaction(() => {
    if (hasTable(db, "worker_role")) {
      if (!db.query("SELECT 1 FROM worker_role WHERE role=?").get(role))
        throw Error("Worker role does not match this volume");
    }
    if (role === "combined") return;
    const members = [
      ...(registrations(db) ?? []),
      ...(hasTable(db, "loop_imports") ? bindings(db) : []),
    ];
    if ([...configured, ...members.map((m) => m.repo)].some((repo) => !owns(role, repo)))
      throw Error("Remove out-of-role projects before splitting the worker");
    db.run(
      "CREATE TABLE IF NOT EXISTS worker_role(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL)",
    );
    db.run("INSERT OR IGNORE INTO worker_role VALUES(1,?)", [role]);
  }).immediate();
}

export function storedRole(db: Database): WorkerRole {
  if (!hasTable(db, "worker_role")) return "combined";
  const row = db.query<{ role: string }, []>("SELECT role FROM worker_role WHERE id=1").get();
  if (!row) throw Error("Missing worker role");
  return workerRole(row.role);
}
