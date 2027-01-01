import { createHash, randomBytes } from "node:crypto";
import { passiveReservation, reservations, resultTimedOut } from "./auto-recovery";
import { checks, inferredCI, workflows } from "./ci-config";
import { ciDashboard, loadCiReport } from "./ci-log";
import { DASHBOARD_ORIGIN, GITHUB_OWNER, REPO_SLUGS } from "./config";
import { ConflictFixes } from "./conflict-fixes";
import { dashboardCookie as cookie, dashboardHeaders, dashboardSession } from "./dashboard-http";
import {
  type BaseBatchSummary,
  batchDetailData,
  type ClassifiedRow,
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  dayKey,
  indexBatches,
  indexRows,
  latestBatches,
  prDetailData,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { dependencyStatus } from "./dependabot";
import { directDeployments } from "./deployments";
import { githubRetryAt } from "./github";
import { publicStatus } from "./health";
import { ownRepo } from "./loop-api";
import type { LoopApps } from "./loop-apps";
import { loopBatches } from "./loop-map";
import { createLoopTargets, type LoopTargetsDeps } from "./loop-targets";
import { type Loops, validLoopLimit } from "./loops";
import { batchSummaries, classify, Metrics, oldestPullFirst, type Row } from "./metrics";
import type { GitHubLogin, ReturnPath } from "./oauth";
import { orchestratorJobs } from "./orchestrator-ci";
import { dashboardPage, errorPage, loginPage } from "./page";
import {
  BillingRouteCache,
  billingRepo,
  bookmarkGroupStatus,
  type PCStatusSnapshot,
  pcQueueStatus,
} from "./pc-status";
import { PostMergeChecks } from "./post-merge";
import { prBlocks, savePRBlock, uncertainWriteMs } from "./pr-blocks";
import { integrationRows } from "./pr-maintenance";
import { displayReservation, liveSelectionReader, processingFor, projectRetry } from "./processing";
import {
  liveSelection,
  liveSelections,
  queueReason,
  runningBotReview,
  selectionAllows,
} from "./project-evidence";
import { projectUsage } from "./project-planner";
import { releaseRunner } from "./project-profiles";
import type { Repo } from "./queue";
import { directPCProjects, parseNonNegativeInt } from "./quota";
import { formatKnownBatchReason, type OnboardingStatus } from "./reasons";
import type { Release } from "./release-recovery";
import { isCreationInterruptedRelease, publishing, type Releases } from "./releases";
import { apiQuotas } from "./review/api-quotas";
import { BlockResolutions } from "./review/block-resolution";
import {
  assessmentField,
  feedbackField,
  feedbackRoute,
  feedbackRunning,
  limitField,
  reviewMessages,
  scopeBackoff,
  scopeError,
  scopeManual,
  scopeModel,
  scopeReason,
  scopeUnavailable,
} from "./review/contract";
import { loopCandidate, OrchestratorReviews } from "./review/orchestrator-reviews";
import { defaults, options } from "./review/providers";
import { firstPendingOffer, routineActivity } from "./review/receipts";
import { preliminaryWith } from "./review/review-report";
import {
  indexHistory,
  type ReviewRequestMap,
  reviewRequestKey,
  reviewTarget,
} from "./review/review-requests";
import { oid } from "./review-patch";
import { type Batch, newerBatchLookup, type RetryCIContext, type Worker } from "./worker";
import type { WorkerRole } from "./worker-role";
import type { WorkerRollout } from "./worker-rollout";

const origin = DASHBOARD_ORIGIN;
const random = () => randomBytes(32).toString("hex");

type DashboardRelease = Pick<
  Release,
  | "repo"
  | "version"
  | "state"
  | "start"
  | "main"
  | "sha"
  | "pr"
  | "merge"
  | "message"
  | "ciUrl"
  | "reason"
  | "sourceVersion"
  | "refreshed"
  | "blocker"
  | "onlyPR"
  | "failures"
  | "retryAt"
  | "lastError"
> & {
  recoverable?: true;
};

export function dashboardRelease(x: Release): DashboardRelease {
  return {
    repo: x.repo,
    version: x.version,
    state: x.state,
    start: x.start,
    ...(x.main !== undefined ? { main: x.main } : {}),
    ...(x.sha !== undefined ? { sha: x.sha } : {}),
    ...(x.pr !== undefined ? { pr: x.pr } : {}),
    ...(x.merge !== undefined ? { merge: x.merge } : {}),
    ...(x.message !== undefined ? { message: x.message } : {}),
    ...(x.ciUrl !== undefined ? { ciUrl: x.ciUrl } : {}),
    ...(x.reason !== undefined ? { reason: x.reason } : {}),
    ...(x.sourceVersion !== undefined ? { sourceVersion: x.sourceVersion } : {}),
    ...(x.refreshed !== undefined ? { refreshed: x.refreshed } : {}),
    ...(x.blocker !== undefined ? { blocker: x.blocker } : {}),
    ...(x.onlyPR !== undefined ? { onlyPR: x.onlyPR } : {}),
    ...(x.failures !== undefined ? { failures: x.failures } : {}),
    ...(x.retryAt !== undefined ? { retryAt: x.retryAt } : {}),
    ...(x.lastError !== undefined ? { lastError: x.lastError } : {}),
    ...(!x.merge && !x.pr && (x.write || x.resumeCreation) ? { recoverable: true } : {}),
  };
}

function weakEtag(...parts: string[]) {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return `W/"${hash.digest("base64url").slice(0, 24)}"`;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//, "");
  const target = stripWeak(etag);
  return header.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || stripWeak(trimmed) === target;
  });
}

type Session = { expires: number; csrf: string };

function isActiveDevelopRow(row: ReturnType<typeof classify>[number]): boolean {
  return (
    row.state === "OPEN" && !row.integrated && !row.draft && !row.rejected && row.base === "develop"
  );
}

type BatchProgress = {
  repo: string;
  eligible: number;
  waitingForLoop: number;
  reason: string;
  blockerPR?: number;
  blocked?: boolean;
};

function loopIntegration(b: BaseBatchSummary) {
  return b.loop && (b.state === "checking" || (b.loop.kind === "group" && b.state === "awaiting"));
}

// A linked Loop PR can be "awaiting" for days without a reviewer. Use the
// actual review or integration, never the timestamp alone, to give it a row.
function projectBatches(
  latest: ReturnType<typeof latestBatches>,
  turns: ReturnType<ReturnType<typeof processingFor>["turns"]>,
  reviewing: ClassifiedRow[],
  stopped: string[],
) {
  if (stopped.includes("*")) return [];
  const owners = new Map(turns.map((t) => [t.repo, t]));
  const reviews = new Set(reviewing.map((r) => r.batchId));
  const active = [],
    checks = [],
    integrations = [],
    running = [];
  for (const b of latest) {
    if (stopped.includes(b.repo)) continue;
    if (b.loop) {
      if (loopIntegration(b)) integrations.push(b);
      else if (reviews.has(b.id)) running.push(b);
      continue;
    }
    const turn = owners.get(b.repo);
    if (turn?.batchId !== b.id) continue;
    if (turn.status === "active") active.push(b);
    else if (turn.status === "pc") checks.push(b);
  }
  const projects = new Map<string, (typeof latest)[number]>();
  for (const b of [...active, ...checks, ...integrations, ...running])
    if (!projects.has(b.repo)) projects.set(b.repo, b);
  return [...projects.values()];
}

// Use the full current PR inventory. A reservation follows a PR number even
// after its head changes, whereas a planning note belongs to one exact SHA.
function batchProgress(
  turns: ReturnType<ReturnType<typeof processingFor>["turns"]>,
  history: Batch[],
  rows: ClassifiedRow[],
  worker: Worker,
) {
  const projects = Map.groupBy(history, (b) => b.repo);
  const pulls = Map.groupBy(
    rows.filter((r) => r.state === "OPEN" && !r.integrated),
    (r) => r.repo,
  );
  const selections = liveSelectionReader(worker);
  return turns.flatMap<BatchProgress>((turn) => {
    const { repo, eligible } = turn;
    const batches = projects.get(repo) ?? [];
    const pending = projectRetry(batches, worker);
    const reserved = reservations(batches, repo);
    const { owner: project, loopWait } = displayReservation(reserved, worker, selections);
    const owner = pending ?? project;
    if (!eligible && !owner && !loopWait && turn.status !== "pc") return [];
    const current = pulls.get(repo) ?? [];
    const candidates = current.filter((r) => r.processing?.status === "eligible");
    // A recovery can be ahead of the GitHub inventory. Count the planner's
    // current wait once, even when its PR also appears in the eligible rows.
    const waiting = new Set(
      candidates.filter((r) => r.processing?.waitingForLoop).map((r) => r.num),
    );
    if (loopWait) waiting.add(loopWait.pr);
    const base = { repo, eligible, waitingForLoop: waiting.size };
    if (turn.status === "blocked" && turn.reason)
      return [{ ...base, reason: turn.reason, blocked: true }];
    if (turn.status === "active")
      return [{ ...base, reason: turn.reason || "El proyecto ya tiene una integración en curso." }];
    if (turn.status === "pc" || turn.status === "full") return [{ ...base, reason: turn.reason! }];
    if (!owner && waiting.size) {
      const others = candidates.filter((r) => !waiting.has(r.num));
      if (others.length || waiting.size > 1) {
        const approvals =
          waiting.size +
          (waiting.size === 1 ? " PR espera" : " PRs esperan") +
          " la aprobación de Loop (" +
          [...waiting].map((n) => "#" + n).join(", ") +
          ").";
        const evaluation =
          turn.status === "waiting" && others.length && turn.reason
            ? turn.reason
            : others.length
              ? "El worker evalúa por separado " +
                (others.length === 1
                  ? "el PR #" + others[0].num
                  : "los otros " + others.length + " PRs") +
                "."
              : "";
        return [{ ...base, reason: [approvals, evaluation].filter(Boolean).join(" ") }];
      }
      if (loopWait) return [{ ...base, blockerPR: loopWait.pr, reason: loopWait.reason }];
    }
    const owns = (pr: number) =>
      pending
        ? pending.items.some((i) => i.pr === pr)
        : owner && reserved.get(pr) === owner && !passiveReservation(owner, pr);
    const sources = owner ? current.filter((r) => owns(r.num)) : candidates;
    const source =
      sources.find((r) => r.processing?.waitingForLoop) ??
      sources.find((r) => r.processing?.until || worker.planningNote(r)) ??
      sources[0];
    if (source?.processing) {
      const { status, reason, until, waitingForLoop } = source.processing;
      const note = worker.planningNote(source);
      if (owner || waitingForLoop || until || note) {
        const blocked = status === "blocked" || status === "manual";
        // Never copy an arbitrary legacy worker message to the live header.
        const legacy =
          owner &&
          (reason === owner.message ||
            owner.recovery?.some((r) => r.pr === source.num && r.reason === reason));
        const detail = legacy
          ? formatKnownBatchReason(owner) ||
            (status === "manual"
              ? "Se requiere una decisión manual."
              : "El intento anterior sigue en espera.")
          : reason;
        return [
          {
            ...base,
            blockerPR: source.num,
            reason:
              !blocked && !until && !waitingForLoop && note && !note.waitingForLoop
                ? note.reason
                : detail,
            ...(blocked && { blocked: true }),
          },
        ];
      }
    }
    if (owner) {
      const blockerPR = owner.items.find((i) => owns(i.pr))?.pr;
      const fallback =
        owner.state === "retryQueued"
          ? "Falló el CI. La corrección está en cola."
          : owner.state === "requeued"
            ? "Hay otra revisión en cola."
            : owner.state === "observing"
              ? "En observación. Falta una decisión manual."
              : formatKnownBatchReason(owner) ||
                "La integración anterior reserva el proyecto. Falta confirmar el estado actual del PR.";
      return [
        {
          ...base,
          blockerPR,
          reason: fallback,
          ...(owner.state === "observing" && { blocked: true }),
        },
      ];
    }
    const reason =
      turn.status === "planning"
        ? "El worker evalúa los próximos PRs."
        : turn.reason ||
          (candidates.length === 1
            ? "El PR #" + candidates[0].num + " espera la próxima evaluación del worker."
            : "Los PRs elegibles esperan la próxima evaluación del worker.");
    return [{ ...base, reason }];
  });
}

