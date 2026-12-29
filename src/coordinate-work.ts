import type { Dependencies } from "./dependabot";
import { ownRepo } from "./loop-api";
import type { Loops } from "./loops";
import { publishing, type Releases } from "./releases";
import { runningRoutine } from "./repo-turns";
import type { Worker } from "./worker";

export function coordinateWork(
  worker: Worker,
  releases: Releases,
  dependencies: Dependencies,
  loops?: Loops,
  reviewOwner?: () => number | undefined,
) {
  if (loops) loops.turns = worker.turns;
  releases.turns = dependencies.turns = worker.turns;
  worker.turns.blocked = (repo, flow) => {
    const batch = worker.findActive().some((b) => b.repo === repo) || !!worker.projectCIWait(repo);
    if (batch) return flow !== "batch";
    if (worker.evaluating(repo)) return true;
    if (releases.listActive([repo]).some((x) => publishing(x) || x.state === "monitoring"))
      return flow !== "release";
    if (dependencies.busy(repo)) return flow !== "dependency";
    const routine = runningRoutine(worker.q.db, repo);
    if (routine) {
      if (routine.kind.includes("dependency")) return flow !== "dependency";
      if (routine.kind === "routine-scope") return flow !== (repo === ownRepo ? "review" : "batch");
      return flow !== "loop";
    }
    if (repo === ownRepo && reviewOwner?.() !== undefined) return flow !== "review";
    if (
      flow !== "batch" &&
      flow !== "loop" &&
      (worker.findPending(repo) ||
        worker.findHeld([repo]).some((b) => b.state === "recovering" || b.state === "waiting"))
    )
      return true;
    return flow !== "loop" && !!loops?.occupied(repo);
  };
}
