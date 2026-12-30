import type { Database } from "bun:sqlite";
import { LoopApps } from "../loop-apps";
import { addProjects, initializeRegistry } from "../project-registry";

// Represent a previously verified binding and its published CI evidence.
export function registeredProject(db: Database, repo: string, workspace = "w", direct = true) {
  const open = () =>
    new LoopApps(
      db,
      [],
      () => "",
      () => false,
      "test",
    );
  open();
  initializeRegistry(db, [], () => "");
  const added = addProjects(db, [
    { repo, workspace, direct, status: "ready", workflow_sha: direct ? "e".repeat(40) : undefined },
  ]);
  if (!added) throw Error("Duplicate project fixture");
  return open();
}