function parsePrTarget(form: URLSearchParams) {
  const repo = form.get("repo") ?? "";
  const pr = form.get("pr") ?? "";
  const sha = form.get("sha") ?? "";
  const num = Number(pr);
  if (!/^[1-9]\d*$/.test(pr) || !Number.isSafeInteger(num) || !oid.test(sha)) return;
  return { repo, num, sha };
}

function actionResponse(
  session: Session,
  headers: Headers,
  result: string,
  options: {
    rotate: boolean;
    body?: () => Record<string, unknown>;
    onSuccess?: () => void;
    unavailableAsError?: boolean;
  },
) {
  if (result === "invalid") return new Response("", { headers, status: 400 });
  if (result === "stale") return new Response("", { headers, status: 409 });
  if (options.unavailableAsError && result === "unavailable")
    return new Response("", { headers, status: 502 });
  if (options.rotate) session.csrf = random();
  options.onSuccess?.();
  const body = options.body ? options.body() : { result };
  headers.set("Content-Type", "application/json; charset=utf-8");
  return Response.json({ ...body, csrf: session.csrf }, { headers });
}

interface DashboardOptions {
  bindWorker?: boolean;
}

export class Dashboard {
  sessions = new Map<string, Session>();
  lastTick = 0;
  configured = true;
  rollout?: WorkerRollout;
  role: WorkerRole = "combined";
  wake = () => {};
  deploymentSource?: () => string;
  postMerge = new PostMergeChecks();
  billingRoute = new BillingRouteCache();
  pcQueueSeen = new Map<string, number>();
  onboarding: Record<string, OnboardingStatus> = {};
  loops?: Loops;
  loopApps?: LoopApps;
  get scopes() {
    if (this.loopApps?.unified) return [...this.loopApps.repos];
    return [...new Set([...this.repos, ...(this.loops?.repos ?? [])])];
  }
  metrics: Metrics;
  private resolutions: BlockResolutions;
  readonly protectedReviews: OrchestratorReviews;
  readonly conflicts: ConflictFixes;
  private dataVersionStmt;
  private totalChangesStmt;
  private oldestEligibilityStmt;
  private cachedState?: {
    version: string;
    state: ReturnType<Dashboard["computeState"]>;
  };
  private cachedSnapshot?: {
    version: string;
    base: ReturnType<Dashboard["computeBaseSnapshot"]>;
  };
  constructor(
    public worker: Worker,
    public releases: Releases,
    public repos: Repo[],
    public publish: Repo[],
    public login: GitHubLogin,
    public batchRepos: Repo[] = repos,
    options: DashboardOptions = {},
  ) {
    this.metrics = new Metrics(worker.q.db);
    this.resolutions = new BlockResolutions(worker, this.metrics);
    this.protectedReviews = new OrchestratorReviews(worker.q.db, worker.controls);
    this.conflicts = new ConflictFixes(worker);
    if (options.bindWorker !== false) {
      worker.loopTargets = createLoopTargets(this.loopTargetsDeps());
    }
    this.dataVersionStmt = worker.q.db.query<{ data_version: number }, []>("PRAGMA data_version");
    this.oldestEligibilityStmt = worker.q.db.query<{ oldest: number | null }, [number]>(
      "SELECT MIN(updated) AS oldest FROM pr_eligibility WHERE updated >= ?",
    );
    this.totalChangesStmt = worker.q.db.query<{ changes: number }, []>(
      "SELECT total_changes() AS changes",
    );
  }
  // All verified imports participate. GitHub write tools still require their
  // own grants (conflict edits, release retries and manual sessions).
  get participants() {
    return this.loopApps?.unified ? [...this.loopApps.projects.keys()] : this.batchRepos;
  }
  private canConfigure(repo: string) {
    return this.loopApps?.unified ? this.loopApps.writable(repo) : this.worker.routineReady(repo);
  }
  loopTargetsDeps(): LoopTargetsDeps {
    return {
      isConfigured: () => this.configured,
      acceptsBatches: (repo) => this.batchRepos.includes(repo),
      automaticPRs: (repo) => this.loops?.automaticPRs(repo),
      metrics: this.metrics,
      worker: this.worker,
      conflicts: this.conflicts,
      resolutions: this.resolutions,
    };
  }
  private reviewRows(
    history: Batch[],
    rows: Row[],
    activeStops?: string[],
    preloadedControls?: ReturnType<Worker["controls"]["read"]>,
    onRequestMap?: (map: ReviewRequestMap) => void,
  ) {
    const planning = rows.length
      ? this.worker.eligibility(new Set<string>(rows.map((r) => r.repo)))
      : undefined;
    // A project can wait for CI, pause, or restart longer than the five-minute
    // planning cache. Re-hydrate missing planning entries for all open develop
    // PRs from persisted scope verdicts in a single batch query.
    if (planning) {
      const missing = rows.filter(
        (row) =>
          row.state === "OPEN" &&
          !row.draft &&
          row.base === "develop" &&
          !planning.has(reviewRequestKey(row)),
      );
      if (missing.length) {
        const decisions = this.worker.scopeDecisions(missing);
        for (const row of missing) {
          const key = reviewRequestKey(row);
          const decision = decisions.get(key);
          if (!decision) continue;
          if (decision.verdict === "manual") {
            planning.set(key, {
              status: "excluded",
              source: "worker",
              reasons: [scopeManual],
              ...(decision.reason ? { [scopeReason]: decision.reason } : {}),
              ...(decision.model ? { [scopeModel]: decision.model } : {}),
            });
          } else if (decision.verdict === "error") {
            planning.set(key, {
              status: "excluded",
              source: "worker",
              reasons: [scopeError],
            });
          } else if (decision.verdict === "backoff") {
            planning.set(key, {
              status: "waiting",
              source: "worker",
              reason: scopeBackoff,
            });
          } else if (decision.verdict === "unconfirmed" || decision.verdict === "uncertain") {
            planning.set(key, {
              status: "waiting",
              source: "worker",
              reason: scopeUnavailable,
            });
          } else if (decision.verdict === "allow") {
            const templateOnly = row.scope?.status === "sensitive" && !!row.scope.templateOnly;
            if (templateOnly || row.eligibility?.status !== "excluded") {
              planning.set(key, { status: "eligible", source: "worker" });
            }
          }
        }
      }
    }
    const controls = this.worker.controls;
    const controlState = preloadedControls ?? controls.read();
    const { paused, caps } = controlState;
    const stopSet = new Set(activeStops ?? controls.stops());
    const isStopped = (repo: string) => stopSet.has("*") || stopSet.has(repo);
    const batchRepoSet = new Set(this.batchRepos);
    const classified = classify(rows, history, planning);
    const linked = new Map(
      [...new Set(rows.map((r) => r.repo))].map((repo) => [repo, this.loops?.dashboardPRs(repo)]),
    );
    const selections =
      this.loops || this.worker.turns.planner ? liveSelections(this.worker.q.db) : undefined;
    const loopBlocks = linked.get(ownRepo)?.linked.size
      ? prBlocks(this.worker.q.db, ownRepo)
      : undefined;
    const hasOpenBatchRow = classified.some(
      (row) =>
        row.state === "OPEN" &&
        !row.integrated &&
        row.repo !== ownRepo &&
        batchRepoSet.has(row.repo),
    );
    const hasOpenFeedback = classified.some(
      (row) => isActiveDevelopRow(row) && row.repo === ownRepo && !row[feedbackField],
    );
    const historyIndex = hasOpenBatchRow ? indexHistory(history) : undefined;
    const requestMap = hasOpenBatchRow ? this.worker.requests.allByKey() : undefined;
    if (requestMap) onRequestMap?.(requestMap);
    const feedbackReceipts = hasOpenFeedback ? this.protectedReviews.allReceipts() : undefined;
    const feedbackPaused = paused || isStopped(ownRepo);
    const resolutionContext = hasOpenBatchRow
      ? {
          historyIndex,
          requests: requestMap,
          controls: controlState,
          isStopped,
        }
      : undefined;
    const feedbackContext = hasOpenFeedback
      ? { receipts: feedbackReceipts, paused: feedbackPaused }
      : undefined;
    const action = (row: (typeof classified)[number]) => {
      if (row.repo === ownRepo) return this.protectedReviews.action(row, feedbackContext);
      if (!batchRepoSet.has(row.repo)) return;
      if (row.scope?.status === "sensitive" || row.scope?.status === "waiting") return;
      const target = reviewTarget(history, row, historyIndex);
      if (!target) return;
      const request = requestMap
        ? requestMap.get(reviewRequestKey(row))
        : this.worker.requests.get(row);
      const recovery = target.parent?.recovery?.find((i) => i.pr === row.num);
      if (request?.error === null || (recovery?.status === "queued" && recovery.sha === row.sha))
        return { status: "queued" };
      if (paused || isStopped(row.repo) || caps[row.repo] === 0) return { status: "paused" };
      return { status: "ready", error: request?.error };
    };
    return classified.map((row) => {
      const active = isActiveDevelopRow(row);
      const project = linked.get(row.repo);
      const automatic = !!project?.linked.has(row.num);
      // An explicit request and automatic recovery both show "queued". Only
      // the automatic path still needs Loop approval for this revision.
      const members = selections?.get(row.repo) ?? [];
      const queued = active && !selectionAllows(members, row.num, row.sha);
      const pendingReview = queued
        ? {
            queued: true,
            reason: members.some((m) => m.pr === row.num)
              ? "Esperando que Loop revalide el nuevo commit."
              : queueReason(members),
          }
        : active && automatic && requestMap?.get(reviewRequestKey(row))?.error !== null
          ? project?.wait
            ? { reason: project.wait }
            : this.loops?.pendingReview(row.repo, row.num, row.sha, members)
          : undefined;
      const loopPR =
        automatic &&
        (loopCandidate(row) ||
          (row.repo === ownRepo && pendingReview === "stitch") ||
          (row.repo !== ownRepo && !batchRepoSet.has(row.repo) && active));
      const commitBlock =
        row.repo === ownRepo && loopPR && !project?.wait && !feedbackPaused
          ? loopBlocks?.get(row.num + ":" + row.sha)
          : undefined;
      const loopManual = Boolean(commitBlock?.manual);
      const canMerge =
        !queued &&
        (!loopPR || loopManual) &&
        active &&
        row.repo === ownRepo &&
        !row.conflict &&
        (row[feedbackField] === "CLEAN" || row[feedbackField] === "APPROVED") &&
        row.reviewDecision !== "REVIEW_REQUIRED" &&
        row.reviewDecision !== "CHANGES_REQUESTED" &&
        !paused &&
        !isStopped(ownRepo);
      const reviewAction = active ? action(row) : undefined;
      const resolution =
        batchRepoSet.has(row.repo) && row.repo !== ownRepo
          ? this.resolutions.action(history, row, resolutionContext)
          : undefined;
      const needsOpinion =
        automatic &&
        !row.conflict &&
        resolution?.status === "manual" &&
        resolution.reassess === "manual" &&
        !resolution.error &&
        !historyIndex?.byId.get(resolution.batch)?.[assessmentField] &&
        !requestMap?.has(reviewRequestKey(row));
      const loopReassess = needsOpinion && !project?.wait && !resolution[assessmentField];
      const loopBlock = loopPR
        ? (project?.wait ??
          (paused || isStopped(row.repo)
            ? "Las revisiones están en pausa."
            : (commitBlock?.reason ??
              (row.scope?.status !== "ok" &&
              !(
                automatic &&
                this.loops?.routineEnabled(row.repo) &&
                (row.scope?.status === "inspection" || row.scope?.status === "sensitive")
              )
                ? "Esperando verificación del cambio."
                : undefined))))
        : needsOpinion
          ? (project?.wait ?? resolution[assessmentField])
          : undefined;
      // Both confirmed and inconclusive votes can block a plain retry.
      // Resolve a conflict first, unless a recovery is already pending.
      const blockedConflict =
        row.conflict &&
        !reviewAction &&
        (resolution?.status === "blocked" || resolution?.status === "manual") &&
        caps[row.repo] !== 0 &&
        !historyIndex?.byId
          .get(resolution.batch)
          ?.recovery?.some((i) => i.pr === row.num && i.status === "queued");
      const canFix =
        active &&
        row.conflict &&
        row.scope?.status === "ok" &&
        !paused &&
        !isStopped(row.repo) &&
        row.reviewDecision !== "CHANGES_REQUESTED" &&
        (row.repo === ownRepo || reviewAction?.status === "ready" || blockedConflict);
      const conflictFix = canFix
        ? {
            ...this.conflicts.status(row),
            models: this.worker.conflictModels.options(row.repo),
          }
        : undefined;
      const updating =
        conflictFix && ["applying", "applied", "unknown"].includes(conflictFix.result);
      return {
        ...row,
        pendingReview,
        ...(loopPR && { loopPR: true }),
        ...(active &&
          loopPR &&
          !loopManual &&
          !project?.wait &&
          !paused &&
          !isStopped(row.repo) && { canRecheckLoop: true }),
        ...(loopBlock && { loopBlock }),
        ...(commitBlock?.retryAt &&
          !commitBlock.hideRetry &&
          !loopManual && { loopRetryAt: commitBlock.retryAt }),
        ...(commitBlock?.failed && { loopFailed: true }),
        ...(loopManual && { loopManual: true }),
        ...(loopReassess && { loopReassess: true }),
        conflictFix,
        resolution:
          loopReassess || updating || (row.conflict && resolution?.status === "manual")
            ? undefined
            : resolution,
        reviewAction:
          updating ||
          (((loopPR && !loopManual) || (queued && row.repo === ownRepo)) &&
            reviewAction?.status === "ready")
            ? undefined
            : reviewAction,
        canMerge,
      };
    });
  }
  fixConflict(form: URLSearchParams, authorized: () => boolean) {
    const target = parsePrTarget(form);
    if (
      !target ||
      !this.scopes.includes(target.repo) ||
      (target.repo !== ownRepo && !this.batchRepos.includes(target.repo))
    )
      return { result: "invalid" };
    const { repo, num, sha } = target;
    const ready = () => {
      if (!authorized() || !this.scopes.includes(repo)) return false;
      const history = this.worker.listForRepos([repo]);
      return this.reviewRows(history, this.metrics.pullRows(repo, num)).some(
        (row) => row.num === num && row.sha === sha && row.conflictFix,
      );
    };
    return this.conflicts.change(target, form, ready);
  }
  private reviewInput(form: URLSearchParams) {
    const target = parsePrTarget(form);
    if (
      !target ||
      target.repo === ownRepo ||
      !this.repos.includes(target.repo) ||
      !this.batchRepos.includes(target.repo)
    )
      return;
    return target;
  }
  requestReview(form: URLSearchParams) {
    const input = this.reviewInput(form);
    if (!input) return "invalid";
    const { repo, num, sha } = input;
    const row = this.reviewRows(
      this.worker.listForRepos([repo]),
      this.metrics.pullRows(repo, num),
    ).find((r) => r.repo === repo && r.num === num && r.sha === sha);
    if (row?.reviewAction?.status !== "ready" || (row.batchId ?? "") !== (form.get("batch") ?? ""))
      return "stale";
    return this.worker.requests.enqueue(row) ? "queued" : "stale";
  }
  async resolveBlock(form: URLSearchParams, authorized: () => boolean) {
    const input = this.reviewInput(form);
    if (!input) return "invalid";
    const { repo, num, sha } = input;
    const history = this.worker.listForRepos([repo]);
    const row = this.reviewRows(history, this.metrics.pullRows(repo, num)).find(
      (r) => r.repo === repo && r.num === num && r.sha === sha,
    );
    // A bulk decision for a review block must not carry over to a conflict
    // introduced by develop while the owner's selection dialog was open.
    if (!row?.resolution || (form.get("cause") === "review" && row.conflict)) return "stale";
    return this.resolutions.resolve(history, row, form, authorized);
  }
  retryScope(form: URLSearchParams) {
    const target = parsePrTarget(form);
    if (!target || !this.scopes.includes(target.repo)) return "invalid";
    const { repo, num, sha } = target;
    const row = this.metrics.pullRows(repo, num)[0];
    if (!row || row.sha !== sha || row.state !== "OPEN") return "stale";
    if (!this.worker.retryScope(repo, num, sha)) return "stale";
    if (repo === ownRepo) {
      savePRBlock(this.worker.q.db, repo, num, sha, undefined, Date.now());
      this.loopRevision++;
    }
    return "retried";
  }
  async orchestratorAction(
    action: "review" | "merge",
    form: URLSearchParams,
    authorized: () => boolean,
  ) {
    const target = parsePrTarget(form);
    if (
      !target ||
      target.repo !== ownRepo ||
      !this.scopes.includes(ownRepo) ||
      (action === "merge" && form.get("confirm") !== "develop") ||
      form.get("batch")
    )
      return { result: "invalid" };
    const unavailable = () => {
      if (!authorized()) return { result: "stale" };
      const selected = liveSelection(this.worker.q.db, ownRepo);
      if (!selectionAllows(selected, target.num, target.sha))
        return action === "merge" && !selected.some((m) => m.pr === target.num)
          ? { result: "turn_busy", reason: queueReason(selected) }
          : { result: "stale" };
    };
    const blocked = unavailable();
    if (blocked) return blocked;
    const current = () => !unavailable();
    const owner = this.reviewOwner();
    if (owner !== undefined && owner !== target.num) return { result: "stale" };
    const done = this.worker.turns.claim(ownRepo, "review");
    if (!done) return { result: "stale" };
    try {
      const { num, sha } = target;
      const row = this.reviewRows([], this.metrics.pullRows(ownRepo, num)).find(
        (r) => r.num === num && r.sha === sha,
      );
      if (action === "merge") {
        if (!row?.canMerge) return { result: "stale" };
        const response = await this.protectedReviews.merge(row.num, sha, current);
        if (response.result === "stale") return unavailable() ?? response;
        if (response.result === "merged") this.metrics.markMerged(row);
        return response;
      }
      if (row?.reviewAction?.status !== "ready") return { result: "stale" };
      return await this.protectedReviews.send(row.num, sha, current);
    } finally {
      done();
    }
  }
  private loopRevision = 0;
  reviewOwner() {
    const bot = runningBotReview(this.worker.q.db, Date.now());
    if (bot !== undefined) return bot;
    const receipts = this.protectedReviews.allReceipts();
    return this.metrics.rowsForRepos([ownRepo]).find((row) => {
      if (row.state !== "OPEN") return false;
      const receipt = receipts.exact.get(row.num + ":" + row.sha);
      return (
        row[feedbackField] === "RUNNING" ||
        (!row[feedbackField] &&
          receipt &&
          (receipt.comment_id === null
            ? Date.now() - receipt.requested < uncertainWriteMs
            : this.worker.controls.elapsed(ownRepo, receipt.requested) < 3600000))
      );
    })?.num;
  }
  private advancing = false;
  private loopChecked = new Map<string, number>();
  private nextLoopCheck = 0;

