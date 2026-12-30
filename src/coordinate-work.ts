import {
  approvedOriginalCI,
  baseChangedDuringCI,
  passiveReservation,
  projectOwner,
  reservations,
  resultTimedOut,
} from "./auto-recovery";
import type { Dependencies } from "./dependabot";
import { ownRepo } from "./loop-api";
import type { Loops } from "./loops";
import { publishing, type Releases } from "./releases";
import { runningRoutine } from "./repo-turns";
import { assessmentField } from "./review/contract";
import { remoteReviewTimeout } from "./review/review-report";
import type { Batch, Worker } from "./worker";

// A release publishes the already integrated develop tip. It does not
// retry these source PRs or consume their outstanding review decisions.
function releaseCanPass(worker: Worker, b: Batch) {
  if (
    !b.recovery?.length ||
    b.selected ||
    b.previous_pr ||
    b.scopeRepair ||
    b.localDispatchPending ||
    b.direct?.ci?.pending ||
    (b.publishingSince !== undefined &&
      worker.controls.elapsed(b.repo, b.publishingSince) < 120000) ||
    b.recovery.some((r) => r.status === "observing" || r.status === "sensitive")
  )
    return false;
  if (b.message === baseChangedDuringCI && b.head && approvedOriginalCI(b, b.head)) return true;
  if (b.pr || b.direct || b.pc || b.head) return false;
  if (b.session)
    return (
      b.state === "waiting" &&
      resultTimedOut(b) &&
      worker.controls.elapsed(b.repo, b.started) >= 7200000
    );
  return (
    b.message === remoteReviewTimeout ||
    (b[assessmentField]?.interrupted && !b.cloud?.jobs.length && b.state === "recovering") ||
    b.items.every((i) => passiveReservation(b, i.pr))
  );
}

export function coordinateWork(
  worker: Worker,
  releases: Releases,
  dependencies: Dependencies,
  loops?: Loops,
  reviewOwner?: () => number | undefined,
) {
  if (loops) loops.turns = worker.turns;
  releases.turns = dependencies.turns = worker.turns;
  worker.turns.blocked = (repo, requested) => {
    // Task-only work has the same project owner as Loop's PR processing.
    const flow = requested === "task" ? "loop" : requested;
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
        worker
          .findHeld([repo])
          .some(
            (b) =>
              (b.state === "recovering" ||
                b.state === "waiting" ||
                (b.state === "hold" && b.selected)) &&
              !!projectOwner(reservations([b], repo)) &&
              (flow !== "release" || !releaseCanPass(worker, b)),
          ))
    )
      return true;
    return flow !== "loop" && !!loops?.occupied(repo);
  };
}
