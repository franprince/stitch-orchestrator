import type { ConflictFixes } from "./conflict-fixes";
import type { Dashboard } from "./dashboard";
import { ownRepo } from "./loop-api";
import type { LoopApps } from "./loop-apps";
import type { Loops } from "./loops";
import { classify, type Metrics, oldestPullFirst } from "./metrics";
import type { Repo } from "./queue";
import type { BlockResolutions } from "./review/block-resolution";
import { assessmentField, assessmentTarget } from "./review/contract";
import { indexHistory, type ReviewRequestMap } from "./review/review-requests";
import type { Worker } from "./worker";

export interface LoopTargetsDeps {
  isConfigured: () => boolean;
  acceptsBatches: (repo: Repo) => boolean;
  automaticPRs: (repo: Repo) => Set<number> | undefined;
  metrics: Pick<Metrics, "openPullRows">;
  worker: Pick<Worker, "listForPRs" | "controls" | "requests">;
  conflicts: Pick<ConflictFixes, "status">;
  resolutions: Pick<BlockResolutions, "action">;
}

export function createLoopTargets(deps: LoopTargetsDeps): NonNullable<Worker["loopTargets"]> {
  const { isConfigured, acceptsBatches, automaticPRs, metrics, worker, conflicts, resolutions } =
    deps;
  return (repo, conflictRepair) => {
    if (!isConfigured() || !acceptsBatches(repo) || repo === ownRepo) return [];
    const linked = automaticPRs(repo);
    if (!linked?.size) return [];
    if (conflictRepair && !linked.has(conflictRepair.num)) return [];
    const open = metrics.openPullRows(repo, conflictRepair ? [conflictRepair.num] : linked).filter(
      (r) =>
        linked.has(r.num) &&
        r.state === "OPEN" &&
        !r.draft &&
        r.base === "develop" &&
        !r.rejected &&
        // An isolated repair needs the Loop link even when the dashboard
        // already knows about the conflict. Ordinary reviews still wait.
        (conflictRepair
          ? conflictRepair.num === r.num &&
            conflictRepair.sha === r.sha &&
            r.reviewDecision !== "CHANGES_REQUESTED" &&
            conflicts.status(r).result === "ready"
          : !r.conflict) &&
        r.scope?.status === "ok",
    );
    if (!open.length) return [];
    const history = worker.listForPRs(
      repo,
      open.map((r) => r.num),
    );
    const active = classify(open, history).filter((r) => !r.integrated);
    if (!active.length) return [];
    const needsReassessCheck = active.some((r) => !r.conflict);
    const historyIndex = needsReassessCheck ? indexHistory(history) : undefined;
    const controlState = needsReassessCheck ? worker.controls.read() : undefined;
    const stopped = needsReassessCheck ? worker.controls.stopped(repo) : false;
    const emptyRequests: ReviewRequestMap = new Map();
    const resolutionContext =
      historyIndex && controlState
        ? {
            historyIndex,
            requests: emptyRequests,
            controls: controlState,
            isStopped: () => stopped,
          }
        : undefined;
    return active.sort(oldestPullFirst).map((row) => {
      let loopReassess = false;
      if (!row.conflict && resolutionContext && !worker.requests.get(row)) {
        const resolution = resolutions.action(history, row, resolutionContext);
        loopReassess =
          resolution?.status === "manual" &&
          resolution.reassess === "manual" &&
          !resolution.error &&
          !resolution[assessmentField] &&
          !historyIndex?.byId.get(resolution.batch)?.[assessmentField];
      }
      return {
        repo,
        num: row.num,
        sha: row.sha,
        [assessmentTarget]: loopReassess ? row.batchId : undefined,
      };
    });
  };
}

interface LoopCoordinationOptions {
  worker: Worker;
  dashboard: Pick<Dashboard, "loopTargetsDeps" | "metrics" | "scopes"> & {
    loops?: Loops;
    loopApps?: LoopApps;
  };
  loops?: Loops;
  loopApps?: LoopApps;
  stopped: (repo: Repo) => boolean;
  refreshGitHub?: boolean;
}

export function wireLoopCoordination(options: LoopCoordinationOptions): void {
  const { worker, dashboard, loops, loopApps, stopped, refreshGitHub = true } = options;
  if (loopApps) dashboard.loopApps = loopApps;
  if (loops) dashboard.loops = loops;
  worker.loopTargets = createLoopTargets(dashboard.loopTargetsDeps());
  if (loops) {
    loops.parallelProjects = () => worker.controls.read().parallelBatches;
    loops.onBatchReady = () => worker.onWake?.();
    if (loopApps)
      worker.loopSelected = (r, num, sha, base) =>
        loopApps.projects.has(r) && loops.selected(r, num, sha, base);
    worker.loopAdmission = (r, num, sha, base) => loops.allowsReview(r, num, sha, base);
    worker.loopTimeoutRepair = (batch, num, sha, base) =>
      loops.timeoutRepair(batch, num, sha, base);
    if (refreshGitHub) {
      loops.refreshGitHub = () => dashboard.metrics.refresh(dashboard.scopes, stopped);
    }
  }
}