  async advanceLoopPRs(now = Date.now()) {
    if (
      this.advancing ||
      !this.loops ||
      !this.configured ||
      now < this.nextLoopCheck ||
      githubRetryAt()
    )
      return;
    const linked = this.loops.automaticPRs(ownRepo);
    const selected = liveSelection(this.worker.q.db, ownRepo);
    const rows = this.metrics
      .rowsForRepos([ownRepo])
      .filter(
        (r) =>
          loopCandidate(r) &&
          selectionAllows(selected, r.num, r.sha) &&
          (linked.has(r.num) || this.loops?.synchronizing(ownRepo, r.num, r.sha)),
      );
    if (!rows.length) return;
    const done = this.worker.turns.claim(ownRepo, "review");
    if (!done) return;
    this.advancing = true;
    try {
      // The worker may wake repeatedly in one second. Rotate through live
      // revisions instead of inspecting every diff on every wake.
      const keyFor = (row: Row) => row.num + ":" + row.sha;
      const live = new Set(rows.map(keyFor));
      for (const key of this.loopChecked.keys()) if (!live.has(key)) this.loopChecked.delete(key);
      const blocks = prBlocks(this.worker.q.db, ownRepo);
      const owner = this.reviewOwner();
      const candidates = rows
        .filter((row) => {
          if (owner !== undefined && owner !== row.num) return false;
          const block = blocks.get(keyFor(row));
          return block?.retryAt !== undefined ? now >= block.retryAt : !block?.manual;
        })
        .sort(
          (a, b) =>
            (this.loopChecked.get(keyFor(a)) ?? 0) - (this.loopChecked.get(keyFor(b)) ?? 0) ||
            oldestPullFirst(a, b),
        );
      for (const row of candidates.slice(0, 1)) {
        if (githubRetryAt()) break;
        const key = keyFor(row);
        const syncOnly = !linked.has(row.num);
        const current = (base?: string) => {
          if (!this.configured) return false;
          const live = liveSelection(this.worker.q.db, ownRepo);
          if (!selectionAllows(live, row.num, row.sha)) return false;
          const admitted = this.loops?.automaticPRs(ownRepo).has(row.num);
          if (
            syncOnly ? admitted || !this.loops?.synchronizing(ownRepo, row.num, row.sha) : !admitted
          )
            return false;
          if (!syncOnly && base && !this.loops?.allowsReview(ownRepo, row.num, row.sha, base))
            return false;
          const latest = this.metrics.pullRows(ownRepo, row.num)[0];
          return (
            latest?.sha === row.sha &&
            loopCandidate(latest) &&
            latest.reviewDecision === row.reviewDecision &&
            latest[feedbackField] === row[feedbackField]
          );
        };

        this.nextLoopCheck = now + 30_000;
        this.loopChecked.set(key, now);
        const previous = blocks.get(key);
        blocks.delete(key);
        try {
          const result = await this.worker.activity.run(
            ownRepo + " #" + row.num + " · Revisar PR de Loop",
            () =>
              this.protectedReviews.advance(
                row,
                current,
                syncOnly ? undefined : this.worker.loopScope.bind(this.worker),
              ),
          );
          console.log("Loop PR", ownRepo, "#" + row.num, row.sha.slice(0, 7), result);
          if (result === "merged") {
            this.metrics.markMerged(row);
            break;
          }

          if (result === "sensitive")
            blocks.set(key, {
              reason: "La evaluación del diff no autorizó el procesamiento automático.",
              manual: true,
            });
          if (result === "refreshing")
            blocks.set(key, {
              reason: "Esperando el próximo turno para actualizar la rama con develop.",
              manual: false,
              retryAt: this.protectedReviews.nextRefreshAt() || now + 30_000,
              // No other PR can use this slot sooner.
              retainTurn: true,
            });
          if (result === "updated")
            blocks.set(key, {
              reason: "Esperando la actualización de la rama con develop y el nuevo CI.",
              manual: false,
              retryAt: now + 30_000,
              retainTurn: true,
            });
          if (result === "protected")
            blocks.set(key, {
              reason: "El cambio de biome.json supera las declaraciones globales de la interfaz.",
              manual: true,
            });
          if (result === "inconclusive")
            blocks.set(key, {
              reason: "La segunda opinión no confirmó la aprobación. Se espera un nuevo commit.",
              manual: true,
            });
          if (result === "unconfigured")
            blocks.set(key, {
              reason: "Falta una clave para la segunda opinión.",
              manual: true,
            });
          if (result === "unavailable" || result === "backoff")
            blocks.set(key, {
              reason:
                result === "backoff"
                  ? "El proveedor limitó las consultas. El worker reintentará la evaluación automáticamente."
                  : "Falta confirmar el diff. El worker volverá a consultar GitHub.",
              manual: false,
              retryAt: now + 5 * 60_000,
            });
          if (result === "review_pending")
            blocks.set(key, {
              // A required approval can be passive. A running review has its own live receipt.
              reason: "Esperando la revisión requerida en GitHub.",
              manual: false,
              retryAt: now + 60_000,
            });
          if (result === "checking")
            blocks.set(key, {
              reason: "Se volverán a verificar la base y los dos controles de CI en GitHub.",
              manual: false,
              retryAt: now + 60_000,
              retainTurn: true,
            });
          if (result === "ci_failed")
            blocks.set(key, {
              reason:
                "Falta un resultado válido y exitoso de ambos controles de CI. Se volverá a consultar GitHub.",
              manual: false,
              retryAt: now + 5 * 60_000,
              failed: true,
            });
          if (["blocked", "refused", "unknown"].includes(result))
            blocks.set(key, {
              reason: "Falta confirmar la revisión o los controles de GitHub para este commit.",
              manual: true,
              ...(result === "unknown" && {
                retainTurn: true,
                retainUntil: now + uncertainWriteMs,
              }),
            });
          if (result === "error")
            blocks.set(key, {
              reason: reviewMessages.assessmentFailed,
              manual: false,
              failed: true,
              retryAt: now + 5 * 60_000,
              hideRetry: true,
            });
        } catch {
          console.warn("Loop PR", ownRepo, "#" + row.num, row.sha.slice(0, 7), "unavailable");
          blocks.set(key, {
            reason: "No se pudo verificar la revisión automática. Se consultará de nuevo.",
            manual: false,
            retryAt: now + 60_000,
          });
        } finally {
          const block = blocks.get(key);
          if (block || previous)
            savePRBlock(this.worker.q.db, ownRepo, row.num, row.sha, block, now);
        }
      }
      this.loopRevision++;
    } finally {
      done();
      this.advancing = false;
    }
  }

