import type { Database } from "bun:sqlite";
import { hasTable } from "./schema";

export type Integration = "batch" | "protected" | "group" | "individual";
type Registration = {
  repo: string;
  workspace: string;
  mode: Integration;
  last_turn: number;
  status: "pending" | "ready" | "readonly" | "conflict" | "removed";
};

export function registrations(db: Database) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<Registration, []>(
      "SELECT repo,workspace,mode,status,last_turn FROM project_registry WHERE status!='removed' ORDER BY rowid",
    )
    .all();
}

// A registry with zero members is authoritative too. Never fall back to
// deployment flags after the initial import, even during a failed refresh.
export function verifiedProjects(db: Database) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<Registration, []>(
      "SELECT r.repo,r.workspace,r.status,r.mode,r.last_turn FROM project_registry r JOIN loop_imports i USING(repo,workspace) WHERE status='ready' ORDER BY r.last_turn,r.rowid",
    )
    .all();
}

export function integration(db: Database, repo: string) {
  if (!hasTable(db, "project_registry")) return;
  return db
    .query<{ mode: Integration }, [string]>("SELECT mode FROM project_registry WHERE repo=?")
    .get(repo)?.mode;
}