  changeWorker(form: URLSearchParams) {
    const { worker, loops } = this;
    const action = form.get("action");
    if (action === "project" || action === "reviewers") {
      const ready = (repo: string) => this.canConfigure(repo);
      const result =
        action === "reviewers"
          ? worker.controls.changeReviewers(form, (loops?.repos ?? []).filter(ready))
          : worker.controls.changeProject(form, this.scopes, this.participants, ready);
      if (result === action) {
        this.wake();
        loops?.wake();
      }
      return result;
    }
    const raw = action === "save" || action === "resume" ? form.get("loopLimit") : null;
    let loopChanged = false;
    const result = worker.q.db
      .transaction(() => {
        const settings = loops?.settings();
        const credit = form.get("loopCredit");
        if ([...form.keys()].some((k) => k.startsWith("loopMode."))) return "invalid";
        const parsedCredit = credit === null ? null : parseNonNegativeInt(credit, 0, 9999);
        if (
          credit !== null &&
          (raw === null || parsedCredit === null || form.getAll("loopCredit").length !== 1)
        )
          return "invalid";
        if (raw !== null) {
          if (!settings || !validLoopLimit(raw)) return "invalid";
          if (form.get("loopRevision") !== String(settings.revision)) return "stale";
        }
        const result = worker.controls.change(form, this.participants, this.scopes);
        if (result === "invalid" || result === "stale") return result;
        if (
          loops &&
          settings &&
          raw !== null &&
          (Number(raw) !== settings.limit ||
            (parsedCredit !== null && parsedCredit !== loops.budget.limit))
        ) {
          loops.saveLimit(
            Number(raw),
            settings.revision,
            parsedCredit === null ? undefined : parsedCredit,
          );
          loopChanged = true;
        }
        return result;
      })
      .immediate();
    if (result === "resume" || result === "start" || (result === "save" && form.has("busySeconds")))
      this.wake();
    if (result === "start" || result === "resume" || loopChanged) loops?.wake();
    return result;
  }
  private stateVersionInfo(now = Date.now()) {
    const dataVersion = this.dataVersionStmt.get()?.data_version ?? 0;
    const totalChanges = this.totalChangesStmt.get()?.changes ?? 0;
    const lastTickFresh = this.lastTick > 0 && now - this.lastTick < 5 * 60_000 ? 1 : 0;
    const loopCapacity = this.loops?.capacity(now);
    const loopKey = loopCapacity
      ? `${this.loops!.repos.join(",")}|${loopCapacity.limit}:${loopCapacity.revision}:${loopCapacity.active}:${loopCapacity.pending}:${loopCapacity.credit.used}:${loopCapacity.stitchRetryAt}`
      : "";
    const eligibilityBucket = Math.floor(now / 300_000);
    const version = [
      dataVersion,
      totalChanges,
      this.worker.planningRevision,
      this.worker.nextPlanningExpiry(now),
      this.loops && firstPendingOffer(this.worker.q.db, now),
      this.oldestEligibilityStmt.get(now - 5 * 60000)?.oldest,
      this.conflicts.revision,
      this.lastTick,
      lastTickFresh,
      this.configured ? 1 : 0,
      JSON.stringify(this.onboarding),
      loopKey,
      this.loops?.syncRevision,
      this.loopRevision,
      this.repos.join(","),
      this.publish.join(","),
      this.batchRepos.join(","),
      eligibilityBucket,
      dayKey(now),
    ].join("|");
    return { version, loopCapacity };
  }
  private stateVersion(now = Date.now()) {
    return this.stateVersionInfo(now).version;
  }
  private computeState() {
    // GitHub also syncs Loop projects outside the worker's allowlist.
    const prRepos = this.scopes;
    const enabled = new Set<string>(this.repos);
    const history = this.worker.all().filter((b) => enabled.has(b.repo));
    const stamps = this.metrics.stamps().filter((r) => prRepos.includes(r.repo));
    const stopped = this.worker.controls.stops().filter((s) => s === "*" || prRepos.includes(s));
    const recordedSync = new Map(
      this.metrics
        .syncStatuses()
        .filter((r) => prRepos.includes(r.repo))
        .map((r) => [r.repo, r]),
    );
    const sync = prRepos.map((repo) => {
      const rec = recordedSync.get(repo);
      const fetchedStamp = stamps.find((s) => s.repo === repo)?.stamp ?? null;
      if (stopped.includes("*") || stopped.includes(repo)) {
        return {
          repo,
          state: "paused" as const,
          stamp: fetchedStamp,
          error: null,
        };
      }
      if (rec && rec.state !== "paused") return rec;
      return {
        repo,
        state: "ok" as const,
        stamp: fetchedStamp,
        error: null,
      };
    });
    const selectors = this.batchRepos
      .filter((repo) => this.worker.selectors.configured(repo))
      .map((repo) => this.worker.selectors.view(repo));
    const limits = new Map(selectors.map((s) => [s.repo, s.settings]));
    const controlState = this.worker.controls.read();
    const usage = this.worker.turns.planner ? projectUsage(this.worker.q.db) : undefined;
    const quota = {
      ...this.worker.budget(this.participants, controlState),
      ...(usage && {
        activeRepos: usage.active.map((p) => p.repo),
        usedTurns: usage.active.length,
        reservedRepos: usage.reserved,
      }),
    };
    const stopSet = new Set(stopped);
    const isStopped = (repo: Repo) => stopSet.has("*") || stopSet.has(repo);
    const hasNewerBatch = newerBatchLookup(history);
    let pendingRequests: Set<string> | undefined;
    const retryContext: RetryCIContext = {
      paused: controlState.paused,
      isStopped,
      hasNewerBatch,
      hasPendingRequest: (repo, pr) => {
        pendingRequests ??= this.worker.requests.pendingKeys();
        return pendingRequests.has(`${repo}:${pr}`);
      },
    };
    const { processing, turns } = processingFor({
      history,
      batchRepos: this.participants,
      credit: this.loops?.budget.usage(),
      policies: controlState.projects,
      quota,
      stopped,
      worker: this.worker,
      hasNewerBatch,
      publishing: this.releases
        .listActive(this.repos)
        .filter(publishing)
        .map((r) => r.repo),
    });
    const reviewing: ClassifiedRow[] = [];
    const rows: ClassifiedRow[] = this.reviewRows(
      history,
      this.metrics.rowsForRepos(prRepos),
      stopped,
      controlState,
      (map) => {
        pendingRequests = new Set<string>();
        for (const [key, entry] of map) {
          if (entry.error === null) {
            const sep = key.lastIndexOf(":");
            if (sep > 0) pendingRequests.add(key.slice(0, sep));
          }
        }
      },
    ).map((row) => {
      const { scope, pendingReview, ...view } = row;
      const classified = {
        ...view,
        processing: processing(row),
        preliminary: preliminaryWith(row.preliminary, limits.get(row.repo)),
      };
      if (
        classified.processing?.status === "active" &&
        (pendingReview === "running" || pendingReview === feedbackRunning)
      )
        reviewing.push(classified);
      return classified;
    });
    const batches: BaseBatchSummary[] = batchSummaries(history).map((batch, i) => {
      const raw = history[i];
      const enabled = this.batchRepos.includes(batch.repo);
      return {
        ...batch,
        retryHead: enabled && this.worker.canRetryCI(raw, retryContext) ? raw.head : undefined,
        recoveryEligibility:
          enabled && (batch.state === "hold" || (batch.state === "waiting" && resultTimedOut(raw)))
            ? this.worker.recoveryEligibility(raw, {
                stopped: isStopped(batch.repo),
                paused: retryContext.paused,
                pending:
                  resultTimedOut(raw) &&
                  raw.items.some((i) => retryContext.hasPendingRequest(raw.repo, i.pr)),
                hasNewer: hasNewerBatch(raw),
              })
            : undefined,
      };
    });
    const turnList = turns(rows);
    if (usage) {
      const candidates = Map.groupBy(
        rows.filter((r) => r.processing?.status === "eligible"),
        (r) => r.repo,
      );
      const running = new Map(usage.active.map((p) => [p.repo, p]));
      for (const repo of prRepos) {
        const eligible = candidates.get(repo) ?? [];
        let turn = turnList.find((t) => t.repo === repo);
        if (!turn) {
          const first =
            eligible.find((r) => r.processing?.reason) ??
            rows.find((r) => r.repo === repo && r.state === "OPEN" && r.processing?.reason);
          turn = {
            repo,
            status: isStopped(repo) ? "blocked" : first ? "waiting" : "idle",
            eligible: eligible.length,
            loopWaiting: eligible.filter((r) => r.processing?.waitingForLoop).length,
            reason: first
              ? "#" + first.num + " · " + first.processing?.reason
              : eligible.length
                ? "Falta confirmar el próximo paso de Loop."
                : undefined,
          };
          turnList.push(turn);
        }
        const work = running.get(repo);
        if (work) {
          turn.status = "active";
          turn.reason = work.stage + (work.pr ? " · #" + work.pr : "");
          if (
            !history.some(
              (b) =>
                b.id === turn.batchId &&
                ["awaiting", "checking", "merging", "closing"].includes(b.state),
            )
          )
            delete turn.batchId;
        } else if (usage.reserved.includes(repo)) {
          turn.status = "planning";
          turn.reason = "Turno reservado. Falta confirmar la ejecución.";
        }
      }
    }
    const progress = batchProgress(turnList, history, rows, this.worker);
    const integrations = integrationRows(this.worker, this.batchRepos);
    if (integrations.length) {
      rows.push(...integrations);
      rows.sort((a, b) => b.updated.localeCompare(a.updated));
    }
    // Attach display-only links after the worker's turn and processing calculations.
    const loop = this.loops || this.loopApps ? loopBatches(this.worker.q.db, rows) : [];
    if (loop.length) {
      batches.push(...loop);
      batches.sort((a, b) => b.started - a.started);
    }
    const byPR = indexRows(rows);
    const latest = latestBatches(batches);
    const byBatch = indexBatches(batches);
    const mapped = projectBatches(latest, turnList, reviewing, stopped);
    const projectMap = usage
      ? mapped.filter((b) =>
          usage.active.some((p) => p.repo === b.repo && (!b.loop || p.pr === b.pr)),
        )
      : mapped;
    const work = usage?.active.filter((p) => !projectMap.some((b) => b.repo === p.repo));
    return {
      work,
      prRepos,
      enabled,
      policies: controlState.projects,
      quota,
      stopped,
      selectors,
      rows,
      stamps,
      sync,
      turns: turnList,
      batchProgress: progress.length ? progress : undefined,
      batches,
      byPR,
      latest,
      projectMap,
      byBatch,
    };
  }
  private loadState(version = this.stateVersion()) {
    if (this.cachedState?.version === version) return this.cachedState.state;
    const state = this.computeState();
    this.cachedState = { version, state };
    return state;
  }
  private computeBaseSnapshot(version: string, loopCapacity = this.loops?.capacity()) {
    const {
      prRepos,
      enabled,
      policies,
      quota,
      stopped,
      selectors,
      rows,
      turns,
      batchProgress,
      batches,
      stamps,
      sync,
      byPR,
      latest,
      projectMap,
      work,
      byBatch,
    } = this.loadState(version);
    // A busy project should not hide another project's most recent release.
    const releases = this.releases
      .listRecentPerRepo(this.repos, 12)
      .sort((a, b) => b.start - a.start)
      .map(dashboardRelease);
    // Compute overview batch results and active project map in one queryBatches pass.
    const overview = queryBatches(
      batches,
      rows,
      new URLSearchParams("latest=1&map=overview"),
      stopped,
      { byPR, latest, projectMap, work },
    );
    const running = overview.running ?? [];
    const activeTotal = running.length + (overview.work?.length ?? 0);
    const activePageSize = Math.max(4, (projectMap?.length ?? 0) + (work?.length ?? 0));
    const initialPRs = queryPRs(
      rows,
      batches,
      new URLSearchParams({ integrated: "0", hideDiscarded: "1" }),
      enabled,
      undefined,
      { byPR, byBatch },
    );
    const ready = new Set(prRepos.filter((repo) => this.canConfigure(repo)));
    const activity = ready.size ? routineActivity(this.worker.q.db) : undefined;
    const direct = directPCProjects(this.loopApps?.unified ? this.worker.q.db : undefined);
    const projectSettings = prRepos.map((repo) => ({
      repo,
      ci:
        policies?.[repo]?.ci === "pc" && !direct.has(repo)
          ? "auto"
          : (policies?.[repo]?.ci ?? "auto"),
      ...(direct.has(repo) && { directPC: true }),
      workflows:
        repo === ownRepo
          ? orchestratorJobs.map(([file, job]) => ({ file, jobs: [job] }))
          : Object.hasOwn(workflows, repo) && !inferredCI.has(repo)
            ? [{ file: workflows[repo]!, jobs: checks[repo] }]
            : [],
      routine: ready.has(repo)
        ? {
            reviewer: policies?.[repo]?.reviewer ?? defaults.reviewer,
            selection: policies?.[repo]?.selection ?? defaults.selection,
            opinion: policies?.[repo]?.opinion ?? defaults.opinion,
            limit: policies?.[repo]?.[limitField],
            usage: activity?.get(repo),
          }
        : undefined,
    }));
    const includedBatchIds = new Set([
      ...overview.items.map((b) => b.id),
      ...running.map((b) => b.id),
    ]);
    const turnBatches: Record<string, BaseBatchSummary> = {};
    for (const turn of turns) {
      if (turn.batchId && !includedBatchIds.has(turn.batchId)) {
        const b = byBatch.get(turn.batchId);
        if (b) turnBatches[turn.batchId] = b;
      }
    }
    const oldest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (row.state !== "OPEN" || row.integrated || row.base !== "develop" || row.integration)
        continue;
      const previous = oldest.get(row.repo);
      if (!previous || oldestPullFirst(row, previous) < 0) oldest.set(row.repo, row);
    }
    const oldestPR = Object.fromEntries(
      [...oldest].map(([repo, row]) => [
        repo,
        { num: row.num, createdAt: row.createdAt, reason: row.processing?.reason },
      ]),
    );
    // Reuse the global Loop map on its normal refresh, before list filters or pagination.
    const loopIntegrations = batches.flatMap((b) =>
      b.loop && loopIntegration(b)
        ? [
            {
              repo: b.repo,
              pr: b.pr,
              prs: b.items.map((i) => i.pr),
              detail: b.loop.detail,
              pc: b.waitingOnPC,
            },
          ]
        : [],
    );
    return {
      prRepos,
      projectSettings,
      reviewProviders: ready.size ? options : undefined,
      merges: this.metrics.merges.list(prRepos),
      oldestPR,
      rows: initialPRs.items,
      rowsTotal: initialPRs.total,
      unmergedTotal: initialPRs.unmergedTotal,
      integratedTotal: initialPRs.integratedTotal,
      prBatches: initialPRs.batches,
      turns,
      turnBatches,
      batchProgress,
      loopIntegrations: loopIntegrations.length ? loopIntegrations : undefined,
      projectMap: {
        ...(overview.work && { work: overview.work }),
        items: running,
        total: activeTotal,
        page: 0,
        pageSize: activePageSize,
        pages: Math.max(1, Math.ceil(activeTotal / activePageSize)),
        unblockCount: overview.unblockCount,
        unblockTargets: overview.unblockTargets,
      },
      batchResults: {
        items: overview.items,
        total: overview.total,
        failedCount: overview.failedCount,
        waitingCount: overview.waitingCount,
      },
      unblockTargets: initialPRs.unblockTargets,
      unblockCount: initialPRs.unblockCount,
      summary: computeSummary(prRepos, rows, batches, latest),
      processingCounts: computeProcessingCounts(prRepos, rows, batches),
      charts: computeCharts(prRepos, rows),
      batchRepos: this.participants,
      selectors,
      quota,
      stopped,
      loopRepos: this.loops?.repos ?? [],
      ...(this.loopApps && { canImportLoops: true }),
      loopCapacity,
      onboarding: this.onboarding,
      stamps,
      sync,
      worker: publicStatus(this.lastTick, {
        configured: this.configured,
        paused: stopped.includes("*"),
      }),
      repos: this.repos,
      publish: this.publish,
      releaseSettings: this.releases.policies.view(this.publish),
      releases,
    };
  }
  refreshBillingRoute(now = Date.now()) {
    const scopes = this.scopes;
    pcQueueStatus(this.worker.q.db, this.pcQueueSeen, scopes, now);
    const controls = this.worker.controls.read();
    return this.billingRoute.refresh({
      repos: scopes,
      policy: controls.projects?.[billingRepo]?.ci ?? "auto",
      stopped: this.worker.controls.stopped(billingRepo),
      now,
    });
  }
  private bookmarkGroupWorkspace(): string {
    if (!this.scopes.includes(billingRepo)) return "";
    return this.loopApps?.workspaceFor(billingRepo) || this.loops?.workspaceFor(billingRepo) || "";
  }
  private pcStatusSnapshot(now = Date.now()): PCStatusSnapshot {
    const scopes = this.scopes;
    const inScope = scopes.includes(billingRepo);
    const hasBillingState =
      inScope && (this.billingRoute.hasActive(now) || this.billingRoute.isUnauthorized());
    const policy = hasBillingState
      ? (this.worker.controls.read().projects?.[billingRepo]?.ci ?? "auto")
      : "";
    const billing = hasBillingState ? this.billingRoute.snapshot(policy, now) : null;
    const billingUnauthorized = hasBillingState && this.billingRoute.isUnauthorized(policy);
    return {
      billing,
      ...(billingUnauthorized ? { billingUnauthorized: true as const } : {}),
      queue: pcQueueStatus(this.worker.q.db, this.pcQueueSeen, scopes, now),
      bookmarkGroup: bookmarkGroupStatus(this.worker.q.db, this.bookmarkGroupWorkspace()),
    };
  }
  private snapshotState() {
    // Deployments and post-merge checks are independent of the SQLite snapshot and its query cache.
    return {
      ...this.stateVersionInfo(),
      rollout: this.rollout?.snapshot(),
      deployments: directDeployments(this.scopes, this.deploymentSource),
      postMerge: this.postMerge.snapshot(this.scopes),
      dependabot: dependencyStatus(this.worker.q.db, this.repos, this.batchRepos),
      pcStatus: this.pcStatusSnapshot(),
    };
  }
  snapshot(csrf: string, state = this.snapshotState()) {
    const { version, loopCapacity } = state;
    let base: ReturnType<Dashboard["computeBaseSnapshot"]>;
    if (this.cachedSnapshot?.version === version) {
      base = this.cachedSnapshot.base;
    } else {
      base = this.computeBaseSnapshot(version, loopCapacity);
      this.cachedSnapshot = { version, base };
    }
    return {
      ...base,
      // Dependabot deferrals expire independently of the cached PR inventory.
      batchProgress: base.batchProgress?.map((project) =>
        !project.blocked &&
        !base.quota.activeRepos.includes(project.repo) &&
        state.dependabot.deferredRepos.includes(project.repo)
          ? {
              ...project,
              reason: "Dependabot está trabajando en el proyecto.",
              blockerPR: undefined,
            }
          : project,
      ),
      workerRole: this.role === "combined" ? undefined : this.role,
      rollout: state.rollout,
      githubOwner: GITHUB_OWNER,
      repoSlugs: REPO_SLUGS,
      releaseRunner: this.scopes.includes(releaseRunner) ? releaseRunner : undefined,
      deployments: state.deployments,
      postMerge: Object.keys(state.postMerge).length ? state.postMerge : undefined,
      dependabot: state.dependabot,
      pcStatus: state.pcStatus,
      apiQuotas: apiQuotas.snapshot(),
      githubRetryAt: githubRetryAt(),
      csrf,
    };
  }
  listBatches(params = new URLSearchParams()) {
    const { rows, batches, stopped, byPR, latest, projectMap, work } = this.loadState();
    return queryBatches(batches, rows, params, stopped, { byPR, latest, projectMap, work });
  }
  listPRs(params: URLSearchParams) {
    const { enabled, rows, batches, byPR, byBatch } = this.loadState();
    return queryPRs(rows, batches, params, enabled, this.batchRepos, { byPR, byBatch });
  }
  batchDetail(id: string) {
    const { rows, batches, byPR, byBatch } = this.loadState();
    return batchDetailData(id, batches, rows, { byPR, byBatch });
  }
  prDetail(repo: string, num: number) {
    if (!this.scopes.includes(repo)) return null;
    const { rows, batches, byPR, byBatch } = this.loadState();
    const detail = prDetailData(repo, num, rows, batches, { byPR, byBatch });
    if (!detail) return null;
    const decision = this.worker.scopeDecision(repo, num, detail.pr.sha);
    return { ...detail, ...(decision ? { scopeDecision: decision } : {}) };
  }
  activitySnapshot() {
    const stopped = this.worker.controls.stops();
    const paused = (repo: Repo) => stopped.includes("*") || stopped.includes(repo);
    const held = this.worker.findHeld(this.batchRepos);
    const active = this.worker.findActive();
    const selections = liveSelectionReader(this.worker);
    const reservedByRepo = this.batchRepos.map((repo) => {
      const reserved = reservations(held, repo);
      return { repo, reserved, ...displayReservation(reserved, this.worker, selections) };
    });
    const pc = this.batchRepos.flatMap((repo) => {
      const wait = this.worker.projectCIWait(repo, held);
      return wait ? [{ repo, pr: wait.pr, until: wait.until, paused: paused(repo) }] : [];
    });
    const inactiveRepos = reservedByRepo
      .filter(
        ({ repo }) => !active.some((b) => b.repo === repo) && !pc.some((p) => p.repo === repo),
      )
      .map(({ repo }) => repo);
    const pendingByRepo = this.worker.findPendingForRepos(inactiveRepos);
    return {
      ...this.worker.activity.snapshot(),
      ...(this.worker.turns.planner && { usage: projectUsage(this.worker.q.db) }),
      now: Date.now(),
      worker: publicStatus(this.lastTick, {
        configured: this.configured,
        paused: stopped.includes("*"),
      }),
      limit: this.worker.controls.read().parallelBatches,
      batches: active.map((b) => ({
        repo: b.repo,
        prs: b.items.map((i) => i.pr),
        state: b.state,
        started: b.started,
        paused: paused(b.repo),
      })),
      pc,
      releases: this.releases.listActive(this.publish).map((r) => ({
        repo: r.repo,
        version: r.version,
        state: r.state,
        started: r.start,
        paused: paused(r.repo),
      })),
      // Mirror dispatch and nextPlan. Historical holds do not all own a turn.
      held: reservedByRepo.flatMap(({ repo, reserved, loopWait }) =>
        [...reserved].flatMap(([pr, b]) => {
          if (loopWait?.pr === pr)
            return [{ repo, pr, state: b.state, paused: paused(repo), reason: loopWait.reason }];
          if (!passiveReservation(b, pr)) return [];
          const reason =
            b.state === "observing"
              ? reviewMessages.observation
              : b.recovery?.some((r) => r.pr === pr && r.timeoutRepair)
                ? "Loop debe corregir el PR antes de reintentar la revisión."
                : "Se espera una revisión o un cambio en este PR.";
          return [{ repo, pr, state: b.state, paused: paused(repo), reason }];
        }),
      ),
      reservations: reservedByRepo.flatMap(({ repo, reserved, owner: currentOwner }) => {
        if (active.some((b) => b.repo === repo) || pc.some((p) => p.repo === repo)) return [];
        const pending = pendingByRepo.get(repo);
        const owner = pending ?? currentOwner;
        if (!owner) return [];
        const prs = owner.items
          .filter(
            (i) => pending || (reserved.get(i.pr) === owner && !passiveReservation(owner, i.pr)),
          )
          .map((i) => i.pr);
        return [{ repo, prs, state: owner.state, paused: paused(repo) }];
      }),
      dependencies: dependencyStatus(this.worker.q.db, this.repos, this.batchRepos).active.map(
        ({ repo, pr, status, updated }) => ({ repo, pr, status, updated, paused: paused(repo) }),
      ),
      checks: Object.entries(this.postMerge.snapshot(this.scopes)).flatMap(([repo, entry]) =>
        entry.runs
          .filter((run) => run.state === "running" || run.state === "pending")
          .map((run) => ({
            repo,
            branch: entry.branch,
            at: entry.at,
            stale: entry.stale,
            name: run.name,
            state: run.state,
            jobs: run.jobs.filter((job) => job.state === "running" || job.state === "pending"),
          })),
      ),
      loops: this.loops?.activeTasks() ?? [],
    };
  }
  async handle(req: Request) {
    const u = new URL(req.url),
      path = u.pathname;
    const { headers, nonce } = dashboardHeaders();
    const respond = (body: string, status = 200) => new Response(body, { headers, status });
    const json = (body: unknown, status = 200) => {
      headers.set("Content-Type", "application/json; charset=utf-8");
      return Response.json(body, { headers, status });
    };
    const conditionalJson = (etag: string, compute: () => unknown) => {
      headers.set("Cache-Control", "private, no-cache");
      headers.set("ETag", etag);
      if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
        headers.delete("Content-Type");
        return new Response(null, { headers, status: 304 });
      }
      return json(compute());
    };
    const redirect = (where: string) => {
      headers.set("Location", where);
      return respond("", 303);
    };
    const wantsJson = req.headers.get("accept")?.includes("application/json") ?? false;
    if (!this.login.ready) return respond("No disponible", 503);
    const now = Date.now();
    for (const [k, v] of this.sessions) if (v.expires <= now) this.sessions.delete(k);
    const sid = dashboardSession(req);
    const session = this.sessions.get(sid);
    if (req.method === "GET" && path === "/dashboard/activity") {
      if (!session) return respond("", 401);
      const snapshot = this.activitySnapshot();
      const { now: _now, ...stable } = snapshot;
      return conditionalJson(weakEtag(path, JSON.stringify(stable)), () => snapshot);
    }
    if (req.method === "GET" && path === "/dashboard/ci") {
      if (!session) return respond(loginPage(false, undefined, "/dashboard/ci"));
      headers.set(
        "Content-Security-Policy",
        headers
          .get("Content-Security-Policy")!
          .replace("style-src 'self'", `style-src 'nonce-${nonce}'`),
      );
      return respond(await ciDashboard(nonce));
    }
    if (req.method === "GET" && path === "/dashboard/ci/data") {
      if (!session) return respond("", 401);
      return json(await loadCiReport());
    }
    if (req.method === "GET" && path === "/dashboard/loops/apps") {
      if (!session) return respond("", 401);
      if (!this.loopApps || !this.loops) return respond("", 503);
      if (this.worker.controls.stopped("*")) return respond("", 409);
      try {
        const version = this.loopApps.selectionVersion();
        const apps = await this.loopApps.list();
        if (version !== this.loopApps.selectionVersion()) return respond("", 412);
        return json({ apps, version });
      } catch {
        return respond("", 502);
      }
    }
    if (req.method === "GET" && path === "/dashboard/loops") {
      if (!session) return respond("", 401);
      if (!this.loops) return respond("", 503);
      const version = this.loops.viewVersion(now);
      const etag = weakEtag(path, version);
      return conditionalJson(etag, () => this.loops!.view(true, now));
    }
    if (req.method === "GET" && path === "/dashboard/release-notes") {
      if (!session) return respond("", 401);
      const repo = u.searchParams.get("repo") ?? "";
      const version = u.searchParams.get("version") ?? "";
      if (!this.repos.includes(repo)) return respond("", 404);
      const notes = this.releases.notes(repo, version);
      if (!notes) return respond("", 404);
      return json(notes);
    }
    if (req.method === "GET" && path === "/dashboard/merges") {
      if (!session) return respond("", 401);
      return conditionalJson(weakEtag(path, this.stateVersion(), u.search), () =>
        this.metrics.merges.list(this.scopes, u.searchParams),
      );
    }
    if (req.method === "GET" && (path === "/dashboard/batches" || path === "/dashboard/prs")) {
      if (!session) return respond("", 401);
      const etag = weakEtag(path, this.stateVersion(), u.search);
      return conditionalJson(etag, () =>
        path === "/dashboard/batches"
          ? this.listBatches(u.searchParams)
          : this.listPRs(u.searchParams),
      );
    }
    if (req.method === "GET" && path === "/dashboard/batch") {
      if (!session) return respond("", 401);
      const id = u.searchParams.get("id") ?? "";
      const detail = id ? this.batchDetail(id) : null;
      if (!detail) return respond("", 404);
      return json(detail);
    }
    if (req.method === "GET" && path === "/dashboard/pr") {
      if (!session) return respond("", 401);
      const repo = u.searchParams.get("repo") ?? "";
      const rawNum = u.searchParams.get("num") ?? "";
      if (!this.scopes.includes(repo) || !/^[1-9]\d*$/.test(rawNum)) return respond("", 404);
      const detail = this.prDetail(repo, Number(rawNum));
      if (!detail) return respond("", 404);
      return json(detail);
    }
    if (req.method === "GET" && (path === "/dashboard" || path === "/dashboard/data")) {
      const refresh = path === "/dashboard/data";
      if (!session) return refresh ? respond("", 401) : respond(loginPage(false));
      if (refresh) {
        const compact = req.headers.get("x-stitch-snapshot") === "2";
        const state = this.snapshotState();
        const etag = weakEtag(
          path,
          compact ? "v2" : "v1",
          state.version,
          JSON.stringify(state.rollout ?? null),
          JSON.stringify(state.deployments ?? null),
          JSON.stringify(state.postMerge),
          JSON.stringify(state.dependabot),
          JSON.stringify(state.pcStatus),
          String(apiQuotas.revision),
          String(githubRetryAt()),
          session.csrf,
        );
        return conditionalJson(etag, () => {
          const snap = this.snapshot(session.csrf, state);
          if (compact) return snap;
          // Retain the original latest=1 currentBatches query on legacy /dashboard/data requests
          // so pre-migration stitch-ui images and open browser tabs keep working during worker-first rollouts.
          const { rows, batches, stopped, byPR, latest } = this.loadState(state.version);
          const currentBatches = queryBatches(
            batches,
            rows,
            new URLSearchParams({ latest: "1" }),
            stopped,
            { byPR, latest },
          );
          return {
            ...snap,
            currentBatches: currentBatches.items,
            currentBatchesTotal: currentBatches.total,
          };
        });
      }
      const data = this.snapshot(session.csrf);
      // A no-referrer policy on a form navigation can turn its Origin into
      // "null". Keep same-origin form provenance and suppress external referrers.
      headers.set("Referrer-Policy", "same-origin");
      return respond(dashboardPage(data, nonce));
    }
    if (req.method === "GET" && path === "/dashboard/login")
      return redirect(this.login.begin(headers, u.searchParams.get("next")));
    if (req.method === "GET" && path === "/dashboard/callback") {
      headers.set(
        "Set-Cookie",
        "__Host-stitch-oauth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
      );
      let next: ReturnPath | null;
      try {
        next = await this.login.finish(req);
      } catch {
        return respond(loginPage(true), 502);
      }
      if (!next) return respond(loginPage(true), 403);
      const id = random();
      this.sessions.set(id, { csrf: random(), expires: now + 43200000 });
      headers.append(
        "Set-Cookie",
        cookie + "=" + id + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200",
      );
      return redirect(next);
    }
    if (req.method !== "POST") return respond("", 405);
    const forbidden = (
      message: string,
      code: "invalid_origin" | "csrf_mismatch" | "session_expired",
    ) =>
      wantsJson
        ? json({ error: message, code }, 403)
        : respond(
            errorPage("Solicitud rechazada", "No se pudo validar la solicitud", message),
            403,
          );
    if (
      req.headers.get("origin") !== origin ||
      req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
    )
      return forbidden(
        "El pedido no provino del panel. Volvé al panel e intentá de nuevo.",
        "invalid_origin",
      );
    const form = new URLSearchParams(await req.text());
    if (!session) {
      if (wantsJson) return json({ error: "Sesión vencida.", code: "session_expired" }, 401);
      return forbidden(
        "Tu sesión venció. Volvé al panel para iniciar sesión de nuevo.",
        "session_expired",
      );
    }
    if (form.get("csrf") !== session.csrf)
      return forbidden(
        "La sesión cambió o el formulario quedó desactualizado. Volvé al panel e intentá de nuevo.",
        "csrf_mismatch",
      );
    const authorized = () =>
      this.sessions.get(sid) === session &&
      session.expires > Date.now() &&
      form.get("csrf") === session.csrf;
    if (path === "/dashboard/loops/apps") {
      if (!this.loopApps || !this.loops) return respond("", 503);
      const action = form.get("action");
      if (action === "select") {
        const apps = this.loopApps;
        const picks = form.getAll("pick"),
          remove = form.getAll("repo");
        const version = form.get("version") ?? "";
        if (form.get("confirm") !== "select:" + picks.length + ":" + remove.length)
          return respond("", 400);
        try {
          const result = await this.worker.activity.run("Actualizar repositorios de Loops", () =>
            apps.selectRepositories({ picks, remove, version }, authorized),
          );
          return actionResponse(session, headers, result, {
            rotate: true,
            onSuccess: () => {
              for (const repo of remove) this.loops!.forgetRepo(repo);
              this.loops!.syncProjects(true);
            },
          });
        } catch {
          return respond("", 502);
        }
      }
      if (action === "remove") {
        const repos = form.getAll("repo");
        if (form.get("confirm") !== "remove:" + repos.length) return respond("", 400);
        const result = this.loopApps.removeSelected(repos, authorized);
        return actionResponse(session, headers, result, {
          rotate: true,
          onSuccess: () => {
            for (const repo of repos) this.loops!.forgetRepo(repo);
          },
        });
      }
      if (action && action !== "import") return respond("", 400);
      const picks = form.getAll("pick");
      if (form.get("confirm") !== "import:" + picks.length) return respond("", 400);
      try {
        const apps = this.loopApps;
        const result = await this.worker.activity.run("Importar proyectos de Loop", () =>
          apps.importSelected(picks, authorized),
        );
        return actionResponse(session, headers, result, {
          rotate: true,
          onSuccess: () => this.loops!.syncProjects(true),
        });
      } catch {
        return respond("", 502);
      }
    }
    if (path === "/dashboard/recheck-loop") {
      const target = parsePrTarget(form);
      const ok =
        target &&
        this.scopes.includes(target.repo) &&
        this.reviewRows(
          this.worker.listForRepos([target.repo]),
          this.metrics.pullRows(target.repo, target.num),
        ).some((row) => row.num === target.num && row.sha === target.sha && row.canRecheckLoop) &&
        this.loops?.recheck(target.repo, target.num, target.sha);
      return actionResponse(session, headers, ok ? "retried" : "stale", {
        rotate: true,
        onSuccess: () => {
          if (ok) {
            this.loops?.wake();
            this.wake();
          }
        },
      });
    }
    if (path === "/dashboard/retry-scope") {
      const result = this.retryScope(form);
      return actionResponse(session, headers, result, {
        rotate: true,
        onSuccess: () => {
          if (result === "retried") this.wake();
        },
      });
    }
    if (path === "/dashboard/retry-ci") {
      const batch = form.get("batch") ?? "";
      const head = form.get("head") ?? "";
      if (!batch || !oid.test(head)) return respond("", 400);
      const result = await this.worker.activity.run("Reintentar CI", () =>
        this.worker.retryCI(
          batch,
          head,
          this.batchRepos.filter((r) => this.repos.includes(r)),
          authorized,
        ),
      );
      return actionResponse(session, headers, result, {
        rotate: true,
        unavailableAsError: true,
        onSuccess: () => this.wake(),
      });
    }
    if (path === "/dashboard/conflicts") {
      const response = this.fixConflict(
        form,
        () => this.sessions.get(sid) === session && session.expires > Date.now(),
      );
      return actionResponse(session, headers, response.result, {
        rotate: form.get("action") !== "status",
        body: () => response,
      });
    }
    if (path === feedbackRoute || path === "/dashboard/orchestrator-merge") {
      const response = await this.worker.activity.run(
        path === "/dashboard/orchestrator-merge"
          ? "Integrar PR del orquestador"
          : reviewMessages.requestFeedback,
        () =>
          this.orchestratorAction(
            path === "/dashboard/orchestrator-merge" ? "merge" : "review",
            form,
            authorized,
          ),
      );
      return actionResponse(session, headers, response.result, {
        rotate: ["sent", "merged", "unknown"].includes(response.result),
        body: () => response,
      });
    }
    if (path === "/dashboard/review" || path === "/dashboard/resolve") {
      const outcome =
        path === "/dashboard/review"
          ? this.requestReview(form)
          : await this.worker.activity.run("Resolver bloqueo de PR", () =>
              this.resolveBlock(form, authorized),
            );
      const response = typeof outcome === "string" ? { result: outcome } : outcome;
      return actionResponse(session, headers, response.result, {
        rotate: response.result !== "rate_limited",
        body: () => response,
        onSuccess: () => {
          if (response.result === "queued" || response.result === "resumed") this.wake();
        },
      });
    }
    if (path === "/dashboard/loops") {
      if (!this.loops) return respond("", 503);
      const loops = this.loops;
      if (form.get("action") === "sync") {
        const now = Date.now();
        const status = loops.requestSync(now);
        const cooldownMs = status === "cooldown" ? loops.syncCooldownRemainingMs(now) : 0;
        return actionResponse(session, headers, status, {
          rotate: true,
          body: () => ({ result: status, status, cooldownMs, board: loops.view() }),
        });
      }
      const change = loops.mutate(form);
      return actionResponse(session, headers, change.result, {
        rotate: true,
        body: () => ({ result: change.result, board: change.board }),
      });
    }
    if (path === "/dashboard/logout") {
      this.sessions.delete(sid);
      headers.set("Set-Cookie", cookie + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
      return redirect("/dashboard");
    }
    if (path === "/dashboard/selector") {
      const change = this.worker.selectors.change(
        form,
        this.batchRepos,
        form.get("action") === "preview" ? this.worker.all() : [],
      );
      return actionResponse(session, headers, change.result, {
        rotate: change.result === "saved",
        body: () => change,
      });
    }
    const mutationResponse = (options: {
      payload: Record<string, unknown>;
      status?: number;
      snapshot?: boolean;
      fallback: { redirect: string } | { text: string } | { errorPage: [string, string, string] };
    }) => {
      const status = options.status ?? 200;
      if (wantsJson) {
        return json(
          options.snapshot === false
            ? options.payload
            : { ...options.payload, snapshot: this.snapshot(session.csrf) },
          status,
        );
      }
      if ("redirect" in options.fallback) return redirect(options.fallback.redirect);
      if ("errorPage" in options.fallback)
        return respond(errorPage(...options.fallback.errorPage), status);
      return respond(options.fallback.text, status);
    };
    if (path === "/dashboard/rollout") {
      if (!this.rollout) return respond("", 404);
      const action = form.get("action") ?? "";
      const saved = this.rollout.decide(form.get("sha") ?? "", action);
      if (saved) session.csrf = random();
      return mutationResponse({
        payload: { result: saved ? action : "stale" },
        status: saved ? 200 : 409,
        fallback: { redirect: "/dashboard" },
      });
    }
    if (path === "/dashboard/worker") {
      const result = this.changeWorker(form);
      if (result === "invalid")
        return mutationResponse({
          status: 400,
          payload: { result, error: "Límites inválidos" },
          fallback: {
            errorPage: [
              "Límites inválidos",
              "Límites inválidos",
              "Revisá los valores ingresados y volvé a intentar desde el panel.",
            ],
          },
        });
      if (result === "stale")
        return mutationResponse({
          status: 409,
          payload: { result },
          fallback: { redirect: "/dashboard?worker=stale" },
        });
      return mutationResponse({
        payload: { result },
        fallback: { redirect: "/dashboard?worker=" + result },
      });
    }
    if (path === "/dashboard/batch-recover") {
      const id = form.get("id")?.trim() ?? "";
      const batch = this.worker.findById(id);
      if (!batch || !this.repos.includes(batch.repo) || !this.batchRepos.includes(batch.repo))
        return mutationResponse({
          status: 404,
          payload: { result: "not-found", ok: false, error: "Lote no encontrado." },
          fallback: { text: "Lote no encontrado" },
        });
      const proofPath = form.get("path")?.trim() ?? "";
      const proofSource = form.get("source")?.trim() ?? "";
      const proofBase = form.get("base")?.trim() ?? "";
      const proof =
        proofPath || proofSource || proofBase
          ? { path: proofPath, source: proofSource, base: proofBase }
          : undefined;
      let code: string = "error";
      let ok = false;
      let reason: string | undefined =
        "No se pudo verificar el lote en GitHub. Volvé a intentarlo más tarde.";
      const done = this.worker.turns.claim(batch.repo, "batch");
      if (!done) return respond("Proyecto ocupado", 409);
      try {
        const res =
          form.get("retry") === "timeout" && !proof
            ? await this.worker.activity.run(
                batch.repo +
                  " · Reintentar integración de " +
                  batch.items.map((i) => "#" + i.pr).join(", "),
                () =>
                  this.worker.retryTimeout(
                    id,
                    () =>
                      authorized() &&
                      this.batchRepos.includes(batch.repo) &&
                      this.repos.includes(batch.repo),
                  ),
              )
            : await this.worker.activity.run(
                batch.repo +
                  " · Recuperar integración de " +
                  batch.items.map((i) => "#" + i.pr).join(", "),
                () => this.worker.recover(batch, proof, authorized),
              );
        code = res.code;
        ok = res.ok;
        reason = res.reason;
        if (res.ok) this.wake();
      } catch {
        code = "error";
        ok = false;
        reason = "No se pudo verificar el lote en GitHub. Volvé a intentarlo más tarde.";
      } finally {
        done();
      }
      if (!authorized())
        return mutationResponse({
          status: 403,
          snapshot: false,
          payload: {
            ok: false,
            error: "La sesión cambió o venció. Actualizá el panel.",
          },
          fallback: { text: "" },
        });
      session.csrf = random();
      return mutationResponse({
        status: ok ? 200 : code === "invalid-path" ? 400 : code === "error" ? 502 : 409,
        payload: {
          result: code,
          ok,
          ...(ok || !reason ? {} : { reason, error: reason }),
        },
        fallback: { redirect: "/dashboard?recover=" + code },
      });
    }
    if (path === "/dashboard/release-settings") {
      const repo = form.get("repo") ?? "";
      const result =
        this.publish.includes(repo) && form.get("confirm") === repo
          ? this.releases.policies.change(repo, form)
          : "invalid";
      if (result === "saved") this.wake();
      return mutationResponse({
        status: result === "saved" ? 200 : result === "stale" ? 409 : 400,
        payload: {
          result,
          ...(result !== "saved" && {
            error:
              result === "stale"
                ? "La configuración cambió. Volvé a abrir los ajustes."
                : "Revisá los días, el horario y los límites.",
          }),
        },
        fallback: { redirect: "/dashboard#releases" },
      });
    }
    if (path !== "/dashboard/release") return respond("", 404);
    const repo = form.get("repo") as Repo;
    if (!this.publish.includes(repo) || form.get("confirm") !== repo)
      return mutationResponse({
        status: 400,
        payload: { result: "invalid", error: "Proyecto no habilitado" },
        fallback: {
          errorPage: [
            "Proyecto no habilitado",
            "Proyecto no habilitado",
            "Este proyecto no está habilitado para releases manuales o la confirmación no coincide.",
          ],
        },
      });
    if (this.worker.controls.stopped(repo))
      return mutationResponse({
        status: 409,
        payload: {
          result: "blocked",
          error: "El proyecto está en pausa. Reanudalo para crear una release.",
        },
        fallback: { redirect: "/dashboard?worker=blocked" },
      });
    const version = "manual-" + new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const retry = form.get("retry");
    if (retry !== null && this.rollout?.draining) {
      const error =
        "El worker está terminando el trabajo activo. Volvé a intentarlo cuando se reabra la cola.";
      return mutationResponse({
        status: 409,
        payload: { result: "blocked", error },
        fallback: { errorPage: ["Reintento bloqueado", "No se inició el reintento", error] },
      });
    }
    const ok =
      retry === null ? this.releases.enqueue(repo, version) : this.releases.retry(repo, retry);
    if (ok) this.wake();
    if (!ok && retry !== null) {
      const latest = this.releases.listRecentPerRepo([repo], 1)[0];
      const unretryable =
        !this.releases.listActive([repo]).length &&
        latest?.version === retry &&
        ["blocked", "failed"].includes(latest.state) &&
        !latest.merge &&
        !latest.pr &&
        !latest.write &&
        !latest.resumeCreation &&
        isCreationInterruptedRelease(latest);
      return mutationResponse({
        status: 409,
        payload: unretryable
          ? {
              result: "unretryable",
              error:
                "La creación de esta release se interrumpió y no se puede reintentar. Inspeccioná la rama en GitHub y creá una nueva release.",
            }
          : {
              result: "stale",
              error: "La release cambió o ya hay otra en curso. Actualizá el panel.",
            },
        fallback: { redirect: "/dashboard#releases" },
      });
    }
    const result = ok ? "queued" : "busy";
    return mutationResponse({
      payload: { result },
      fallback: { redirect: "/dashboard?release=" + result },
    });
  }
}
