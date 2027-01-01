import { randomBytes } from "node:crypto";
import { Activity } from "./activity";
import {
  approvedOriginalCI,
  autonomousHold,
  baseChangedDuringCI,
  canRefreshBase,
  canYieldRetry,
  failedOriginal,
  groupableRecovery,
  idleRecovery,
  integrationReady,
  projectOwner,
  type Resolution,
  recheckExisting,
  recoveryState,
  recoveryUsed,
  reservations,
  resolveBatch,
  resultTimedOut,
  selectedCIFailure,
  selectionRecheckWaiting,
  sourceCIWaiting,
  splitTimeoutRepair,
  staleApproval,
} from "./auto-recovery";
import { inspectConcurrency, localReviewConcurrency, maxBatchSize } from "./batch-limits";
import { BatchStore, type NewerBatchLookup, newerBatchLookup } from "./batch-store";
import {
  changesRequested,
  eligible,
  type Item,
  includesRevision,
  inspectSource,
  type PullCache,
  pullCacheKey,
  reviewable,
} from "./candidate";
import {
  batchCIReads,
  CIReadUnavailable,
  type Corrections,
  checks,
  compareEdits,
  isOpenDevelopPR,
  type PreviousPC,
  type SourceFailure,
  sourceCheck,
  sourceCI,
} from "./ci";
import { retryable, retryRun, retryWait } from "./ci-retry";
import { createLimiter, mapWithConcurrency, runOrderedWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import { type EligibilityStatus, sensitivePatch } from "./eligibility";
import { proveTest } from "./equivalence";
import { type API, github, isGitHubRefusal } from "./github";
import { type IntegrationGate, verifyIntegration } from "./integration-ci";
import { singlePRWorkflow } from "./onboard";
import {
  mergeTree,
  type OriginalPR,
  originalGate,
  originalOpen,
  originalSource,
  prepareOriginal,
  publishCorrection,
  repairSnapshot,
} from "./original-pr";
import { type PCRequest, pcWait, selectionProof, waitingOnPC } from "./pc-ci";
import { type PlanNote, PlanningNotes } from "./planning-notes";
import {
  completeSelection,
  liveSelection,
  recordSourceCheck,
  selectionAllows,
} from "./project-evidence";
import {
  absentSelection,
  publishSelection,
  recheckSelection,
  reconcileFailedSelection,
  refreshSelection,
  unconfirmedSelection,
  unopposedSelectionPull,
} from "./project-publication";
import { collect, fullName as name, type Pull, type Queue, type Repo, targets } from "./queue";
import { quota, ReviewControls } from "./quota";
import type { BatchReason } from "./reasons";
import { type TestProof, verifyTest } from "./recovery";
import { RepoTurns } from "./repo-turns";
import { type BatchReviews, batchReviews } from "./review/batch-reviews";
import {
  advanceCloud,
  type CloudBatch,
  type CloudState,
  classifyRoutineRejection,
  reviewsUnchanged,
} from "./review/cloud-review";
import { ConflictModels } from "./review/conflict-model";
import {
  assessmentField,
  assessmentTarget,
  integrationPrefix,
  missingRepairCode,
  reviewMessages,
  scopePending,
  scopeRejected,
  selectionReady,
} from "./review/contract";
import { keepCommitLine, resultCheck } from "./review/integration";
import { integrationBody, type Proposal } from "./review/integration-notes";
import { loopBudget } from "./review/loop-budget";
import {
  type Assessment,
  applyLoopHistory,
  type ScopeFinding,
  type ScopeResult,
  ScopeReviews,
  scopeOutcome,
} from "./review/manual";
import {
  type PrimaryReview,
  prepareReview,
  type ReviewCall,
  reviewPR,
} from "./review/primary-review";
import type { Provider } from "./review/providers";
import { selectionReviewer } from "./review/receipts";
import {
  deferredReviews,
  reviewWait,
  throttledReviews,
  unchangedReviewBlock,
} from "./review/recovery";
import { runCLI } from "./review/review-cli";
import {
  backendPath,
  batchExclusion,
  inspectionOnly,
  type integrationReview,
  largeChange,
  type Selector,
} from "./review/review-model";
import {
  blockedReview,
  classifyPR,
  mismatchedSession,
  rejectionLabel,
  remoteReviewFailed,
  remoteReviewTimeout,
} from "./review/review-report";
import { type ReviewRequest, ReviewRequests, reviewTarget } from "./review/review-requests";
import { ReviewSelectors } from "./review/review-selector";
import {
  correctedSource,
  fromGitHub,
  oid,
  type Patch,
  type Source as ReviewSource,
} from "./review-patch";
import { ensureWorkerSchema, hasTable } from "./schema";
export type Batch = {
  id: string;
  repo: Repo;
  base_sha: string;
  items: Item[];
  review?: ReturnType<typeof integrationReview>;
  selector?: Selector;
  primaryReviews?: PrimaryReview[];
  localDispatchPending?: boolean;
  dispatchRejected?: boolean;
  dispatchRetryAt?: number;
  dispatchFailures?: number;
  routineWait?: { until: number; elapsed: number };
  cloud?: CloudState;
  reviewFix?: boolean;
  scopeRepair?: { finding: ScopeFinding; publishing?: string; alternative?: boolean };
  publishingSince?: number;
  selected?: true;
  publication?: "preparing" | "sending";
  selectionReviewer?: Provider;
  selectionProof?: string;
  selectionRecheck?: true;
  reviewVerdict?: "ok" | "blocked" | "unknown";
  sourceFailures?: SourceFailure[];
  attempt: number;
  started: number;
  state: string;
  session?: string;
  pr?: number;
  head?: string;
  pendingBase?: string;
  resumedReview?: boolean;
  workflowResumedAt?: number;
  direct?: OriginalPR;
  pc?: PCRequest;
  previousPC?: PreviousPC;
  retryAfter?: number;
  autoRetryAttempted?: boolean;
  previous_pr?: number;
  message?: string;
  ciUrl?: string;
  reason?: BatchReason;
  proof?: TestProof;
  recoveredFrom?: string;
  timeoutRetry?: true;
  isolatedFrom?: string;
  manual?: boolean;
  [assessmentField]?: Assessment;
  recovery?: Resolution[];
  recoveryChecked?: number;
};

export type { NewerBatchLookup };
export { newerBatchLookup };

export type RetryCIContext = {
  paused: boolean;
  isStopped: (repo: Repo) => boolean;
  hasNewerBatch: NewerBatchLookup;
  hasPendingRequest: (repo: Repo, pr: number) => boolean;
};
type VerifiedScopeRepair = {
  repo: Repo;
  base_sha: string;
  isolatedFrom?: string;
  pr: number;
  head_sha: string;
  item: Item;
  finding: ScopeFinding;
  alternative: boolean;
  reviewSource?: ReviewSource;
};
type RepairPlanCache = {
  pull?: Awaited<ReturnType<API>>;
  changesRequested?: boolean;
  sourceCI?: boolean;
};
type Plan = Pick<
  Batch,
  | "repo"
  | "base_sha"
  | "items"
  | "sourceFailures"
  | "previousPC"
  | "proof"
  | "recoveredFrom"
  | "isolatedFrom"
  | "manual"
  | "scopeRepair"
> & {
  [assessmentTarget]?: string;
  resumeRepair?: number;
  automaticReview?: boolean;
  expired?: Batch;
};
type IneligibleRecoveryCode =
  | "paused"
  | "not-hold"
  | "has-pr"
  | "no-session"
  | "attempt-limit"
  | "ineligible-reason"
  | "superseded";
type RecoverCode =
  | "requeued"
  | "late-result"
  | "timeout-queued"
  | IneligibleRecoveryCode
  | "invalid-path"
  | "file-present"
  | "invalid-result"
  | "proof-mismatch"
  | "missing-proof"
  | "stale-pr";
type RecoverResult = {
  ok: boolean;
  code: RecoverCode;
  reason?: string;
};
export type RecoveryEligibility =
  | { eligible: true; timeout?: true }
  | {
      eligible: false;
      code: IneligibleRecoveryCode;
      reason: string;
    };

const reviewHoldMessages = {
  paused: "Revisión interrumpida por una pausa.",
  cloud: remoteReviewFailed,
  cli: "No se pudo verificar el diff o la revisión por CLI. Requiere inspección.",
} as const;

function reviewHoldMessage(stopped: boolean, cloud?: boolean) {
  if (stopped) return reviewHoldMessages.paused;
  return cloud ? reviewHoldMessages.cloud : reviewHoldMessages.cli;
}
type OpenPRs = {
  rows: Pull[];
  hasIntegrating: (ignore?: number) => boolean;
  integrating: (ignore?: number) => boolean;
};

const branch = (b: Batch) => integrationPrefix + b.id;
const loopApprovalWait = "Falta la aprobación de Loop para el commit y la base actuales.";
const workflowHold = "Revisar la configuración de CI para stitch-ci.";
// Earlier versions stopped an approved selection before the first write
// merely because one path looked like backend code. Only that checkpoint
// can be re-planned without proving an integration absent on GitHub.
function obsoleteBackendHold(b: Batch) {
  return (
    b.selected &&
    b.publication === "preparing" &&
    b.attempt === 1 &&
    (b.state === "hold" || b.state === "waiting") &&
    b.reason?.code === "backend_inspection_required" &&
    !b.pr &&
    !b.previous_pr &&
    !b.head &&
    !b.direct &&
    !b.pc &&
    !b.session &&
    !b.cloud &&
    !b.localDispatchPending &&
    !b.manual &&
    !b.isolatedFrom &&
    !b.recoveredFrom &&
    !b.selectionProof &&
    !b.reviewVerdict &&
    !b.publishingSince &&
    !b.scopeRepair &&
    b.items.length > 0 &&
    b.items.every((i) => !i.queuedReview && !inspectionOnly(i)) &&
    !b.recovery?.some(
      (r) =>
        r.next ||
        (r.status !== "sensitive" && r.status !== "waiting") ||
        !b.items.some((i) => i.pr === r.pr && i.head_sha === r.sha),
    )
  );
}
export function resultError(b: Batch, c: any, verifiedPath?: string) {
  return resultCheck(b, c, verifiedPath)?.message;
}
export { status } from "./integration-ci";

function scopeRepairPullEligible(pull: Awaited<ReturnType<API>>, repo: Repo, item: Item): boolean {
  return (
    Boolean(pull) &&
    eligible(pull, repo, item.head_sha) &&
    repairSnapshot(item, pull) &&
    pull.merged === false &&
    !pull.auto_merge &&
    !pull.labels?.some(rejectionLabel)
  );
}
export class Worker {
  readonly turns = new RepoTurns();
  readonly activity = new Activity();
  readonly controls: ReviewControls;
  readonly selectors: ReviewSelectors;
  readonly conflictModels: ConflictModels;
  readonly requests: ReviewRequests;
  private running?: Promise<void>;
  private localReviews = new Map<string, Promise<void>>();
  onWake?: () => void;
  onBackground?: (job: Promise<unknown>) => void;
  loopTimeoutRepair?: (batch: Batch, num: number, sha: string, base: string) => boolean;
  loopSelected?: (repo: Repo, num: number, sha: string, base: string) => boolean;
  loopAdmission?: (repo: Repo, num: number, sha: string, base: string) => boolean;
  loopTargets?: (repo: Repo, conflictRepair?: { num: number; sha: string }) => ReviewRequest[];

  async waitForLocalReviews(id?: string) {
    if (id) {
      await this.localReviews.get(id);
      return;
    }
    while (this.localReviews.size) {
      await Promise.all([...this.localReviews.values()]);
    }
  }

  // Last planning pass only. Never persist diagnostics as job state or use
  // them to decide whether to launch a review.
  private readonly store: BatchStore;
  private readonly planNotes = new PlanningNotes();
  private readonly verifiedScopeRepairs = new WeakMap<Plan, VerifiedScopeRepair>();
  private activeDispatchScopeRepair?: { plan: Plan; verified: VerifiedScopeRepair };
  nextPlanningExpiry(now: number) {
    return this.planNotes.nextExpiry(now);
  }
  get planningRevision() {
    return this.planNotes.revision;
  }
  isPlanning(repo: Repo) {
    return this.planNotes.isPlanning(repo);
  }
  private noteLoopWait(repo: Repo, source: { num: number; sha: string }, independent: boolean) {
    this.note(
      repo,
      {
        status: "eligible",
        ...(independent && { waitingForLoop: true }),
        reason: loopApprovalWait,
      },
      source,
    );
  }

  private routineCoolingDown(repo: Repo, id: string) {
    const until = loopBudget(this.q.db).routineRetryAt(id);
    if (!until) return false;
    this.note(repo, {
      status: "blocked",
      reason: reviewMessages.routineLimit,
      until,
    });
    return true;
  }

  private note(repo: Repo, note: PlanNote, source?: { num: number; sha: string }) {
    this.planNotes.set(repo, note, source);
  }
  planningNote(source: ReviewRequest | Repo): PlanNote | undefined {
    return this.planNotes.get(source);
  }

  routineReady(repo: string) {
    return selectionReady(repo, this.env);
  }
  budget(repos: Repo[], controls = this.controls.read()) {
    const now = Date.now();
    const stopped = this.controls.stops();
    const budget = quota(this.quotaInputs(now - 86_400_000, repos), repos, now, controls, stopped);
    const activeRepos = this.findActive()
      .map((b) => b.repo)
      .filter((repo) => !stopped.includes("*") && !stopped.includes(repo));
    return { ...budget, activeRepos };
  }

  private deferredDispatch(b: Batch, now?: number) {
    const dispatchUntil = Math.max(b.dispatchRetryAt ?? 0, b.routineWait?.until ?? 0);
    if (
      dispatchUntil > (now ?? Date.now()) &&
      (b.dispatchRejected ||
        b.dispatchRetryAt !== undefined ||
        (!b.session && b.primaryReviews?.length === b.items.length))
    )
      return dispatchUntil;
  }

  private deferredRetryAt(b: Batch, now: number): number | undefined {
    if (b.state !== "awaiting" || b.scopeRepair) return undefined;
    const dispatchUntil = this.deferredDispatch(b, now);
    if (dispatchUntil !== undefined) return dispatchUntil;
    if (b.cloud && b.cloud.phase === "review" && !b.reviewFix && b.cloud.jobs.length) {
      const reviewed = b.primaryReviews ?? [];
      const unfinished = b.cloud.jobs.filter(
        (job) => !reviewed.some((r) => r.pr === job.pr && r.head_sha === job.head_sha),
      );
      if (unfinished.length && unfinished.every((job) => (job.retryAt ?? 0) > now))
        return Math.min(...unfinished.map((job) => job.retryAt!));
    }
    return undefined;
  }

  delayMs(repos: Repo[], publishing = false, budget = this.budget(repos)) {
    const now = Date.now();
    const { busySeconds, idleSeconds, order } = budget;
    const ready = new Set(order);
    const active = this.findActive().filter(
      (b) => repos.includes(b.repo) && !this.controls.stopped(b.repo),
    );
    let hasImmediateActive = false;
    let earliestRetryAt = Number.POSITIVE_INFINITY;
    for (const b of active) {
      const retryAt = this.deferredRetryAt(b, now);
      if (retryAt === undefined) {
        hasImmediateActive = true;
        break;
      }
      if (retryAt < earliestRetryAt) earliestRetryAt = retryAt;
    }
    const busy =
      publishing ||
      hasImmediateActive ||
      order.some((r) => this.requests.pending(r).length) ||
      this.hasPendingOrRecovering(order) ||
      this.q.list().some((j) => ready.has(j.repo) && !j.draft && j.state === "queued");
    if (busy) return busySeconds * 1000;
    const idleMs = idleSeconds * 1000;
    if (Number.isFinite(earliestRetryAt)) {
      return Math.min(idleMs, Math.max(busySeconds * 1000, earliestRetryAt - now));
    }
    return idleMs;
  }

  private hasSlot(repo: Repo, budget = this.budget([])) {
    return !budget.activeRepos.includes(repo) && budget.activeRepos.length < budget.parallelBatches;
  }

  private canLaunch(repo: Repo, participants: Repo[], maxItems?: number) {
    if (this.draining()) return false;
    const latest = this.budget(participants);
    return (
      this.hasSlot(repo, latest) &&
      latest.order.includes(repo) &&
      (maxItems === undefined || maxItems <= latest.batchSize)
    );
  }

  private readonly scopeReviews: ScopeReviews;
  scopeDecision(repo: Repo, pr: number, head: string) {
    return this.scopeReviews.latest(repo, pr, head);
  }
  scopeDecisions(targets: readonly { repo: Repo; num: number; sha: string }[]) {
    return this.scopeReviews.latestBatch(targets);
  }
  evaluating(repo: Repo) {
    return this.scopeReviews.busy(repo);
  }
  retryScope(repo: Repo, pr: number, head: string) {
    if (!this.scopeReviews.retry(repo, pr, head)) return false;
    this.recordEligibility(repo, pr, head, {
      status: "waiting",
      source: "worker",
      reason: scopePending,
    });
    this.planNotes.deleteSource(repo, pr, head);
    return true;
  }
  protected scope(
    api: API,
    repo: Repo,
    item: Item,
    base: string,
    current?: () => boolean,
  ): ScopeResult {
    return this.scopeReviews.check(api, repo, item, base, current);
  }
  loopScope(api: API, repo: Repo, item: Item, base: string, current: () => boolean) {
    return this.scope(api, repo, item, base, current);
  }
  private admitted(
    api: API,
    repo: Repo,
    item: Item,
    base: string,
    reject?: (reason: string) => void,
  ) {
    const result = this.scope(api, repo, item, base);
    if (result === "allow") {
      if (item.exampleBlobs || item.screenedBlobs)
        this.recordEligibility(repo, item.pr, item.head_sha, {
          status: "eligible",
          source: "worker",
        });
      return true;
    }
    const detail =
      result === "manual" ? this.scopeReviews.latest(repo, item.pr, item.head_sha) : null;
    const { eligibility, note } = scopeOutcome(result, detail, reject);
    this.recordEligibility(repo, item.pr, item.head_sha, eligibility);
    this.note(repo, note, { num: item.pr, sha: item.head_sha });
    return false;
  }
  constructor(
    public q: Queue,
    public client: (r: Repo) => API = github,
    public request: typeof fetch = fetch,
    private env: Record<string, string | undefined> = process.env,
    private cli: ReviewCall = runCLI,
    private readonly verifyCI: IntegrationGate = verifyIntegration,
    private readonly reviews: BatchReviews = batchReviews(env),
  ) {
    this.controls = new ReviewControls(q.db);
    this.store = new BatchStore(q.db);
    this.scopeReviews = new ScopeReviews(
      q.db,
      env,
      request,
      (r) => this.controls.stopped(r),
      () => this.onWake?.(),
      (repo, item) =>
        !!this.loopTargets?.(repo).some((r) => r.num === item.pr && r.sha === item.head_sha),
      (job) => this.onBackground?.(job),
    );
    this.selectors = new ReviewSelectors(q.db, env);
    this.conflictModels = new ConflictModels(env, request, (repo) =>
      loopBudget(q.db).meter(request, repo, "repair"),
    );
    this.requests = new ReviewRequests(q.db);
    this.client = (r) => this.controls.guard(r, batchCIReads(client(r)));
    ensureWorkerSchema(q.db);
  }
  recordEligibility(
    repo: Repo,
    num: number,
    sha: string,
    status: EligibilityStatus,
    preserveExcluded = false,
  ) {
    this.store.recordEligibility(repo, num, sha, status, preserveExcluded);
  }
  eligibility(enabled?: Set<string>) {
    return this.store.eligibility(enabled);
  }
  all() {
    return this.store.all();
  }
  listForRepos(repos: Repo[]) {
    return this.store.listForRepos(repos);
  }
  listForPRs(repo: Repo, prs: Iterable<number>): Batch[] {
    return this.store.listForPRs(repo, prs);
  }
  findActive() {
    return this.store.findActive();
  }
  findById(id: string) {
    return this.store.findById(id);
  }
  findByPR(repo: Repo, pr: number) {
    return this.store.findByPR(repo, pr);
  }
  findPending(repo: Repo) {
    return this.store.findPending(repo);
  }
  findPendingForRepos(repos: Repo[]) {
    return this.store.findPendingForRepos(repos);
  }
  supersededPRs(repo: Repo) {
    return this.store.supersededPRs(repo);
  }
  quotaInputs(windowStart: number, repos?: Repo[]) {
    return this.store.quotaInputs(windowStart, repos);
  }
  findHeld(repos: Repo[]) {
    return this.store.findHeld(repos);
  }
  findRecovering(repo: Repo) {
    return this.store.findRecovering(repo);
  }
  findWaiting(repos: Repo[]) {
    return this.store.findWaiting(repos);
  }
  private hasNewerBatchForPRs(b: Batch) {
    return this.store.hasNewerBatchForPRs(b);
  }
  private hasPendingOrRecovering(repos: Repo[]) {
    return this.store.hasPendingOrRecovering(repos);
  }
  save(b: Batch, state: string, msg = "", reason?: BatchReason) {
    const changed = b.state !== state || b.message !== msg || b.reason?.code !== reason?.code;
    if (b.state === "waiting" && state !== "waiting") {
      delete b.recovery;
      delete b.recoveryChecked;
    }
    b.state = state;
    b.message = msg;
    if (reason) b.reason = reason;
    else delete b.reason;
    this.store.save(b);
    if (!changed) return;
    this.activity.record(
      b.repo + " · " + b.items.map((i) => "#" + i.pr).join(", ") + " · " + state,
    );
    console.log(b.repo, b.id, state, b.pr || "", msg);
  }
  // Only update the historical record. Saving old job states here would
  // overwrite a sibling's newer session, particularly after a restart.
  private recordRecovery(b: Batch, rows: Resolution[], checked = Date.now()) {
    const original = JSON.stringify(b);
    const state = recoveryState(rows);
    const next = { ...b, state, recovery: rows, recoveryChecked: checked };
    this.store.replaceIfCurrent(b.id, original, next);
    if (JSON.stringify(b.recovery) !== JSON.stringify(rows))
      console.log(
        "Recovery",
        b.repo,
        b.id,
        state,
        rows
          .map((i) => "#" + i.pr + " " + i.status + (i.sha ? " " + i.sha.slice(0, 7) : ""))
          .join(", "),
      );
  }

  // Keep operator decisions on the source, never on its siblings. A newly
  // blocked batch may not have been reconciled by the worker yet.
  setResolution(b: Batch, resolution: Resolution) {
    const rows = b.items.map(({ pr, head_sha }) => {
      if (pr === resolution.pr) return resolution;
      return (
        b.recovery?.find((i) => i.pr === pr) ?? {
          pr,
          sha: head_sha,
          status: "waiting" as const,
          reason: "Pendiente de comprobación.",
        }
      );
    });
    this.recordRecovery(b, rows, 0);
  }

  currentLoopHold(b: Batch, queuedPR?: number) {
    if (JSON.stringify(this.findById(b.id)) !== JSON.stringify(b)) return false;
    // Split recoveries can have a newer batch for an already sent sibling.
    // Check the full snapshot above even for a single source transition.
    let target = b;
    if (queuedPR !== undefined) {
      if (
        !(b.items.length > 1 && autonomousHold(b, queuedPR)) &&
        !splitTimeoutRepair(b, queuedPR) &&
        (b.state !== "recovering" ||
          !b.recovery?.some((r) => r.pr === queuedPR && r.status === "queued" && !r.next))
      )
        return false;
      target = { ...b, items: b.items.filter((i) => i.pr === queuedPR) };
    }
    return (
      target.items.length > 0 &&
      !this.hasNewerBatchForPRs(target) &&
      !this.requests.pending(b.repo).some((x) => target.items.some((i) => i.pr === x.num))
    );
  }

  // Release only the idle reservation seen by Loop. The ordinary planner
  // still checks admission, scope, source CI and the live base before launch.
  resumeLoop(b: Batch, num: number, sha: string) {
    const repo = b.repo;
    return this.q.db
      .transaction(() => {
        if (
          this.controls.stopped(repo) ||
          !autonomousHold(b, num) ||
          (b.items.length > 1 && !b.items.some((i) => i.pr === num && i.head_sha === sha)) ||
          !this.currentLoopHold(b, b.items.length > 1 ? num : undefined) ||
          this.listForRepos([repo]).some((x) =>
            x.recovery?.some((r) => r.pr === num && r.loopHead === sha),
          )
        )
          return false;
        if (
          !this.q.db.run(
            "UPDATE jobs SET state='queued',session=NULL WHERE repo=? AND num=? AND sha=? AND active=1 AND draft=0 AND state IN ('queued','waiting','hold','observing')",
            [repo, num, sha],
          ).changes
        )
          return false;
        this.setResolution(b, {
          pr: num,
          sha,
          status: "skipped",
          loopHead: sha,
          reason: "Revisión de Loop aprobada. Vuelve a la cola de integración.",
        });
        return true;
      })
      .immediate();
  }

  private reconcileConcurrency() {
    const raw = Number(this.env.RECONCILE_CONCURRENCY);
    return Number.isInteger(raw) && raw > 0 ? raw : inspectConcurrency;
  }

  // Only an exact failed scope request can release its own revision.
  // Operator holds and unconfirmed operations survive new commits.
  private changedScopeHeads(
    batch: Batch,
    loopHead?: (repo: Repo, pr: number) => string | undefined,
  ) {
    const heads = new Map<number, string>();
    if (
      batch.pr ||
      batch.previous_pr ||
      recheckExisting(batch) ||
      (batch.cloud && batch.cloud.phase !== "review") ||
      (batch[assessmentField] &&
        (batch[assessmentField].interrupted ||
          !batch[assessmentField].proposal ||
          batch.reviewVerdict !== "blocked"))
    )
      return heads;
    let localTargets: Map<number, string> | undefined;
    const resolveLoopHead =
      loopHead ??
      ((repo: Repo, pr: number) => {
        if (!localTargets) {
          localTargets = new Map();
          for (const target of this.loopTargets?.(repo) ?? []) {
            if (!localTargets.has(target.num)) localTargets.set(target.num, target.sha);
          }
        }
        return localTargets.get(pr);
      });
    for (const row of batch.recovery ?? []) {
      if (row.status !== "observing" || !row.sha || !oid.test(row.sha)) continue;
      const scopeFailure = scopeRejected(row.reason);
      if (!scopeFailure) continue;
      const current = this.q.db
        .query<{ sha: string }, [Repo, number, string, string, string]>(
          `SELECT j.sha FROM jobs j JOIN review_requests r ON r.repo=j.repo AND r.num=j.num
         WHERE j.repo=? AND j.num=? AND r.sha=? AND r.${assessmentTarget}=? AND r.error=?
           AND j.active=1 AND j.draft=0
           AND ((j.state='queued' AND j.sha!=r.sha) OR (j.state='hold' AND j.sha=r.sha))`,
        )
        .get(batch.repo, row.pr, row.sha, batch.id, row.reason);
      if (!current) continue;
      // The jobs table may still hold the old revision until another batch
      // finishes CI. A fresh Loop link can suggest a new SHA for resolveBatch
      // to verify on GitHub. It cannot claim a job or authorize a review.
      const head = current.sha === row.sha ? resolveLoopHead(batch.repo, row.pr) : current.sha;
      if (head && head !== row.sha && oid.test(head) && !includesRevision(batch, row.pr, head))
        heads.set(row.pr, head);
    }
    return heads;
  }

  // A recovery may still need to check an earlier integration's reviews
  // or CI. Keep that link and the existing in-place retry in that case.
  private canReplanReview(b: Batch) {
    if (b.recovery?.some((r) => r.status !== "waiting" || r.next) || !this.currentLoopHold(b))
      return false;
    const parents = new Set(b.items.map((i) => i.queuedReview?.parent ?? b.isolatedFrom));
    for (const id of parents) {
      if (!id) continue;
      const prior = this.findById(id);
      if (!prior || prior.repo !== b.repo || prior.pr || prior.previous_pr || prior.direct)
        return false;
    }
    return true;
  }

  // Return the sources to ordinary planning so Loop can renew its admission
  // after a restart/base change. Do not carry approvals into the next batch.
  private releaseThrottled(b: Batch) {
    const refused = deferredReviews(b);
    if (!refused || !this.canReplanReview(b)) return false;
    this.q.db
      .transaction(() => {
        this.recordRecovery(
          b,
          b.items.map(({ pr, head_sha: sha }) => ({
            pr,
            sha,
            status: "skipped",
            reason: refused.has(pr) ? reviewWait : reviewMessages.scopeRequeued,
          })),
        );
        for (const { pr, head_sha } of b.items) {
          this.q.db.run(
            "UPDATE jobs SET state='queued' WHERE repo=? AND num=? AND sha=? AND state IN ('hold','waiting') AND session IS NULL",
            [b.repo, pr, head_sha],
          );
        }
      })
      .immediate();
    return true;
  }

  // Release only this exact attempt after confirming that publication
  // never started, no candidate exists or its unmerged closure is proven.
  private replanSelection(b: Batch, reason: string) {
    const db = this.q.db;
    const obsolete = obsoleteBackendHold(b);
    return db
      .transaction(() => {
        if (
          this.controls.stopped(b.repo) ||
          !b.selected ||
          (b.publication === "preparing"
            ? obsolete
              ? this.controls.read().paused || !this.currentLoopHold(b)
              : b.state !== "awaiting" ||
                this.store.snapshot(b.id) !== JSON.stringify(b) ||
                this.hasNewerBatchForPRs(b)
            : b.publication || !this.canReplanReview(b))
        )
          return false;
        const approvals = hasTable(db, "loop_approvals");
        for (const item of b.items) {
          db.run(
            "UPDATE jobs SET state='queued' WHERE repo=? AND num=? AND sha=? AND state IN ('hold','waiting','awaiting') AND session IS NULL",
            [b.repo, item.pr, item.head_sha],
          );
          if (approvals)
            db.run("DELETE FROM loop_approvals WHERE key=? AND base=? AND at<=?", [
              b.repo + "/" + item.pr + "/" + item.head_sha,
              b.base_sha,
              b.started,
            ]);
        }
        this.recordRecovery(
          b,
          b.items.map(({ pr, head_sha: sha }) => ({ pr, sha, status: "skipped", reason })),
          obsolete ? 0 : Date.now(),
        );
        return true;
      })
      .immediate();
  }

  private async reconcileHolds(enabled: Repo[]) {
    const now = Date.now();
    const repoTargets = new Map<Repo, Map<number, string>>();
    const loopHeadFor = (repo: Repo, pr: number) => {
      let heads = repoTargets.get(repo);
      if (!heads) {
        heads = new Map();
        for (const target of this.loopTargets?.(repo) ?? []) {
          if (!heads.has(target.num)) heads.set(target.num, target.sha);
        }
        repoTargets.set(repo, heads);
      }
      return heads.get(pr);
    };
    const due = this.findHeld(enabled).filter(
      (b) =>
        b.items.length > 0 &&
        !this.controls.stopped(b.repo) &&
        (obsoleteBackendHold(b) || !b.recoveryChecked || now - b.recoveryChecked >= 5 * 60000) &&
        (b.state !== "observing" || this.changedScopeHeads(b, loopHeadFor).size > 0),
    );
    if (!due.length) return;
    const concurrency = this.reconcileConcurrency();
    const limit = createLimiter(concurrency);
    const limitedClients = new Map<Repo, API>();
    const limitedClient = (repo: Repo): API => {
      let api = limitedClients.get(repo);
      if (!api) {
        const raw = this.client(repo);
        api = (path, method, data) => limit(() => raw(path, method, data));
        limitedClients.set(repo, api);
      }
      return api;
    };
    const baseCache = new Map<Repo, Promise<string>>();
    const baseFor = (repo: Repo) => {
      let pending = baseCache.get(repo);
      if (!pending) {
        pending = (async () => {
          try {
            return (await limitedClient(repo)("branches/develop")).commit.sha;
          } catch (error) {
            baseCache.delete(repo);
            throw error;
          }
        })();
        baseCache.set(repo, pending);
      }
      return pending;
    };
    const repoHistory = new Map<Repo, Batch[]>();
    const historyFor = (repo: Repo) => {
      let rows = repoHistory.get(repo);
      if (!rows) {
        rows = this.listForRepos([repo]);
        repoHistory.set(repo, rows);
      }
      return rows;
    };
    const resolveAndRecord = async (b: Batch, history: Batch[]) => {
      const rows = await resolveBatch(limitedClient(b.repo), b, history, {
        concurrency,
        base: () => baseFor(b.repo),
        changedHeads: this.changedScopeHeads(b, loopHeadFor),
      });
      if (this.controls.stopped(b.repo)) return;
      if (
        failedOriginal(b) &&
        rows.some((r) => r.status === "skipped" && !r.next) &&
        (this.controls.read().paused || !this.currentLoopHold(b))
      )
        return;
      this.recordRecovery(b, rows);
    };
    await mapWithConcurrency(due, concurrency, async (b) => {
      if (this.controls.stopped(b.repo)) return;
      try {
        if (b.selected && b.publication === "sending") return;
        if (obsoleteBackendHold(b) && !this.hasNewerBatchForPRs(b)) {
          this.replanSelection(
            b,
            "Inspección de backend desactualizada. Vuelve a selección y revisión.",
          );
          return;
        }
        if (this.releaseThrottled(b)) return;
        if (b.selected && b.message === selectedCIFailure && b.items.length > 1) {
          const current = () =>
            !this.controls.stopped(b.repo) &&
            !this.controls.read().paused &&
            !this.draining() &&
            this.canReplanReview(b);
          const outcome = await reconcileFailedSelection(
            this.q.db,
            limitedClient(b.repo),
            b,
            this.verifyCI,
            current,
          );
          if (outcome === "recheck" && current() && this.hasSlot(b.repo)) {
            b.selectionRecheck = true;
            b.workflowResumedAt = Date.now();
            this.save(b, "checking");
            return;
          }
          if (outcome === "closed") {
            this.replanSelection(b, "Falló el lote. Cada PR vuelve a revisión individual.");
            return;
          }
        }
        if (
          b.selected &&
          !b.publication &&
          b.message === unconfirmedSelection &&
          this.canReplanReview(b) &&
          (await absentSelection(limitedClient(b.repo), b, branch(b)))
        ) {
          this.replanSelection(
            b,
            "GitHub confirmó que el lote no se publicó. Vuelve a selección y revisión.",
          );
          return;
        }
        const history = historyFor(b.repo);
        if (recheckExisting(b)) {
          // A historical check must never write over a later attempt.
          const idx = history.findIndex((x) => x.id === b.id);
          const newer = idx >= 0 ? history.slice(0, idx) : [];
          if (
            newer.some(
              (x) => x.repo === b.repo && x.items.some((i) => b.items.some((j) => i.pr === j.pr)),
            )
          ) {
            await resolveAndRecord(b, history);
            return;
          }
          // Wait on the original candidate, with a fresh check before any merge.
          // Do not manufacture another PR to get past a missing check or review.
          if (b.state !== "waiting") {
            this.recordRecovery(
              b,
              b.items.map((i) => ({
                pr: i.pr,
                status: "waiting",
                reason: b.pr
                  ? "Se volverán a comprobar los controles del PR de integración."
                  : "Se espera el resultado de la sesión original.",
              })),
            );
          }
          return;
        }
        await resolveAndRecord(b, history);
      } catch (error) {
        console.warn(
          "Recovery pending",
          b.repo,
          b.id,
          error instanceof Error ? error.message : "read error",
        );
      }
    });
  }

  private async openPRs(r: Repo, api: API): Promise<OpenPRs> {
    const replaced = this.supersededPRs(r);
    // Drafts created outside the worker are not integration attempts. Keep
    // reserving every published integration and any draft tied to a real batch.
    const integrations: number[] = [];
    const rows = await collect(r, async (n) => {
      const page = await api("pulls?state=open&base=develop&per_page=100&page=" + n);
      for (const p of page)
        if (
          p.head.repo?.full_name === name(r) &&
          p.head.ref.startsWith(integrationPrefix) &&
          (p.draft !== true ||
            this.store.tracksIntegration(
              r,
              p.head.ref.slice(integrationPrefix.length),
              p.number,
            )) &&
          !replaced.has(p.number)
        )
          integrations.push(p.number);
      return page;
    });
    const hasIntegrating = (ignore?: number) => integrations.some((n) => n !== ignore);
    const integrating = (ignore?: number) => {
      const pending = integrations.find((n) => n !== ignore);
      if (pending === undefined) return false;
      this.note(r, {
        status: "blocked",
        reason: `Sigue abierto el PR de integración #${pending} del proyecto.`,
      });
      return true;
    };
    return { rows, hasIntegrating, integrating };
  }
  private offset = new Map<Repo, number>();
  async plan(r: Repo, fresh = true, excluded?: Set<number>) {
    this.store.pruneEligibility(r, fresh);
    if (fresh) this.planNotes.clear(r);
    const api = this.client(r);
    const { rows, integrating } = await this.openPRs(r, api);
    this.q.replace(r, rows);
    if (integrating()) {
      for (const j of this.q.list().filter((j) => j.repo === r && j.state === "queued" && !j.draft))
        this.recordEligibility(
          r,
          j.num,
          j.sha,
          { status: "waiting", reason: "integrating", source: "worker" },
          true,
        );
      return;
    }
    return this.fillPlan(r, api, rows, undefined, excluded, maxBatchSize, new Map());
  }

  // Consult only the most recent attempt for the exact revision. A changed
  // selector or head must not inherit a previous reviewer-specific delay.
  private delayedReviews(repo: Repo, candidates: { num: number; sha: string }[]) {
    const delayed = new Set<number>();
    if (!candidates.length) return delayed;
    const { settings } = this.selectors.read(repo);
    const tracked = this.reviews.queued(repo) && this.reviews.tracksDelay(settings);
    if (!tracked && !this.loopSelected) return delayed;
    const current = new Map(candidates.map((j) => [j.num, j.sha]));
    for (const b of this.listForPRs(repo, current.keys())) {
      const refused = b.state === "superseded" ? deferredReviews(b) : undefined;
      for (const { pr, head_sha } of b.items) {
        const sha = current.get(pr);
        if (!sha) continue;
        current.delete(pr);
        if (sha !== head_sha) continue;
        // A changed commit is immediately eligible. Otherwise rotate past
        // this preflight while GitHub refreshes the source and test merge.
        if (
          b.state === "superseded" &&
          b.selected &&
          b.publication === "preparing" &&
          b.recoveryChecked
        ) {
          const until = b.recoveryChecked + 5 * 60000;
          if (until > Date.now()) {
            this.note(
              repo,
              {
                status: "eligible",
                reason: "Se volverá a comprobar la selección a partir de",
                until,
              },
              { num: pr, sha },
            );
            delayed.add(pr);
          }
          continue;
        }
        const job = refused?.get(pr);
        if (!tracked || !job || !this.reviews.tracksDelay(settings, job.tier)) continue;
        const unavailable = this.selectors.assessmentUnavailable(repo);
        if (!unavailable && job.retryAt <= Date.now() && this.assessmentCapacity(repo)) continue;
        this.note(
          repo,
          { status: "blocked", reason: unavailable || reviewWait },
          { num: pr, sha: head_sha },
        );
        delayed.add(pr);
      }
      if (!current.size) break;
    }
    return delayed;
  }

  private async fillPlan(
    r: Repo,
    api: API,
    rows: Pull[],
    priority?: Plan,
    excluded = new Set<number>(),
    capacity = maxBatchSize,
    pullCache: PullCache = new Map(),
  ) {
    const items = priority?.items ?? [];
    // A new SHA normally creates a queued job. Keep it out of ordinary
    // batches while its prior batch is being recovered or awaiting a guard.
    const reserved = reservations(this.findHeld([r]), r);
    const retrySources = this.retrySources(r);
    const selected = liveSelection(this.q.db, r);
    const jobs = this.q.list().filter((j) => {
      if (j.repo !== r || j.state !== "queued" || j.draft || excluded.has(j.num)) return false;
      if (!selectionAllows(selected, j.num, j.sha)) return false;
      if (!reserved.has(j.num) && !retrySources.has(j.num)) return true;
      this.recordEligibility(
        r,
        j.num,
        j.sha,
        { status: "waiting", reason: "reserved", source: "worker" },
        true,
      );
      return false;
    });
    // The dashboard imports GitHub separately. Its latest snapshot can
    // still include eligible revisions absent from the worker's queue.
    if (!priority && !jobs.length && !this.planNotes.hasAny(r))
      this.note(r, {
        status: "eligible",
        reason:
          "En el último ciclo no había PRs disponibles en la cola automática. El panel sincroniza GitHub por separado.",
      });
    const { batchSize, singleMinutes } = this.controls.read();
    // A run of ineligible early PRs must not starve the rest of a large backlog.
    const start = (this.offset.get(r) ?? 0) % Math.max(jobs.length, 1);
    const end = start + capacity;
    this.offset.set(r, end < jobs.length ? end : 0);
    if (jobs.length > capacity)
      for (const j of [...jobs.slice(0, start), ...jobs.slice(end)])
        this.note(
          r,
          {
            status: "eligible",
            reason: `El worker comprueba hasta ${maxBatchSize} candidatos por ciclo. Espera su turno.`,
          },
          j,
        );
    const window = jobs.slice(start, end);
    const delayed = this.delayedReviews(r, window);
    const candidates = window.filter((j) => !delayed.has(j.num));
    // GitHub may keep the PR's reported base at an older commit after a merge.
    // Share the live branch lookup across this pass. Launch checks the decision
    // against the final base again if develop moves during planning.
    const limit = createLimiter(inspectConcurrency);
    const limitedApi: API = (...args) => limit(() => api(...args));
    let branchTip: Promise<string> | undefined =
      !priority && candidates.length && !this.controls.stopped(r)
        ? limitedApi("branches/develop").then((branch) => branch.commit.sha)
        : undefined;
    branchTip?.catch(() => {});
    const scopeBase = () => {
      if (priority) return Promise.resolve(priority.base_sha);
      branchTip ??= limitedApi("branches/develop").then((branch) => branch.commit.sha);
      return branchTip;
    };
    let earlyReturn: Plan | undefined;
    await runOrderedWithConcurrency(
      candidates,
      inspectConcurrency,
      async (j, _index, signal) => {
        if (signal.aborted || this.controls.stopped(r)) return;
        const source = await inspectSource(limitedApi, r, j.num, j.sha, { pullCache, signal });
        if (signal.aborted) return;
        if ("reason" in source) return { j, rejected: source };
        const base = await scopeBase();
        if (signal.aborted) return;
        if (this.loopAdmission?.(r, j.num, j.sha, base) === false) {
          // A withdrawn sibling or expired approval prevents publication,
          // but cannot prevent reconciliation of an already observed run.
          if (
            selected.some((m) => m.pr === j.num && m.sha === j.sha && "sourceCI" in m && m.sourceCI)
          ) {
            const run = await sourceCheck(limitedApi, r, source.item, source.pull.head.ref);
            if (!signal.aborted) recordSourceCheck(this.q.db, r, j.num, j.sha, run.pendingCI);
          }
          return { j, loopWait: true as const };
        }
        let latest = source.pull;
        if (priority && latest.mergeable === null) {
          latest = await limitedApi("pulls/" + source.item.pr);
          if (signal.aborted) return;
          if (eligible(latest, r, source.item.head_sha)) {
            pullCache.set(pullCacheKey(r, source.item.pr, source.item.head_sha), latest);
          }
        }
        if (latest.mergeable === false || latest.mergeable_state === "dirty") {
          source.item.conflict = true;
        }
        const priorityPullBlocked =
          Boolean(priority) &&
          (source.item.conflict ||
            latest.mergeable === false ||
            latest.mergeable_state === "dirty" ||
            !eligible(latest, r, source.item.head_sha) ||
            Boolean(latest.auto_merge) ||
            Boolean(latest.labels?.some(rejectionLabel)));
        if (priorityPullBlocked) return;
        const branch = rows.find((p) => p.number === j.num)!.head.ref;
        const [{ failure, pendingCI }, requested] = await Promise.all([
          sourceCheck(limitedApi, r, source.item, branch),
          priority &&
            changesRequested(limitedApi, source.item.pr, {
              ownerId: this.env.DASHBOARD_OWNER_ID,
            }),
        ]);
        return { j, source, base, failure, requested, pendingCI };
      },
      async (result) => {
        if (this.controls.stopped(r)) throw Error("Orquestador en pausa");
        if (!result) return "continue";
        const { j, rejected } = result;
        if (result.loopWait) {
          this.noteLoopWait(r, j, true);
          return "continue";
        }
        if (rejected) {
          this.note(r, { status: "blocked", reason: rejected.reason }, j);
          if (rejected.eligibility) this.recordEligibility(r, j.num, j.sha, rejected.eligibility);
          return "continue";
        }
        // Admission can start a metered review and update eligibility. Only run it
        // once all earlier candidates have left capacity for this one.
        const { source, base, failure, requested } = result;
        const { item } = source;
        if (selected.length) recordSourceCheck(this.q.db, r, j.num, j.sha, result.pendingCI);
        if (!this.admitted(limitedApi, r, item, base)) {
          if (priority) return "continue";
          earlyReturn = await this.repairPlan(r, item, base, undefined, {
            pull: source.pull,
            sourceCI: Boolean(failure),
          });
          return earlyReturn ? "stop" : "continue";
        }
        if (failure === "waiting") {
          this.note(r, { status: "blocked", reason: sourceCIWaiting }, j);
          return "continue";
        }
        // A failing PR has its own repair session. Its siblings stay queued.
        if (failure && priority) return "continue";
        if (failure) {
          earlyReturn = {
            repo: r,
            base_sha: (await api("branches/develop")).commit.sha,
            items: [item],
            sourceFailures: [failure],
          };
          return "stop";
        }
        // Never fill a reviewed selection with an unrelated queued PR.
        if (
          items.length &&
          this.loopSelected?.(r, items[0].pr, items[0].head_sha, base) !==
            this.loopSelected?.(r, item.pr, item.head_sha, base)
        )
          return "continue";
        const individual = inspectionOnly(item) || largeChange(item);
        const skip = batchExclusion(items, item);
        if (skip) {
          this.note(r, { status: "eligible", reason: skip.reason }, j);
          this.recordEligibility(r, j.num, j.sha, {
            status: "waiting",
            reason: skip.waitReason,
            source: "worker",
          });
          return "continue";
        }
        if (priority && requested) return "continue";
        items.push(item);
        if (items.length >= batchSize || individual) return "stop";
        return "continue";
      },
      {
        shouldStop: () => this.controls.stopped(r),
        maxAhead: () => Math.max(inspectConcurrency, batchSize - items.length),
      },
    );
    if (this.controls.stopped(r)) throw Error("Orquestador en pausa");
    if (earlyReturn)
      return completeSelection(this.q.db, r, earlyReturn.items) ? earlyReturn : undefined;
    if (!items.length || !completeSelection(this.q.db, r, items)) return;
    if (
      items.length === 1 &&
      !priority &&
      !this.loopSelected?.(r, items[0].pr, items[0].head_sha, await scopeBase())
    ) {
      const pull = rows.find((p) => p.number === items[0].pr)!;
      const until = Date.parse(pull.created_at) + singleMinutes * 60_000;
      if (Date.now() < until) {
        this.note(
          r,
          {
            status: "eligible",
            until,
            reason:
              batchSize === 1 || inspectionOnly(items[0]) || largeChange(items[0])
                ? "La revisión individual puede empezar a partir de"
                : "Espera otro PR compatible hasta",
          },
          { num: pull.number, sha: pull.head.sha },
        );
        this.recordEligibility(r, items[0].pr, items[0].head_sha, {
          status: "waiting",
          reason: "solo-wait",
          until,
          source: "worker",
        });
        return;
      }
    }
    for (const item of items)
      this.recordEligibility(r, item.pr, item.head_sha, {
        status: "eligible",
        source: "worker",
      });
    this.offset.set(r, 0);
    return (
      priority ?? {
        repo: r,
        base_sha: (await api("branches/develop")).commit.sha,
        items,
      }
    );
  }
  private rejectRequest(request: ReviewRequest, reason: string) {
    this.q.db
      .transaction(() => {
        if (!this.requests.reject(request, reason) || !request[assessmentTarget]) return;
        const target = reviewTarget(this.listForRepos([request.repo]), request);
        if (target?.parent)
          this.setResolution(target.parent, {
            pr: request.num,
            sha: request.sha,
            status: "observing",
            reason,
          });
      })
      .immediate();
  }

  private priorReady(api: API, parent: Batch) {
    return integrationReady(
      api,
      parent,
      parent.previous_pr ? this.findByPR(parent.repo, parent.previous_pr) : undefined,
    );
  }

  private async inspectIndividualCandidate(
    request: ReviewRequest,
    parent: Batch | undefined,
    manual: boolean,
    open: OpenPRs,
    ctx: {
      api: API;
      pullCache: PullCache;
      getBase: () => Promise<string>;
      checkPriorReady: (parent: Batch) => Promise<boolean>;
    },
    signal?: AbortSignal,
  ): Promise<
    | { kind: "aborted" }
    | { kind: "loopWait"; base: string; pendingCI?: boolean }
    | { kind: "skip" }
    | { kind: "integrating" }
    | { kind: "reject"; reason: string }
    | {
        kind: "blockedRecovery";
        blocked: NonNullable<Awaited<ReturnType<typeof unchangedReviewBlock>>>;
      }
    | {
        kind: "ready";
        item: Item & { lines: number };
        latest: Awaited<ReturnType<API>>;
        base_sha: string;
        previousPC?: PreviousPC;
        failure: Awaited<ReturnType<typeof sourceCI>>;
        pendingCI: boolean;
      }
  > {
    const { repo, num, sha } = request;
    const { api } = ctx;
    if (signal?.aborted) return { kind: "aborted" };
    if (parent && !(await ctx.checkPriorReady(parent)))
      return { kind: "reject", reason: "La integración original no se puede reemplazar." };
    if (signal?.aborted) return { kind: "aborted" };
    if (open.hasIntegrating(parent?.pr)) return { kind: "integrating" };
    const stale = "El PR cambió o ya no está disponible para develop.";
    if (!open.rows.some((p) => p.number === num && p.head.sha === sha && !p.draft))
      return { kind: "reject", reason: stale };
    if (signal?.aborted) return { kind: "aborted" };
    const source = await inspectSource(api, repo, num, sha, {
      pullCache: ctx.pullCache,
      signal,
    });
    if (signal?.aborted) return { kind: "aborted" };
    if ("reason" in source) return { kind: "reject", reason: source.reason };
    const { item } = source;
    let latest = source.pull;
    if (parent && inspectionOnly(item) && request[assessmentTarget] === undefined)
      return { kind: "reject", reason: "Este cambio requiere inspección manual." };
    if (latest.mergeable === null) {
      latest = await api("pulls/" + num);
      if (signal?.aborted) return { kind: "aborted" };
      if (eligible(latest, repo, sha)) {
        ctx.pullCache.set(pullCacheKey(repo, num, sha), latest);
      }
    }
    const pullReject = !eligible(latest, repo, sha)
      ? stale
      : latest.labels?.some(rejectionLabel)
        ? "GitHub registra una etiqueta de rechazo."
        : latest.auto_merge
          ? "GitHub tiene activado el auto-merge del PR."
          : undefined;
    if (latest.mergeable === false || latest.mergeable_state === "dirty") item.conflict = true;
    const requestedChanges = "GitHub registra cambios solicitados.";
    const hasChangesRequested = () =>
      changesRequested(api, num, { ownerId: this.env.DASHBOARD_OWNER_ID });
    if (pullReject) {
      const requested = await hasChangesRequested();
      if (signal?.aborted) return { kind: "aborted" };
      return {
        kind: "reject",
        reason: requested ? requestedChanges : pullReject,
      };
    }
    const needsBaseForPC = Boolean(parent?.pc && parent.direct && approvedOriginalCI(parent, sha));
    if (!parent || (!needsBaseForPC && manual)) {
      const [requested, base_sha, { failure, pendingCI }] = await Promise.all([
        hasChangesRequested(),
        ctx.getBase(),
        sourceCheck(api, repo, item, latest.head.ref),
      ]);
      if (signal?.aborted) return { kind: "aborted" };
      if (requested) return { kind: "reject", reason: requestedChanges };
      return { kind: "ready", item, latest, base_sha, failure, pendingCI };
    }
    const [requested, base_sha, prefetchedFailure] = await Promise.all([
      hasChangesRequested(),
      ctx.getBase(),
      !needsBaseForPC ? sourceCheck(api, repo, item, latest.head.ref) : Promise.resolve(undefined),
    ]);
    if (signal?.aborted) return { kind: "aborted" };
    if (requested) return { kind: "reject", reason: requestedChanges };
    // The recovery may have been queued before a restart or a base change.
    if (!manual) {
      if (this.loopAdmission?.(repo, num, sha, base_sha) === false)
        return { kind: "loopWait", base: base_sha, pendingCI: prefetchedFailure?.pendingCI };
      const blocked = await unchangedReviewBlock(api, parent, sha, base_sha);
      if (signal?.aborted) return { kind: "aborted" };
      if (blocked) return { kind: "blockedRecovery", blocked };
    }
    const refresh = canRefreshBase(parent, sha, base_sha);
    if (
      !manual &&
      staleApproval(parent, sha) &&
      (!refresh || recoveryUsed(parent, this.listForRepos([repo]), num, sha, base_sha))
    )
      return { kind: "skip" };
    // Only transfer the old run cursor for the identical reviewed branch.
    const previousPC =
      parent.pc &&
      parent.direct &&
      approvedOriginalCI(parent, sha) &&
      parent.direct.branch === latest.head.ref &&
      refresh
        ? {
            base: parent.base_sha,
            head: sha,
            branch: parent.direct.branch,
            run: parent.pc.run,
            attempt: parent.pc.attempt,
          }
        : undefined;
    const { failure, pendingCI } =
      prefetchedFailure ?? (await sourceCheck(api, repo, item, latest.head.ref, previousPC));
    if (signal?.aborted) return { kind: "aborted" };
    return { kind: "ready", item, latest, base_sha, previousPC, failure, pendingCI };
  }

  private retrySources(repo: Repo) {
    return new Set(
      this.store
        .listPending(repo)
        .flatMap((b) => (b.state === "retryQueued" && b.direct && b.pr ? [b.pr] : [])),
    );
  }

  private checkRetrySources(b: Batch) {
    const reserved = this.retrySources(b.repo);
    if (b.items.some((item) => reserved.has(item.pr))) throw Error("Source reserved for CI retry");
  }

  // Loop alone releases a selection. An idle recovery outside it would
  // otherwise hold the project while the selection excludes its own PR.
  projectOwner(r: Repo, reserved: Map<number, Batch>, selected = liveSelection(this.q.db, r)) {
    return projectOwner(
      reserved,
      (b) =>
        selected.length > 0 &&
        idleRecovery(b) &&
        !(
          b.publishingSince !== undefined && this.controls.elapsed(r, b.publishingSince) < 120000
        ) &&
        !selected.some((m) => reserved.get(m.pr) === b),
    );
  }

  private async nextPlan(r: Repo, held = this.findHeld([r])): Promise<Plan | undefined> {
    // Unfinished work owns the project, but only active work uses a global slot.
    const reserved = reservations(held, r);
    const selected = liveSelection(this.q.db, r);
    const owner = this.projectOwner(r, reserved, selected);
    const retrySources = this.retrySources(r);
    const allowed = (pr: number, sha: string) =>
      selectionAllows(selected, pr, sha) &&
      !retrySources.has(pr) &&
      (!owner || reserved.get(pr) === owner);
    const requests = this.requests.pending(r).filter((x) => allowed(x.num, x.sha));
    if (!owner && !requests.length) {
      const queued = this.store.queuedRepair(r);
      if (queued && allowed(queued.num, queued.sha)) {
        const api = this.client(r);
        const { rows, integrating } = await this.openPRs(r, api);
        this.q.replace(r, rows);
        if (integrating()) return;
        const source = await inspectSource(api, r, queued.num, queued.sha);
        if (source.item) {
          const base = (await api("branches/develop")).commit.sha;
          const plan = await this.repairPlan(r, source.item, base, undefined, {
            pull: source.pull,
          });
          if (plan) return plan;
        }
        // Refresh against the new head, base, or automation setting through
        // normal planning. Never promote the rejected source on a failed retry.
        this.store.clearRepair(r, queued.num, queued.sha);
      }
    }
    // These candidates are derived from fresh Loop evidence. Do not persist
    // them as owner requests that would survive disabling automation.
    const automatic =
      this.loopTargets?.(r).filter(
        (target) => target[assessmentTarget] && allowed(target.num, target.sha),
      ) ?? [];
    const automaticSet = new Set(automatic);
    const candidates: {
      request: ReviewRequest;
      parent?: Batch;
      manual: boolean;
      isAutomatic: boolean;
      isolated: boolean;
    }[] = [];
    if (requests.length || automatic.length) {
      const history = this.listForRepos([r]);
      for (const request of [...requests, ...automatic]) {
        const target = reviewTarget(history, request);
        if (!target) {
          if (!automaticSet.has(request))
            this.requests.reject(request, "El PR ya no admite una nueva revisión.");
          continue;
        }
        // Reconciliation records all siblings before we link a new attempt.
        if (target.parent && !target.parent.recovery) continue;
        candidates.push({
          request,
          parent: target.parent,
          manual: true,
          isAutomatic: automaticSet.has(request),
          isolated:
            request[assessmentTarget] !== undefined ||
            Boolean(target.parent && !groupableRecovery(target.parent, request.sha)),
        });
      }
    }
    // An integration blocking a manual request may itself need recovery.
    // Prefer unchanged siblings within the current batch.
    const queue = held
      .filter((b) => b.state === "recovering" && b === owner)
      .flatMap((b) =>
        (b.recovery ?? [])
          .filter((row) => row.status === "queued")
          .map((row) => ({
            b,
            row,
            changed: !row.sha || !includesRevision(b, row.pr, row.sha),
          })),
      )
      .sort((a, b) => Number(a.changed) - Number(b.changed));
    for (const { b, row } of queue) {
      if (!row.sha || !allowed(row.pr, row.sha) || requests.some((x) => x.num === row.pr)) continue;
      candidates.push({
        request: { repo: r, num: row.pr, sha: row.sha },
        parent: b,
        manual: false,
        isAutomatic: false,
        isolated: !groupableRecovery(b, row.sha),
      });
    }
    if (!requests.length && !candidates.length) {
      const plan = owner ? undefined : await this.plan(r, false);
      if (plan || this.planningNote(r)?.status === "blocked") return plan;
      for (const prior of this.findWaiting([r])) {
        if ((owner && prior.id !== owner.id) || retrySources.has(prior.items[0]?.pr)) continue;
        if (!this.declinedRepair(prior) || !this.repairEnabled(r, prior.items[0])) continue;
        const repair = await this.repairPlan(r, prior.items[0], prior.base_sha, prior.id);
        if (repair) return repair;
      }
      return;
    }

    const api = this.client(r);
    const limit = createLimiter(inspectConcurrency);
    const limitedApi: API = (...args) => limit(() => api(...args));
    let branchTip: Promise<string> | undefined = candidates.length
      ? limitedApi("branches/develop").then((branch) => branch.commit.sha)
      : undefined;
    branchTip?.catch(() => {});
    const open = await this.openPRs(r, limitedApi);
    this.q.replace(r, open.rows);
    const { batchSize } = this.controls.read();
    const items: Item[] = [];
    let first: Plan | undefined;
    let winner: Plan | undefined;
    let waitingForLoop = false;
    let inspected = 0;
    const pullCache: PullCache = new Map();
    const priorReadyCache = new Map<string, Promise<boolean>>();
    const checkPriorReady = (parent: Batch) => {
      let pending = priorReadyCache.get(parent.id);
      if (!pending) {
        pending = this.priorReady(limitedApi, parent);
        priorReadyCache.set(parent.id, pending);
      }
      return pending;
    };
    const getBase = () => {
      if (first) return Promise.resolve(first.base_sha);
      branchTip ??= limitedApi("branches/develop").then((branch) => branch.commit.sha);
      return branchTip;
    };
    const ctx = { api: limitedApi, pullCache, getBase, checkPriorReady };

    const evaluate = (entries: typeof candidates) =>
      runOrderedWithConcurrency(
        entries,
        inspectConcurrency,
        (candidate, _index, signal) =>
          this.inspectIndividualCandidate(
            candidate.request,
            candidate.parent,
            candidate.manual,
            open,
            ctx,
            signal,
          ),
        async (res, candidate) => {
          if (first && (items.length >= batchSize || inspected >= maxBatchSize)) return "stop";
          const { request, parent, manual, isAutomatic, isolated } = candidate;
          if (first && isolated) return "continue";
          inspected++;
          if (res.kind === "aborted" || res.kind === "skip") return "continue";
          if (res.kind === "loopWait") {
            if (selected.length && res.pendingCI !== undefined)
              recordSourceCheck(this.q.db, r, request.num, request.sha, res.pendingCI);
            // An individually queued replacement has passed priorReady and
            // still needs Loop admission. Keep first refusal next tick, but
            // let independent admitted PRs use this idle turn in the meantime.
            const yieldProject =
              candidates.length === 1 &&
              parent === owner &&
              parent?.items.length === 1 &&
              !parent.previous_pr &&
              !parent.scopeRepair &&
              (!parent.pr || (!!parent.direct && parent.pr === request.num)) &&
              ((parent[assessmentField]?.interrupted === true &&
                !parent.session &&
                !parent.cloud?.jobs.length &&
                !includesRevision(parent, request.num, request.sha)) ||
                (parent.direct &&
                  !parent.direct.ci?.pending &&
                  parent.reviewVerdict === "ok" &&
                  !includesRevision(parent, request.num, request.sha)) ||
                canRefreshBase(parent, request.sha, res.base));
            if (yieldProject) waitingForLoop = true;
            this.noteLoopWait(r, request, yieldProject);
            return "continue";
          }
          if (res.kind === "integrating") {
            open.integrating(parent?.pr);
            return "continue";
          }
          const reject = (message: string) => {
            this.note(r, { status: "blocked", reason: message }, request);
            if (manual && !isAutomatic) this.rejectRequest(request, message);
            return undefined;
          };
          if (res.kind === "reject") {
            reject(res.reason);
            return "continue";
          }
          if (res.kind === "blockedRecovery") {
            if (parent) this.recordRecovery(parent, [res.blocked]);
            return "continue";
          }
          let plan: Plan | undefined;
          if (selected.length)
            recordSourceCheck(this.q.db, r, request.num, request.sha, res.pendingCI);
          if (!this.admitted(api, r, res.item, res.base_sha, reject)) {
            if (parent && !manual && !parent.pr && !parent.previous_pr) {
              plan = await this.repairPlan(r, res.item, res.base_sha, parent.id, {
                pull: res.latest,
                changesRequested: false,
                sourceCI: res.previousPC ? undefined : Boolean(res.failure),
              });
            }
          } else if (res.failure === "waiting") {
            this.note(r, { status: "blocked", reason: sourceCIWaiting }, request);
          } else if (
            isAutomatic &&
            (res.item.conflict || inspectionOnly(res.item) || res.failure)
          ) {
            reject("Se espera un PR sin conflictos, sin inspección obligatoria y con CI válido.");
          } else {
            plan = {
              repo: r,
              base_sha: res.base_sha,
              items: [res.item],
              isolatedFrom: parent?.id,
              resumeRepair:
                parent?.message === mismatchedSession && parent.items[0]?.head_sha === request.sha
                  ? parent.previous_pr
                  : undefined,
              manual,
              previousPC: res.previousPC,
              sourceFailures: res.failure ? [res.failure] : undefined,
            };
          }
          if (!plan) {
            if (first && inspected >= maxBatchSize) return "stop";
            return "continue";
          }
          const item = plan.items[0];
          if (
            isolated ||
            plan.scopeRepair ||
            plan.sourceFailures ||
            item.conflict ||
            largeChange(item) ||
            inspectionOnly(item)
          ) {
            if (!first) {
              winner = {
                ...plan,
                [assessmentTarget]: request[assessmentTarget],
                automaticReview: isAutomatic,
              };
              const verified = this.verifiedScopeRepairs.get(plan);
              if (verified) {
                this.verifiedScopeRepairs.delete(plan);
                this.verifiedScopeRepairs.set(winner, verified);
              }
              return "stop";
            }
            if (inspected >= maxBatchSize) return "stop";
            return "continue";
          }
          const skip = batchExclusion(items, item);
          if (skip) {
            this.note(r, { status: "eligible", reason: skip.reason }, request);
            if (first && inspected >= maxBatchSize) return "stop";
            return "continue";
          }
          first ??= plan;
          items.push({
            ...item,
            queuedReview: {
              manual,
              parent: parent?.id,
              previousPC: plan.previousPC,
            },
          });
          if (items.length >= batchSize || inspected >= maxBatchSize) return "stop";
          return "continue";
        },
        {
          shouldStop: () => this.controls.stopped(r),
          shouldSkip: (candidate) => Boolean(first && candidate.isolated),
          maxAhead: () => Math.max(inspectConcurrency, batchSize - items.length),
        },
      );
    await evaluate(candidates);
    if (waitingForLoop && !requests.length && !open.hasIntegrating()) {
      // fillPlan excludes every claimed source. Check older, independently
      // admitted original-PR recoveries through their own parent first.
      const base = await getBase();
      const alternatives: typeof candidates = [];
      for (const [num, parent] of reserved) {
        if (
          retrySources.has(num) ||
          parent === owner ||
          parent.state !== "recovering" ||
          parent.items.length !== 1 ||
          parent.manual ||
          parent.previous_pr ||
          parent.scopeRepair ||
          parent.pr !== num ||
          !parent.direct ||
          parent.direct.ci?.pending ||
          parent.reviewVerdict !== "ok"
        )
          continue;
        const row = parent.recovery?.find((r) => r.pr === num && r.status === "queued" && !r.next);
        if (
          !row?.sha ||
          !open.rows.some((p) => p.number === num && p.head.sha === row.sha && !p.draft) ||
          !this.currentLoopHold(parent, num)
        )
          continue;
        const request = { repo: r, num, sha: row.sha };
        if (!this.loopAdmission?.(r, num, row.sha, base)) {
          this.noteLoopWait(r, request, true);
          continue;
        }
        alternatives.push({
          request,
          parent,
          manual: false,
          isAutomatic: false,
          isolated: true,
        });
        if (alternatives.length + inspected >= maxBatchSize) break;
      }
      await evaluate(alternatives);
    }
    if (winner) return winner;
    const excluded = new Set<number>();
    for (const request of requests) excluded.add(request.num);
    if (first) {
      // Keep the original single-PR plan if no compatible sibling fits.
      const group = {
        repo: r,
        base_sha: first.base_sha,
        items,
        manual: first.manual,
      };
      if (!owner && items.length < batchSize && inspected < maxBatchSize) {
        await this.fillPlan(
          r,
          api,
          open.rows,
          group,
          excluded,
          maxBatchSize - inspected,
          pullCache,
        );
      }
      if (items.length === 1) return first;
      if ((await api("branches/develop")).commit.sha !== group.base_sha) return;
      return group;
    }
    // Preserve any per-PR waits discovered during individual recovery.
    if (
      (!owner || waitingForLoop) &&
      (!requests.length || retrySources.size) &&
      !open.integrating()
    ) {
      const capacity = waitingForLoop ? maxBatchSize - inspected : maxBatchSize;
      if (capacity > 0)
        return this.fillPlan(r, api, open.rows, undefined, excluded, capacity, pullCache);
      return;
    }
    if (!this.planNotes.hasProjectNote(r))
      this.note(r, {
        status: "eligible",
        reason: "Hay una revisión en cola con prioridad.",
      });
  }

  // Called inside the same write transaction that reserves the session.
  private claimSource(b: Batch, item: Item, request?: ReviewRequest, automatic = false) {
    const parentId = item.queuedReview?.parent ?? b.isolatedFrom;

    if (request) {
      const target = reviewTarget(this.listForRepos([b.repo]), request);
      if (!target || target.parent?.id !== parentId) throw Error("Review target changed");
      if (automatic) {
        if (
          target.reassess !== "manual" ||
          target.parent?.[assessmentField] ||
          this.requests.get(request)
        )
          throw Error("Automatic review target changed");
      } else this.requests.claim(request);
    }
    if (!parentId) return;

    const parent = this.findById(parentId);
    const row = parent?.recovery?.find((x) => x.pr === item.pr);
    if (!parent || parent.repo !== b.repo || !row) throw Error("Recovery already claimed");
    if (!request) {
      if (this.requests.get({ repo: b.repo, num: item.pr, sha: item.head_sha })?.error === null)
        throw Error("Manual review pending");
      const repeated = recoveryUsed(
        parent,
        this.listForRepos([b.repo]),
        item.pr,
        item.head_sha,
        canRefreshBase(parent, item.head_sha, b.base_sha) ? b.base_sha : undefined,
      );
      if (
        parent.state !== "recovering" ||
        row.status !== "queued" ||
        row.sha !== item.head_sha ||
        repeated
      )
        throw Error("Recovery already claimed");
    }
    this.recordRecovery(
      parent,
      parent.recovery!.map((x) =>
        x === row
          ? {
              ...x,
              sha: item.head_sha,
              status: "sent",
              next: b.id,
              reason:
                b.items.length > 1 ? "Revisión en lote iniciada." : "Revisión individual iniciada.",
            }
          : x,
      ),
    );
  }

  // Preserve the time already spent on review without changing the real
  // start used for rolling quotas and CI evidence. Operator pauses may overlap.
  private batchElapsed(b: Batch, now = Date.now()) {
    if (!b.routineWait) return this.controls.elapsed(b.repo, b.started, now);
    return b.routineWait.elapsed + this.controls.elapsed(b.repo, b.routineWait.until, now);
  }
  private workflowElapsed(b: Batch) {
    return b.workflowResumedAt === undefined
      ? this.batchElapsed(b)
      : this.controls.elapsed(b.repo, b.workflowResumedAt);
  }
  private deferRoutine(b: Batch, until: number) {
    if (!b.routineWait || until > b.routineWait.until)
      b.routineWait = { until, elapsed: this.batchElapsed(b) };
  }

  private reviewSession(b: Batch, initialSnapshot = JSON.stringify(b)) {
    const superseded = Symbol();
    let snapshot = initialSnapshot;
    const checkpoint = (state: string, message = "", reason?: BatchReason) => {
      this.q.db
        .transaction(() => {
          if (this.store.snapshot(b.id) !== snapshot) throw superseded;
          this.save(b, state, message, reason);
          snapshot = JSON.stringify(b);
        })
        .immediate();
    };
    const stopped = () => this.controls.stopped(b.repo) || this.controls.read().paused;
    const checkDeadline = () => {
      if (this.batchElapsed(b) < 3600000) return;
      checkpoint("hold", remoteReviewTimeout);
      throw superseded;
    };
    return {
      superseded,
      checkpoint,
      checkDeadline,
      stopped,
      snapshot: () => snapshot,
    };
  }

  // Primary decisions apply to individual immutable PRs. A positive review is
  // never a substitute for the integrator's correlated commit or the CI gate.
  private async reviewSources(b: Batch, fix?: { sha: string; files: Patch[] }) {
    const api = this.client(b.repo);
    const reviews = b.primaryReviews!;
    // A second poll may have resumed the same persisted request. Only the
    // holder of the current snapshot can reserve the next external action.
    const { superseded, checkpoint, checkDeadline, stopped, snapshot } = this.reviewSession(b);
    try {
      if (stopped()) return false;
      checkDeadline();
      if (b.cloud) {
        if (b.cloud.phase === "review" && b.cloud.jobs.length) {
          const now = Date.now();
          const unfinished = b.cloud.jobs.filter(
            (job) => !reviews.some((r) => r.pr === job.pr && r.head_sha === job.head_sha),
          );
          if (unfinished.length && unfinished.every((job) => (job.retryAt ?? 0) > now))
            return false;
        }
        const beforeSend = async (item?: Item) => {
          if (!this.reviews.queued(b.repo) || stopped()) throw Error("Revisión interrumpida");
          // Revalidate the target at each dispatch, then the full batch before integration.
          const target = item ? { ...b, items: [item] } : b;
          const inputs = await this.inputs(target, api, true, stopped);
          if (!this.reviews.queued(b.repo) || inputs === "stale" || stopped())
            throw Error("Revisión interrumpida");
          if (inputs === "waiting") throw superseded;
          checkDeadline();
          if (this.needsFix(target, inputs.failures)) {
            this.queueSourceFix(b, checkpoint);
            throw superseded;
          }
        };
        await beforeSend();
        if (
          !(await advanceCloud(b as CloudBatch, {
            api,
            budget: loopBudget(this.q.db),
            deferRoutine: (until) => this.deferRoutine(b, until),
            hold: (message, reason) => {
              checkpoint("hold", message, reason);
              throw superseded;
            },
            request: loopBudget(this.q.db).meter(this.request, b.repo, "review"),
            env: this.env,
            beforeSend,
            stopped,
            save: () => checkpoint("awaiting"),
          }))
        ) {
          if (throttledReviews(b) && this.canReplanReview(b)) checkpoint("hold", reviewWait);
          return false;
        }
      } else {
        const pending: number[] = [];
        for (const [index, item] of b.items.entries()) {
          const expectedSha = fix ? fix.sha : item.head_sha;
          const previous = reviews.find((r) => r.pr === item.pr);
          if (previous) {
            if (previous.head_sha !== expectedSha) throw Error("Changed repair");
            continue;
          }
          pending.push(index);
        }
        if (pending.length) {
          if (!this.localReviews.has(b.id)) {
            this.startLocalReview(b, fix, snapshot(), pending);
          }
          return false;
        }
      }
      const blocked = reviews.filter((r) => r.verdict === "blocked");
      if (blocked.length) {
        b.reviewVerdict = "blocked";
        checkpoint(
          "hold",
          reviewMessages.rejectionConfirmed + blocked.map((r) => "#" + r.pr).join(", ") + ".",
        );
        return false;
      }
      if (reviews.some((r) => r.verdict !== "ok")) {
        checkpoint("hold", "Revisión pendiente de comprobación manual.");
        return false;
      }
      if (!(await reviewsUnchanged(b, api, { stopped }))) throw Error("Cambió la revisión");
      const inputs = await this.inputs(b, api, true, stopped);
      if (inputs === "stale") {
        checkpoint("hold", "Inputs changed", { code: "inputs_changed" });
        return false;
      }
      if (inputs === "waiting") {
        if (fix) checkpoint("hold", sourceCIWaiting);
        return false;
      }
      if (this.needsFix(b, inputs.failures)) {
        this.queueSourceFix(b, checkpoint);
        return false;
      }
      if (stopped()) throw Error("paused");
      checkDeadline();
      if (b.cloud) {
        b.cloud.phase = fix ? "integration" : "sending";
        checkpoint("awaiting");
      } else if (!fix) {
        // A lost response can still create a remote session. Reserve the send
        // using the same persisted snapshot as the background review.
        b.localDispatchPending = true;
        checkpoint("awaiting");
      }
      return true;
    } catch (error) {
      if (error === superseded || error instanceof CIReadUnavailable) return false;
      // Don't leak CLI output, tokens, or patch contents to logs/dashboard.
      checkpoint("hold", reviewHoldMessage(stopped(), Boolean(b.cloud)));
      return false;
    }
  }

  private startLocalReview(
    b: Batch,
    fix: { sha: string; files: Patch[] } | undefined,
    initialSnapshot: string,
    pending: number[],
  ) {
    const api = this.client(b.repo);
    const { superseded, checkpoint, stopped } = this.reviewSession(b, initialSnapshot);
    const timedOut = Symbol();
    const ordered: (PrimaryReview | undefined)[] = b.items.map((item) =>
      b.primaryReviews?.find((r) => r.pr === item.pr),
    );
    let job: Promise<void> | undefined;
    job = this.activity.run(
      b.repo + " · Revisión local de " + b.items.map((i) => "#" + i.pr).join(", "),
      async () => {
        await Promise.resolve();
        try {
          await mapWithConcurrency(pending, localReviewConcurrency, async (index) => {
            if (stopped()) throw Error("paused");
            if (this.batchElapsed(b) > 3600000) throw timedOut;
            const item = b.items[index];
            const source = fix
              ? correctedSource(b.repo, b.base_sha, item, fix)
              : await fromGitHub(api, b.repo, b.base_sha, item);
            if (stopped()) throw Error("paused");
            const review = await reviewPR(
              source,
              (model, input) => {
                if (stopped()) throw Error("paused");
                return this.cli(model, input);
              },
              fix ? 2 : b.attempt,
              b.selector,
            );
            if (stopped()) throw Error("paused");
            ordered[index] = review;
            b.primaryReviews = ordered.filter((r): r is PrimaryReview => Boolean(r));
            checkpoint("awaiting");
          });
          if (stopped()) throw Error("paused");
        } catch (error) {
          if (error === superseded) return;
          try {
            if (error === timedOut) {
              checkpoint("hold", remoteReviewTimeout);
              return;
            }
            // Don't leak CLI output, tokens, or patch contents to logs/dashboard.
            checkpoint("hold", reviewHoldMessage(stopped()));
          } catch (checkpointError) {
            if (checkpointError !== superseded) throw checkpointError;
          }
        } finally {
          if (this.localReviews.get(b.id) === job) this.localReviews.delete(b.id);
          this.onWake?.();
        }
      },
    );
    this.localReviews.set(b.id, job);
    this.onBackground?.(job);
  }

  private assessmentCapacity(repo: Repo) {
    return this.reviews.canAssess(repo, loopBudget(this.q.db));
  }
  private repairEnabled(repo: Repo, item: Item) {
    return (
      !this.controls.stopped(repo) &&
      !this.controls.read().paused &&
      this.loopTargets?.(
        repo,
        item.conflict ? { num: item.pr, sha: item.head_sha } : undefined,
      ).some((r) => r.num === item.pr && r.sha === item.head_sha) === true &&
      !this.requests.get({ repo, num: item.pr, sha: item.head_sha })
    );
  }

  private declinedRepair(b: Batch) {
    return (
      b.scopeRepair &&
      !b.scopeRepair.alternative &&
      !b.scopeRepair.publishing &&
      b.state === "waiting" &&
      b.items.length === 1 &&
      b.message === blockedReview &&
      !!b.session &&
      !b.head &&
      !b.pr &&
      this.reviews.isRepair(b) &&
      b.recovery?.length === 1 &&
      b.recovery[0].status === "waiting" &&
      b.recovery[0].sha === b.items[0].head_sha
    );
  }

  private async scopeRepairReviewOrCIBlocked(
    api: API,
    repo: Repo,
    item: Item,
    cached?: RepairPlanCache,
  ): Promise<boolean> {
    const [requested, ciFailed] = await Promise.all([
      cached?.changesRequested === false
        ? Promise.resolve(false)
        : changesRequested(api, item.pr, { ownerId: this.env.DASHBOARD_OWNER_ID }),
      cached?.sourceCI === false
        ? Promise.resolve(false)
        : !item.branch
          ? Promise.resolve(true)
          : sourceCI(api, repo, item, item.branch).then(Boolean),
    ]);
    return requested || ciFailed;
  }

  // A rejected source never enters a normal review. A second session requires
  // an explicit correlated refusal and a new, independent repair proposal.
  private async repairPlan(
    repo: Repo,
    item: Item,
    base: string,
    isolatedFrom?: string,
    cached?: RepairPlanCache,
  ): Promise<Plan | undefined> {
    if (!item.branch || item.incomplete || item.exampleBlobs || inspectionOnly(item)) return;
    const finding = this.scopeReviews.finding(repo, item, base);
    if (!finding || !this.repairEnabled(repo, item)) return;
    const history = this.listForRepos([repo]);
    const prior = history.find((b) => b.id === isolatedFrom);
    const alternative = !!(
      prior &&
      this.declinedRepair(prior) &&
      prior.items[0].pr === item.pr &&
      prior.items[0].head_sha === item.head_sha &&
      prior.base_sha === base &&
      prior.scopeRepair?.finding.evidence === finding.evidence
    );
    if (
      history.some(
        (b) =>
          b.scopeRepair &&
          !(alternative && b.id === isolatedFrom) &&
          b.items[0]?.pr === item.pr &&
          (b.items[0].head_sha === item.head_sha || b.scopeRepair.publishing === item.head_sha),
      )
    )
      return;
    const reserved = reservations(history, repo).get(item.pr);
    if (reserved?.id !== isolatedFrom) return;
    try {
      this.reviews.session(repo);
    } catch {
      return;
    }
    const api = this.client(repo);
    const p = cached?.pull ?? (await api("pulls/" + item.pr));
    if (
      !scopeRepairPullEligible(p, repo, item) ||
      cached?.changesRequested === true ||
      cached?.sourceCI === true
    )
      return;
    const [blocked, workflow, reviewSource] = await Promise.all([
      this.scopeRepairReviewOrCIBlocked(api, repo, item, cached),
      singlePRWorkflow(api, repo, base),
      item.conflict ? fromGitHub(api, repo, base, item) : Promise.resolve(undefined),
    ]);
    if (blocked || workflow !== "direct") return;
    if (reviewSource) {
      // A dirty flag alone says nothing about which files conflicted. Only
      // propose resolutions for overlapping edits in the pinned evidence.
      if (
        !reviewSource.concurrent.length ||
        reviewSource.concurrent.some((f) => f.status !== "modified") ||
        prepareReview(reviewSource).sha256 !== finding.evidence
      )
        return;
    }
    const plan: Plan = {
      repo,
      items: [item],
      base_sha: base,
      isolatedFrom,
      scopeRepair: { finding, alternative },
    };
    this.verifiedScopeRepairs.set(plan, {
      repo,
      base_sha: base,
      isolatedFrom,
      pr: item.pr,
      head_sha: item.head_sha,
      item: { ...item },
      finding: { ...finding },
      alternative,
      reviewSource,
    });
    return plan;
  }

  private consumeVerifiedScopeRepair(plan: Plan): VerifiedScopeRepair | undefined {
    const verified = this.verifiedScopeRepairs.get(plan);
    if (!verified) return undefined;
    this.verifiedScopeRepairs.delete(plan);
    const requested = plan.items.length === 1 ? plan.items[0] : undefined;
    if (
      !requested ||
      verified.repo !== plan.repo ||
      verified.base_sha !== plan.base_sha ||
      verified.isolatedFrom !== plan.isolatedFrom ||
      verified.pr !== requested.pr ||
      verified.head_sha !== requested.head_sha ||
      verified.finding.head !== plan.scopeRepair?.finding.head ||
      verified.finding.evidence !== plan.scopeRepair?.finding.evidence ||
      verified.finding.reason !== plan.scopeRepair?.finding.reason ||
      verified.alternative !== plan.scopeRepair?.alternative
    )
      return undefined;
    return verified;
  }

  private async launchScopeRepair(plan: Plan, verified?: VerifiedScopeRepair) {
    const { repo, base_sha, isolatedFrom } = plan;
    const api = this.client(repo);
    let state = verified;
    if (!state) {
      const source = await inspectSource(api, repo, plan.items[0].pr, plan.items[0].head_sha);
      if (!source.item) return;
      const fresh = await this.repairPlan(repo, source.item, base_sha, isolatedFrom);
      const freshState = fresh ? this.consumeVerifiedScopeRepair(fresh) : undefined;
      if (!fresh?.scopeRepair || !freshState) return;
      state = freshState;
    }
    const { item, finding, alternative, reviewSource } = state;
    if (!item.branch || this.scope(api, repo, item, base_sha) !== "manual") return;
    const prior = alternative && isolatedFrom ? this.findById(isolatedFrom) : undefined;
    if (alternative && (!prior || !this.declinedRepair(prior))) return;
    const refusalCheck =
      alternative && prior
        ? (async (): Promise<string | undefined> => {
            const refs = await api("git/matching-refs/heads/" + branch(prior));
            const head = refs.find((x: any) => x.ref === "refs/heads/" + branch(prior))?.object
              ?.sha;
            if (!oid.test(head)) return;
            const c = await api("commits/" + head);
            if (c.sha !== head || resultCheck(prior, c)?.reason.code !== "review_blocked") return;
            const text = c.commit.message
              .split("\n")
              .slice(1)
              .filter(keepCommitLine)
              .join("\n")
              .trim();
            if (!text || text.length > 5000 || sensitivePatch(text)) return;
            return text;
          })()
        : Promise.resolve(undefined);
    const [refusal, resolvedSource, freshPull, blocked] = await Promise.all([
      refusalCheck,
      reviewSource ? Promise.resolve(reviewSource) : fromGitHub(api, repo, base_sha, item),
      verified ? api("pulls/" + item.pr) : Promise.resolve(undefined),
      verified ? this.scopeRepairReviewOrCIBlocked(api, repo, item) : Promise.resolve(false),
    ]);
    if (verified && (!scopeRepairPullEligible(freshPull, repo, item) || blocked)) return;
    if (alternative && !refusal) return;
    const prepared = prepareReview(resolvedSource);
    if (
      prepared.sha256 !== finding.evidence ||
      (await api("branches/develop")).commit.sha !== base_sha ||
      !this.repairEnabled(repo, item)
    )
      return;
    if (this.draining()) return;
    const repairSession = this.reviews.session(repo);
    if (this.routineCoolingDown(repo, repairSession.id)) return;
    const b: Batch = {
      repo,
      items: [item],
      base_sha,
      isolatedFrom,
      scopeRepair: { finding, alternative },
      id: randomBytes(16).toString("hex"),
      attempt: 1,
      started: Date.now(),
      state: "awaiting",
    };
    b.review = this.reviews.repairPlan(b);
    this.q.db
      .transaction(() => {
        if (
          !this.hasSlot(repo) ||
          this.listForRepos([repo]).some(
            (old) =>
              old.scopeRepair &&
              old.id !== prior?.id &&
              old.items[0]?.pr === item.pr &&
              old.items[0].head_sha === item.head_sha,
          )
        )
          throw Error("Repair already claimed");
        this.checkRetrySources(b);
        if (prior)
          this.recordRecovery(prior, [
            {
              pr: item.pr,
              sha: item.head_sha,
              status: "sent",
              next: b.id,
              reason: "Se consulta una alternativa independiente.",
            },
          ]);
        else this.claimSource(b, item);
        this.save(
          b,
          "awaiting",
          prior ? reviewMessages.alternateRepair : reviewMessages.preparingRepair,
        );
      })
      .immediate();
    let proposal: Awaited<ReturnType<ScopeReviews["alternative"]>> | undefined;
    if (refusal) {
      try {
        proposal = await this.scopeReviews.alternative(
          repo,
          item,
          prepared.evidence,
          finding,
          refusal,
        );
        if (!proposal.path) return this.stopRepair(b, "Sin alternativa segura. " + proposal.reason);
        const inputs = await this.inputs(b, api);
        if (
          typeof inputs === "string" ||
          inputs.failures.length ||
          !this.repairEnabled(repo, item) ||
          JSON.stringify(this.findById(b.id)) !== JSON.stringify(b)
        )
          return this.stopRepair(b, "Cambió el PR o la autorización durante la consulta.");
      } catch {
        return this.stopRepair(b, "No se pudo verificar una alternativa segura.");
      }
    }
    try {
      b.session = await repairSession.send(b, loopBudget(this.q.db), this.request, proposal);
    } catch {
      // A lost reply can still have started a session. Never resend it blindly.
    }
    if (!b.session) return this.stopRepair(b, "No se pudo confirmar la sesión de corrección.");
    this.save(b, "awaiting", reviewMessages.preparingRepair);
  }

  private stopRepair(b: Batch, reason: string) {
    const item = b.items[0];
    b.recovery = [{ pr: item.pr, sha: item.head_sha, status: "waiting", reason }];
    this.save(b, "waiting", reason);
  }

  private async stepScopeRepair(b: Batch, api: API, repair: NonNullable<Batch["scopeRepair"]>) {
    if (b.state !== "awaiting") return;
    const item = b.items[0];
    const stop = (reason: string) => this.stopRepair(b, reason);
    const done = () =>
      this.save(
        b,
        "superseded",
        "Corrección publicada. El nuevo commit requiere revisión y CI desde cero.",
      );
    if (repair.publishing) {
      const p = await api("pulls/" + item.pr);
      if (originalSource(b, p, repair.publishing)) return done();
      if (this.publicationLag(b, p)) return;
      return stop("No se pudo confirmar la publicación de la corrección.");
    }
    if (
      !b.session ||
      b.items.length !== 1 ||
      !item.branch ||
      !this.reviews.isRepair(b) ||
      this.batchElapsed(b) > 3600000
    )
      return stop("Sesión de corrección vencida o sin confirmar.");
    const enabled = () => this.repairEnabled(b.repo, item);
    if (!enabled()) return;
    const refs = await api("git/matching-refs/heads/" + branch(b));
    const head = refs.find((x: any) => x.ref === "refs/heads/" + branch(b))?.object?.sha;
    if (!head) return;
    if (!oid.test(head) || head === item.head_sha || (b.head && b.head !== head))
      return stop("Cambió el candidato de corrección.");
    const c = await api("commits/" + head);
    const invalid = resultCheck(b, c);
    if (invalid || c.sha !== head || inspectionOnly({ ...item, lines: c.stats.total }))
      return stop(invalid?.message ?? "La corrección requiere inspección.");
    if (
      item.conflict &&
      c.files.some(
        (f: Patch) => f.status === "removed" || /^\+(?:<{7}|={7}|>{7}|\|{7})/m.test(f.patch),
      )
    )
      return stop("La corrección eliminó archivos o conserva marcas de conflicto.");
    const current = async () => {
      const inputs = await this.inputs(b, api);
      return typeof inputs !== "string" && !inputs.failures.length && enabled();
    };
    if (!b.head) {
      const diff = await compareEdits(api, b.base_sha, item.head_sha, item.paths, c.files);
      if (diff.unknown.length || !diff.differentLines) return stop(reviewMessages.invalidRepair);
      if (!(await current())) return stop("Cambió el PR, su CI o la base durante la corrección.");
      b.head = head;
      this.save(b, "awaiting", "Verificando la corrección contra el riesgo original.");
    }
    const candidate = correctedSource(b.repo, b.base_sha, item, c).item;
    const result = this.scopeReviews.check(
      api,
      b.repo,
      candidate,
      b.base_sha,
      enabled,
      repair.finding,
    );
    if (result === "manual" || result === "error")
      return stop("No se confirmó una corrección segura. " + repair.finding.reason);
    if (result !== "allow") return;
    if (!(await current())) return stop("Cambió el PR, su CI o la base durante la corrección.");
    // Reuse the direct PR tree and non-force update guards. Never carry this
    // session or an approval forward to the new source commit.
    await this.useOriginal(b, api, c);
  }

  async launch(input: Plan, failed?: number | Batch) {
    const dispatchVerified =
      this.activeDispatchScopeRepair?.plan === input
        ? this.activeDispatchScopeRepair.verified
        : undefined;
    this.activeDispatchScopeRepair = undefined;
    this.verifiedScopeRepairs.delete(input);
    const { [assessmentTarget]: targetId, resumeRepair, automaticReview, expired, ...plan } = input;
    const failedPR = typeof failed === "number" ? failed : failed?.pr;
    if (this.draining() || this.controls.stopped(plan.repo)) return;
    if (!completeSelection(this.q.db, plan.repo, plan.items)) return;
    if (
      !plan.manual &&
      plan.items.some(
        (i) => this.loopAdmission?.(plan.repo, i.pr, i.head_sha, plan.base_sha) === false,
      )
    )
      return;
    if (plan.scopeRepair) {
      if (targetId !== undefined || failedPR || resumeRepair || plan.items.length !== 1) return;
      return this.launchScopeRepair(plan, dispatchVerified);
    }
    if (
      !plan.items.every((item) =>
        this.admitted(this.client(plan.repo), plan.repo, item, plan.base_sha),
      )
    )
      return;
    const previous_pr = failedPR ?? resumeRepair;
    const { settings: selector, mode } = this.selectors.read(plan.repo);
    const b: Batch = {
      ...plan,
      selector,
      items: plan.items.map((item) => ({
        ...item,
        classification: classifyPR(item, selector),
      })),
      attempt:
        previous_pr ||
        expired ||
        (plan.recoveredFrom && this.findById(plan.recoveredFrom)?.timeoutRetry)
          ? 2
          : 1,
      previous_pr,
      id: randomBytes(16).toString("hex"),
      started: Date.now(),
      state: "awaiting",
    };
    if (
      this.reviews.queued(b.repo) &&
      targetId === undefined &&
      !b.manual &&
      !b.isolatedFrom &&
      !previous_pr &&
      !b.items.some((i) => i.queuedReview?.manual) &&
      !this.selectors.assessmentUnavailable(b.repo) &&
      this.assessmentCapacity(b.repo)
    ) {
      const linked = this.loopTargets?.(b.repo);
      if (
        linked &&
        b.items.every((i) => linked.some((r) => r.num === i.pr && r.sha === i.head_sha))
      )
        applyLoopHistory(this.listForRepos([b.repo]), selector);
    }
    const selected = b.items.filter((i) =>
      this.loopSelected?.(b.repo, i.pr, i.head_sha, b.base_sha),
    );
    if (
      selected.length &&
      !b.manual &&
      !previous_pr &&
      !b.recoveredFrom &&
      !b.isolatedFrom &&
      targetId === undefined
    ) {
      if (
        selected.length !== b.items.length ||
        b.sourceFailures?.length ||
        selected.some((i) => i.queuedReview)
      )
        return;
      b.selected = true;
      b.publication = "preparing";
      b.selectionReviewer = selectionReviewer(this.q.db, b.repo, b.base_sha, b.items);
      this.q.db
        .transaction(() => {
          if (!this.hasSlot(b.repo)) throw Error("Review already claimed");
          this.checkRetrySources(b);
          this.save(b, "awaiting");
        })
        .immediate();
      return this.publishSelected(b);
    }
    b.review = this.reviews.classify(b, selector);
    const fix = b.sourceFailures?.length || previous_pr;
    // A CI reconstruction reuses the original claims. Only a new review
    // consumes pending requests and advances its source batches.
    const claims =
      failedPR || b.recoveredFrom
        ? []
        : b.items
            .filter(
              (item) => item.queuedReview || b.isolatedFrom || (b.manual && b.items.length === 1),
            )
            .map((item) => ({
              item,
              request:
                (item.queuedReview?.manual ?? b.manual)
                  ? {
                      repo: b.repo,
                      num: item.pr,
                      sha: item.head_sha,
                      [assessmentTarget]: targetId,
                    }
                  : undefined,
            }));
    if (targetId !== undefined) {
      const request = claims[0]?.request;
      if (!request || (b.isolatedFrom ?? "") !== targetId || b.items.length !== 1)
        throw Error("Invalid reassessment request");
      const target = reviewTarget(this.listForRepos([b.repo]), request);
      if (!target) throw Error("Review target changed");
      if (
        automaticReview &&
        (target.reassess !== "manual" ||
          b.items[0].conflict ||
          inspectionOnly(b.items[0]) ||
          b.sourceFailures?.length ||
          !this.reviews.isRepair(b))
      )
        return;
      if (
        inspectionOnly(b.items[0]) !== (target.reassess === "inspection") ||
        !this.reviews.isRepair(b) ||
        (target.reassess && b.items[0].conflict)
      )
        return this.rejectRequest(
          request,
          "Cambió el alcance del PR o tiene conflictos con develop.",
        );
      if (automaticReview) {
        if (
          !this.loopTargets?.(b.repo).some(
            (r) =>
              r.num === request.num && r.sha === request.sha && r[assessmentTarget] === targetId,
          )
        )
          return;
        b.manual = false;
      }
      b[assessmentField] = { reassess: target.reassess };
      b.selector = this.reviews.reassess(selector, mode, target.reassess);
      const unavailable = this.selectors.assessmentUnavailable(b.repo);
      if (unavailable) {
        if (!automaticReview) this.rejectRequest(request, unavailable);
        return;
      }
    }
    try {
      const { id } = this.reviews.session(b.repo, b.review);
      if (this.routineCoolingDown(b.repo, id)) return;
    } catch (error) {
      for (const item of b.items)
        this.note(
          b.repo,
          {
            status: "blocked",
            reason: reviewMessages.routineSetup,
          },
          { num: item.pr, sha: item.head_sha },
        );
      for (const { request } of claims)
        if (request && !automaticReview) this.rejectRequest(request, reviewMessages.routineSetup);
      throw error;
    }
    this.reviews.start(b, mode, !!fix);
    console.log(
      b.primaryReviews ? mode + " review · integration routine" : "Review",
      b.repo,
      b.id,
      b.review.model,
      b.review.lines,
      b.review.files,
      b.review.reasons.join(",") || "standard",
      b.items.map((i) => "#" + i.pr + "@" + i.head_sha.slice(0, 7)).join(","),
    );
    this.q.db
      .transaction(() => {
        // All launch paths reserve the slot before any external call.
        if (!this.hasSlot(b.repo)) throw Error("Review already claimed");
        if (typeof failed === "object") {
          const previous = this.findById(failed.id);
          if (
            previous?.state !== "retryQueued" ||
            previous.repo !== b.repo ||
            previous.pr !== failedPR ||
            previous.head !== failed.head ||
            previous.base_sha !== b.base_sha ||
            this.hasNewerBatchForPRs(previous)
          )
            throw Error("CI retry already claimed");
          this.save(previous, "superseded");
        }
        this.checkRetrySources(b);
        for (const { item, request } of claims) this.claimSource(b, item, request, automaticReview);
        if (b.recoveredFrom && !previous_pr) {
          const prior = this.findById(b.recoveredFrom);
          const repair = prior?.state === "retryQueued" && !prior.pr;
          if (
            !prior ||
            (expired
              ? prior.id !== expired.id || !this.canRetryTimeout(expired)
              : !repair && prior.state !== "requeued")
          )
            throw Error("Recovery already claimed");
          if (expired || prior.timeoutRetry) {
            const expected = expired ? this.timeoutItems(prior, b.base_sha) : prior.items;
            if (
              b.attempt !== 2 ||
              prior.repo !== b.repo ||
              prior.attempt !== 1 ||
              this.requests
                .pending(prior.repo)
                .some((r) => prior.items.some((i) => i.pr === r.num)) ||
              this.hasNewerBatchForPRs(prior) ||
              this.controls.stopped(prior.repo) ||
              this.controls.read().paused ||
              !expected.length ||
              expected.length !== b.items.length ||
              expected.some(
                (item, index) =>
                  item.pr !== b.items[index].pr || item.head_sha !== b.items[index].head_sha,
              )
            )
              throw Error("Timed out batch changed");
            if (expected.length < prior.items.length) {
              // Leave the rejected sources on the original reservation. A
              // sent sibling consumes the group's one retry, even on restart.
              this.recordRecovery(
                prior,
                prior.items.map((item) =>
                  expected.includes(item)
                    ? {
                        pr: item.pr,
                        sha: item.head_sha,
                        status: "sent",
                        next: b.id,
                        reason: "Reintento automático en otro lote.",
                      }
                    : {
                        pr: item.pr,
                        sha: item.head_sha,
                        status: "waiting",
                        timeoutRepair: true,
                        reason: "Loop detectó un defecto. Se espera una corrección.",
                      },
                ),
              );
            } else
              this.save(
                prior,
                "superseded",
                (expired ? "Reintento automático" : "Reintento manual") +
                  " en el lote " +
                  b.id.slice(0, 7) +
                  ".",
              );
          } else
            this.save(
              prior,
              "superseded",
              repair
                ? "Falló el CI de origen. Corrección en el lote " + b.id.slice(0, 7) + "."
                : "Test equivalente verificado. Nuevo lote " +
                    b.id.slice(0, 7) +
                    " sobre develop actualizado.",
              repair
                ? undefined
                : {
                    code: "superseded_equivalent_test",
                    params: { next: b.id.slice(0, 7) },
                  },
            );
        }
        this.save(b, "awaiting");
      })
      .immediate();
    if (b[assessmentField] && !(await this.proposeResolution(b))) return;
    await this.continueReview(b);
  }

  private pauseResolution(b: Batch, reason: string) {
    const { pr, head_sha: sha } = b.items[0];
    b[assessmentField] = { reassess: b[assessmentField]?.reassess, interrupted: true };
    b.recovery = [{ pr, sha, status: "observing", reason }];
    this.save(b, "observing", reason);
    return false;
  }

  private async proposeResolution(b: Batch) {
    const api = this.client(b.repo);
    const item = b.items[0];
    const ready = async () => {
      const inputs = await this.inputs(b, api);
      return (
        typeof inputs !== "string" &&
        !this.needsFix(b, inputs.failures) &&
        !this.controls.stopped(b.repo) &&
        !this.controls.read().paused &&
        (b.manual !== false ||
          !b[assessmentField]?.reassess ||
          this.loopTargets?.(b.repo).some((r) => r.num === item.pr && r.sha === item.head_sha))
      );
    };
    try {
      const source = await fromGitHub(api, b.repo, b.base_sha, item);
      const { sha256, evidence } = prepareReview(source, b.attempt, b.selector);
      if (!(await ready())) throw Error("Review interrupted");
      const proposal = await this.reviews.propose(
        b,
        loopBudget(this.q.db),
        this.request,
        evidence,
        b.manual === false && b[assessmentField]?.reassess === "manual",
      );
      b[assessmentField] = { ...b[assessmentField], sha256, proposal };
      if (proposal.verdict === "uncertain")
        return this.pauseResolution(b, reviewMessages.uncertainRepair);
      if (!(await ready())) return this.pauseResolution(b, reviewMessages.changedRepair);
      this.save(b, "awaiting");
      return true;
    } catch {
      return this.pauseResolution(b, reviewMessages.failedRepair);
    }
  }

  private async continueReview(b: Batch) {
    if (!b.reviewFix && b.primaryReviews && !(await this.reviewSources(b))) return;
    const integrationSession = this.reviews.session(b.repo, b.review!);
    let session: string | undefined;
    try {
      session = await integrationSession.send(b, loopBudget(this.q.db), this.request);
    } catch (error) {
      const rejection = classifyRoutineRejection(error, b.dispatchFailures);
      if (rejection) {
        console.warn("Routine dispatch rejected", b.repo, b.id, rejection.detail);
        delete b.localDispatchPending;
        if (rejection.kind === "hold") {
          delete b.dispatchRejected;
          delete b.dispatchRetryAt;
          if (rejection.clearFailures) delete b.dispatchFailures;
          else b.dispatchFailures = rejection.failures;
          if (b.cloud) b.cloud.phase = "review";
          return this.save(b, "hold", rejection.message, rejection.reason);
        }
        b.dispatchFailures = rejection.failures;
        b.dispatchRetryAt = rejection.retryAt;
        // Reviewed batches resume through reviewSources. The others need a marker.
        if (b.primaryReviews && !b.reviewFix) {
          if (b.cloud) b.cloud.phase = "review";
        } else b.dispatchRejected = true;
        this.deferRoutine(b, rejection.retryAt);
        return this.save(
          b,
          "awaiting",
          reviewMessages.exhaustedUntil + new Date(rejection.retryAt).toUTCString() + ".",
        );
      }
      if (!b.localDispatchPending) throw error;
      return this.save(b, "hold", "Envío remoto sin confirmar. Revisar antes de repetir.");
    }
    if (session) {
      delete b.localDispatchPending;
      delete b.dispatchRejected;
      delete b.dispatchRetryAt;
      delete b.dispatchFailures;
      b.session = session;
      if (b.cloud) b.cloud.phase = b.reviewFix ? "review" : "integration";
      this.save(b, "awaiting");
    } else if (b.cloud || b.localDispatchPending) {
      this.save(b, "hold", reviewMessages.noSession);
    }
  }
  private async repairTargetCurrent(b: Batch, api: API) {
    if (!b.previous_pr) return true;
    const prior = this.findByPR(b.repo, b.previous_pr);
    if (!prior?.head || prior.state !== "superseded") return false;
    const p = await api("pulls/" + b.previous_pr);
    return (
      isOpenDevelopPR(p, name(b.repo), b.previous_pr) &&
      p.head.ref === (prior.direct?.branch ?? branch(prior)) &&
      p.head.sha === prior.head &&
      !p.auto_merge &&
      !p.labels?.some(rejectionLabel) &&
      !(await changesRequested(api, b.previous_pr, { ownerId: this.env.DASHBOARD_OWNER_ID }))
    );
  }
  // The routine rejected the previous request, so no session exists. Clear the
  // marker before sending again: a lost response must not be repeated.
  private async retryRejected(b: Batch, api: API) {
    if (Math.max(b.dispatchRetryAt ?? 0, b.routineWait?.until ?? 0) > Date.now()) return;
    const { superseded, checkpoint, stopped, checkDeadline } = this.reviewSession(b);
    try {
      if (stopped()) return;
      checkDeadline();
      const inputs = await this.inputs(b, api, true, stopped);
      if (inputs === "waiting" || stopped()) return;
      if (inputs === "stale" || !(await this.repairTargetCurrent(b, api)))
        return checkpoint("hold", "Inputs changed", { code: "inputs_changed" });
      if (stopped()) return;
      checkDeadline();
      delete b.dispatchRejected;
      if (this.needsFix(b, inputs.failures)) return this.queueSourceFix(b, checkpoint);
      if (inputs.failures.length !== (b.sourceFailures?.length ?? 0))
        return checkpoint(
          "hold",
          "Cambió el CI de origen. Revisar antes de repetir la corrección.",
        );
      checkpoint("awaiting");
    } catch (error) {
      if (error === superseded) return;
      throw error;
    }
    await this.continueReview(b);
  }
  async fresh(b: Batch, api: API) {
    return (await this.inputs(b, api, false)) !== "stale";
  }
  private async inputs(
    b: Batch,
    api: API,
    checkCI = true,
    stopped: () => boolean = () => this.controls.stopped(b.repo),
    knownPR?: { number: number },
  ): Promise<
    | "stale"
    | "waiting"
    | {
        failures: SourceFailure[];
        sources: Map<number, Proposal>;
      }
  > {
    const limit = createLimiter(inspectConcurrency);
    const limitedApi: API = (path, method, data) => limit(() => api(path, method, data));
    if ((await limitedApi("branches/develop")).commit.sha !== b.base_sha) return "stale";
    const parentIds = new Set<string>();
    for (const i of b.items) {
      const parentId = i.queuedReview?.parent ?? b.isolatedFrom;
      if (parentId) parentIds.add(parentId);
    }
    if (parentIds.size) {
      const parents: Batch[] = [];
      for (const parentId of parentIds) {
        const parent = this.findById(parentId);
        if (!parent || parent.repo !== b.repo) return "stale";
        parents.push(parent);
      }
      let parentStale = false;
      await mapWithConcurrency(parents, inspectConcurrency, async (parent) => {
        if (parentStale) return;
        if (stopped()) throw Error("Orquestador en pausa");
        if (!(await this.priorReady(limitedApi, parent))) parentStale = true;
      });
      if (parentStale) return "stale";
    }
    const queued =
      b.selected ||
      b.timeoutRetry ||
      b.manual ||
      b.scopeRepair ||
      b.isolatedFrom ||
      b.items.some((i) => i.queuedReview);
    const itemResults = new Array<
      | {
          pr: number;
          proposal?: Proposal;
          failure?: SourceFailure;
        }
      | undefined
    >(b.items.length);
    let stale = false;
    let waiting = false;
    await mapWithConcurrency(b.items, inspectConcurrency, async (i, index) => {
      if (stale || waiting) return;
      if (stopped()) throw Error("Orquestador en pausa");
      const source =
        b.direct && knownPR?.number === i.pr ? knownPR : await limitedApi("pulls/" + i.pr);
      if (b.direct) {
        // The reviewed input stays immutable even if we put the validated
        // correction on its branch. That new head has its own CI gate.
        if (!originalOpen(b, source, b.head!)) {
          stale = true;
          return;
        }
        return;
      }
      if (!eligible(source, b.repo, i.head_sha) || (b.scopeRepair && !repairSnapshot(i, source))) {
        stale = true;
        return;
      }
      if (
        b[assessmentField]?.reassess &&
        (source.mergeable === false || source.mergeable_state === "dirty")
      ) {
        stale = true;
        return;
      }
      if (
        b.selectionRecheck &&
        (source.number !== i.pr ||
          source.merged !== false ||
          source.head.ref !== i.branch ||
          source.base.sha !== b.base_sha ||
          source.base.repo?.full_name !== name(b.repo) ||
          source.mergeable !== true ||
          !unopposedSelectionPull(source))
      ) {
        waiting = true;
        return;
      }
      if ((b.cloud || queued) && source.labels?.some(rejectionLabel)) {
        stale = true;
        return;
      }
      if (queued) {
        if (source.auto_merge) {
          stale = true;
          return;
        }
        if (stale) return;
        if (stopped()) throw Error("Orquestador en pausa");
        if (
          await changesRequested(limitedApi, i.pr, {
            ownerId: this.env.DASHBOARD_OWNER_ID,
            blockPending: b.selectionRecheck,
          })
        ) {
          if (b.selectionRecheck) waiting = true;
          else stale = true;
          return;
        }
      }
      let failure: SourceFailure | undefined;
      if (checkCI) {
        if (stale || waiting) return;
        if (stopped()) throw Error("Orquestador en pausa");
        const ci = await sourceCI(
          limitedApi,
          b.repo,
          i,
          source.head.ref,
          i.queuedReview?.previousPC ?? b.previousPC,
        );
        if (ci === "waiting") {
          waiting = true;
          return;
        }
        if (ci) failure = ci;
      }
      itemResults[index] = {
        pr: i.pr,
        proposal: { title: source.title, body: source.body },
        failure,
      };
    });
    if (stale) return "stale";
    if (waiting) return "waiting";
    if (
      b.cloud?.phase === "integration" &&
      !(await reviewsUnchanged(b, limitedApi, {
        concurrency: inspectConcurrency,
        stopped,
      }))
    )
      return "stale";
    const failures: SourceFailure[] = [];
    const sources = new Map<number, Proposal>();
    for (const entry of itemResults) {
      if (!entry) continue;
      if (entry.proposal) sources.set(entry.pr, entry.proposal);
      if (entry.failure) failures.push(entry.failure);
    }
    return { failures, sources };
  }
  // A repair is tested on the candidate. The source branch still points to
  // the failing SHA. Only the particular run attempt sent for repair is covered.
  private needsFix(b: Batch, failures: SourceFailure[]) {
    return failures.some(
      (f) =>
        !b.sourceFailures?.some(
          (known) =>
            known.pr === f.pr &&
            known.head_sha === f.head_sha &&
            known.run_id === f.run_id &&
            known.run_attempt === f.run_attempt,
        ),
    );
  }
  private queueSourceFix(
    b: Batch,
    save = (state: string, message: string) => this.save(b, state, message),
  ) {
    if (b.attempt >= 2 || b.sourceFailures?.length) return save("hold", "CI failed twice");
    save("retryQueued", reviewMessages.sourceRepairQueued);
  }
  private async verifyCorrections(b: Batch, api: API, files: Patch[]) {
    const targets: Item[] = [];
    for (const failure of b.sourceFailures ?? []) {
      const item = b.items.find((i) => i.pr === failure.pr && i.head_sha === failure.head_sha);
      if (!item) return;
      targets.push(item);
    }
    const prior = b.previous_pr ? this.findByPR(b.repo, b.previous_pr) : undefined;
    if (b.previous_pr && !prior?.head) return;
    const limit = createLimiter(inspectConcurrency);
    const limitedApi: API = (path, method, data) => limit(() => api(path, method, data));
    const compare = (sha: string, paths: string[]) =>
      compareEdits(limitedApi, b.base_sha, sha, paths, files);
    const diffs = new Array<Awaited<ReturnType<typeof compareEdits>> | undefined>(targets.length);
    let invalid = false;
    await mapWithConcurrency(targets, inspectConcurrency, async (item, index) => {
      if (invalid) return;
      if (this.controls.stopped(b.repo)) throw Error("Orquestador en pausa");
      const diff = await compare(item.head_sha, item.paths);
      if (!diff.differentLines) {
        invalid = true;
        return;
      }
      diffs[index] = diff;
    });
    if (invalid) return;
    const corrections: Corrections = { sources: new Map() };
    for (let index = 0; index < targets.length; index++) {
      const diff = diffs[index];
      if (diff) corrections.sources.set(targets[index].pr, diff);
    }
    if (!prior?.head) return corrections;
    const previous = await compare(
      prior.head,
      b.items.flatMap((i) => i.paths),
    );
    if (previous.differentLines) return { ...corrections, previous };
  }
  private async useOriginal(b: Batch, api: API, result: any) {
    const prepared = await prepareOriginal(api, b, result);
    if (prepared === "waiting" || (typeof prepared === "object" && "waitingForBase" in prepared)) {
      if (this.workflowElapsed(b) > 7200000)
        return this.save(b, "hold", "No se pudo verificar el merge de GitHub.");
      if (prepared !== "waiting") b.pendingBase = prepared.waitingForBase;
      this.save(b, "awaiting", "Esperando que GitHub actualice el merge de prueba.");
      return;
    }
    if (typeof prepared === "string") {
      if (b.scopeRepair) return this.stopRepair(b, prepared);
      return this.save(b, "hold", prepared);
    }
    const item = b.items[0];
    const corrected = prepared.head !== item.head_sha;
    if (b.scopeRepair && !corrected)
      return this.stopRepair(b, "La propuesta no modificó el resultado del PR.");
    if (corrected) {
      const latest = await this.inputs(b, api);
      if (latest === "waiting") return this.save(b, "hold", sourceCIWaiting);
      if (latest === "stale")
        return this.save(b, "hold", "Inputs changed", {
          code: "inputs_changed",
        });
      if (this.needsFix(b, latest.failures)) {
        if (b.scopeRepair) return this.stopRepair(b, "Cambió el CI del PR durante la corrección.");
        return this.queueSourceFix(b);
      }
      const p = await api("pulls/" + item.pr);
      if (
        !originalSource(b, p, item.head_sha) ||
        p.head.ref !== prepared.direct.branch ||
        (b.scopeRepair && !repairSnapshot(item, p))
      )
        return this.save(b, "hold", "Inputs changed", {
          code: "inputs_changed",
        });
      if (await this.holdIfChangesRequested(b, api, item.pr)) return;
      if ((await api("branches/develop")).commit.sha !== b.base_sha)
        return this.save(b, "hold", "Inputs changed", {
          code: "inputs_changed",
        });
      // The PR refreshed while the commit was being prepared. Recompute
      // against that snapshot before publishing anything to the branch.
      if (p.base.sha !== prepared.observedBase) return;
    }
    delete b.pendingBase;
    if (corrected) b.publishingSince = Date.now();
    if (b.scopeRepair) {
      if (!this.repairEnabled(b.repo, item)) return;
      b.scopeRepair.publishing = prepared.head;
      this.save(b, "awaiting", "Confirmando la publicación de la corrección.");
      await publishCorrection(api, prepared.direct.branch, prepared.head);
      return;
    }
    b.pr = item.pr;
    b.head = prepared.head;
    b.direct = prepared.direct;
    // Persist the exact expected SHA before the ref update. After a lost
    // response the next tick observes the PR, never creates another commit.
    this.save(b, "checking");
    if (corrected && !(await publishCorrection(api, b.direct.branch, b.head)))
      return this.save(b, "hold", "No se pudo confirmar el cambio de rama.");
  }

  // The ref update and GitHub's pull request projection are asynchronous.
  // Wait only for the exact previous source. Never replay the write.
  private publicationLag(b: Batch, p: unknown) {
    return (
      b.publishingSince !== undefined &&
      this.controls.elapsed(b.repo, b.publishingSince) < 120000 &&
      originalSource(b, p, b.items[0].head_sha)
    );
  }

  private async holdIfChangesRequested(b: Batch, api: API, pr: number) {
    if (!(await changesRequested(api, pr, { ownerId: this.env.DASHBOARD_OWNER_ID }))) return false;
    this.save(b, "hold", "Review required", { code: "review_required" });
    return true;
  }

  private holdUnknownVerdict(b: Batch, head: string, msg: string, reason?: BatchReason) {
    b.head = head;
    b.reviewVerdict = "unknown";
    return this.save(b, "hold", msg, reason);
  }

  private async staleCandidate(b: Batch, api: API, p: any, message: string, reason?: BatchReason) {
    const moved =
      approvedOriginalCI(b, p.head.sha) &&
      originalSource(b, p, p.head.sha) &&
      (await api("branches/develop")).commit.sha !== b.base_sha;
    return this.save(b, "hold", moved ? baseChangedDuringCI : message, moved ? undefined : reason);
  }

  private async publishSelected(b: Batch) {
    let snapshot = this.store.snapshot(b.id);
    const current = () =>
      this.store.snapshot(b.id) === snapshot &&
      !this.controls.stopped(b.repo) &&
      !this.controls.read().paused &&
      completeSelection(this.q.db, b.repo, b.items) &&
      b.items.every((i) => this.loopSelected?.(b.repo, i.pr, i.head_sha, b.base_sha));
    const defer = (reason: string) => {
      if (this.replanSelection(b, reason)) {
        this.note(b.repo, { status: "eligible", reason });
      }
    };
    if (!current()) return defer("Revalidar la selección del proyecto.");
    if (b.items.some(inspectionOnly))
      return this.save(b, "hold", "Se requiere inspección del backend.", {
        code: "backend_inspection_required",
      });
    const api = this.client(b.repo);
    const inputs = await this.inputs(b, api);
    if (inputs === "stale" || inputs === "waiting" || inputs.failures.length)
      return defer("Falta verificar los PRs del lote.");
    const refresh = await refreshSelection(this.q.db, api, b, current);
    if (refresh) return defer(refresh);
    const published = await publishSelection(api, b, branch(b), current, () => {
      if (!current()) throw Error("Cambió la selección antes de publicar.");
      // Persist the fence before creating a branch. A restart or a lost
      // reply past this point must never replay a write.
      b.publication = "sending";
      this.save(b, "awaiting");
      snapshot = this.store.snapshot(b.id);
    });
    if (this.store.snapshot(b.id) !== snapshot) return;
    if (!published || !current()) {
      if (b.publication === "preparing")
        return defer("Se volverán a validar las fuentes antes de publicar el lote.");
      return this.save(b, "hold", unconfirmedSelection);
    }
    delete b.publication;
    Object.assign(b, published);
    b.selectionProof = selectionProof(b);
    b.reviewVerdict = "ok";
    this.save(b, "checking");
  }

  async step(b: Batch, allowRetry = true, participants = [b.repo]) {
    if (this.controls.stopped(b.repo)) return;
    const api = this.client(b.repo);
    if (
      b.selected &&
      b.state !== "awaiting" &&
      (!b.selectionProof || selectionProof(b) !== b.selectionProof)
    )
      return this.save(b, "hold", "Cambió la selección aprobada.");
    // A repair session has no path to integration, CI dispatch, or merge.
    if (b.scopeRepair) return this.stepScopeRepair(b, api, b.scopeRepair);
    if (b.state === "awaiting") {
      if (b.selected && b.publication === "preparing") {
        this.replanSelection(b, "Preparación interrumpida. Se verificará la selección de nuevo.");
        return;
      }
      if (b.selected)
        return this.save(
          b,
          "hold",
          "Publicación interrumpida. Verificá el lote antes de reintentar.",
        );
      if (this.deferredDispatch(b) !== undefined) return;
      if (b.dispatchRejected) return this.retryRejected(b, api);
      if (b[assessmentField] && !b[assessmentField].proposal)
        return this.pauseResolution(b, reviewMessages.unconfirmedAssessment);
      if (b.cloud && b.cloud.phase !== "integration") {
        if (b.cloud.phase === "sending")
          return this.save(b, "hold", "Envío remoto sin confirmar. Revisar antes de repetir.");
        // A repair already has a repair session. Confirm the corrected commit
        // before resuming the mandatory GitHub reviews on the pinned PRs.
        if (!b.reviewFix) return this.continueReview(b);
      }
      if (b.localDispatchPending)
        return this.save(b, "hold", "Envío remoto sin confirmar. Revisar antes de repetir.");
      if (!b.cloud && b.primaryReviews && !b.reviewFix && !b.session) {
        return this.continueReview(b);
      }
      const refs = await api("git/matching-refs/heads/" + branch(b));
      const ref = refs.find((x: any) => x.ref === "refs/heads/" + branch(b));
      if (b.head && b.head !== ref?.object.sha)
        return this.save(b, "hold", "Candidate changed", {
          code: "candidate_changed",
        });
      if (!ref) {
        if (this.batchElapsed(b) > 3600000)
          this.save(b, "hold", "No result after 1h", {
            code: "result_timeout",
          });
        return;
      }
      const c = await api("commits/" + ref.object.sha);
      const head = c.sha || ref.object.sha;
      if (!b.session)
        return this.holdUnknownVerdict(b, head, reviewMessages.noSession, {
          code: "missing_session_id",
        });
      const check = resultCheck(b, c, b.proof?.path);
      if (
        check?.reason.code === "session_mismatch" &&
        (b.reason?.code === "result_timeout" || (!b.reason && b.message === "No result after 1h"))
      ) {
        // An unrelated late result cannot establish the reviewed head or verdict.
        return this.save(
          b,
          "hold",
          "La sesión del resultado tardío no coincide. Revisar manualmente.",
        );
      }
      if (check?.reason.code === "session_mismatch")
        return this.save(b, "hold", check.message, check.reason);
      if (check?.reason.code === "review_blocked") {
        b.head = head;
        b.reviewVerdict = "blocked";
        return this.save(b, "hold", check.message, check.reason);
      }
      if (check) {
        const returned = new Set(c.files?.map((f: any) => f.filename));
        const missing = b.items.flatMap((i) => i.paths).filter((path) => !returned.has(path));
        if (
          b.proof ||
          missing.length !== 1 ||
          !reviewable(missing[0]) ||
          resultError(b, c, missing[0])
        )
          return this.holdUnknownVerdict(b, head, check.message, check.reason);
        const proof = await proveTest(b, missing[0], api);
        if (!proof)
          return this.holdUnknownVerdict(
            b,
            head,
            check.message + " · No se pudo demostrar equivalencia con develop.",
            { code: "missing_files_unverified", params: { paths: missing } },
          );
        b.proof = proof;
        console.log("Verified equivalent test", b.id, proof.kind, proof.path);
      }
      if (b.proof && !(await verifyTest(b, b.proof, api)))
        return this.holdUnknownVerdict(
          b,
          head,
          "Cambió el test cuya equivalencia se había verificado.",
          { code: "verified_test_changed" },
        );
      const inputs = await this.inputs(b, api);
      if (inputs === "waiting") return this.holdUnknownVerdict(b, head, sourceCIWaiting);
      if (inputs !== "stale" && this.needsFix(b, inputs.failures)) return this.queueSourceFix(b);
      const corrections = await this.verifyCorrections(b, api, c.files);
      if (!corrections)
        return this.holdUnknownVerdict(
          b,
          head,
          "No se pudo verificar un cambio en el parche tras el fallo de CI.",
        );
      if (b.reviewFix && b.cloud?.phase !== "integration") {
        if (inputs === "stale")
          return this.holdUnknownVerdict(b, head, "Inputs changed", {
            code: "inputs_changed",
          });
        if (!b.primaryReviews) {
          b.primaryReviews = [];
          if (!b.cloud) this.save(b, "awaiting");
        }
        if (!(await this.reviewSources(b, c))) return;
      }
      // Keep the validated verdict even if the inputs or CI later change.
      b.head = head;
      b.reviewVerdict = "ok";
      if (inputs === "stale") {
        if (b.proof?.kind && !b.recoveredFrom && b.attempt === 1) {
          const base_sha = (await api("branches/develop")).commit.sha;
          const updated = { ...b, base_sha };
          if (
            base_sha !== b.base_sha &&
            (await this.fresh(updated, api)) &&
            (await verifyTest(updated, b.proof, api))
          )
            return this.save(
              b,
              "requeued",
              "Test equivalente verificado. Develop avanzó durante la revisión y el lote volverá a revisarse una vez.",
              { code: "requeued_develop_advanced" },
            );
        }
        return this.save(b, "hold", "Inputs changed", {
          code: "inputs_changed",
        });
      }
      if (
        b.items.some(inspectionOnly) ||
        (b.items.length === 1 && inspectionOnly({ ...b.items[0], lines: c.stats.total }))
      )
        return this.save(b, "hold", reviewMessages.inspectionRequired, {
          code: "inspection_required",
        });
      const existing = await api(`pulls?state=all&head=${GITHUB_OWNER}:` + branch(b));
      if (!existing.length && b.items.length === 1) {
        if (c.sha !== ref.object.sha)
          return this.save(b, "hold", "Candidate changed", {
            code: "candidate_changed",
          });
        const workflow = await singlePRWorkflow(api, b.repo, b.base_sha);
        if (workflow === "invalid") return this.save(b, "hold", workflowHold);
        if (workflow === "direct") return this.useOriginal(b, api, c);
      }
      const pr =
        existing[0] ||
        (await api("pulls", "POST", {
          head: branch(b),
          base: "develop",
          title: "feat: integrate Stitch " + b.items.map((i) => "#" + i.pr).join(", "),
          body: await integrationBody(b, c, inputs.sources, corrections, api),
        }));
      b.pr = pr.number;
      return this.save(b, "checking");
    }
    if (
      b.items.some(inspectionOnly) ||
      (!b.selected && b.items.some((i) => i.paths.some(backendPath)) && !this.reviews.isRepair(b))
    )
      return this.save(b, "hold", "Se requiere inspección del backend.", {
        code: "backend_inspection_required",
      });
    if (!b.pr)
      return this.save(b, "hold", "Required CI unavailable", {
        code: "required_ci_unavailable",
      });
    const p = await api("pulls/" + b.pr);
    if (b.direct && !b.direct.ci && p.head.sha !== b.head && this.publicationLag(b, p)) return;
    if (
      p.base.ref !== "develop" ||
      p.head.sha !== b.head ||
      p.head.ref !== (b.direct?.branch ?? branch(b)) ||
      (b.direct && (b.items.length !== 1 || p.number !== b.pr || b.pr !== b.items[0].pr)) ||
      p.head.repo?.full_name !== name(b.repo)
    )
      return this.save(b, "hold", b.direct ? "Inputs changed" : "Candidate changed", {
        code: b.direct ? "inputs_changed" : "candidate_changed",
      });
    if (p.merged) {
      if (!["closing", "merging"].includes(b.state))
        return this.save(b, "hold", "Externally merged", {
          code: "externally_merged",
        });
      if (b.direct) return this.save(b, "done");
      this.save(b, "closing");
      const limit = createLimiter(inspectConcurrency);
      const limitedApi: API = (path, method, data) => limit(() => api(path, method, data));
      await mapWithConcurrency(b.items, inspectConcurrency, async (i) => {
        if (this.controls.stopped(b.repo)) throw Error("Orquestador en pausa");
        if (eligible(await limitedApi("pulls/" + i.pr), b.repo, i.head_sha)) {
          if (this.controls.stopped(b.repo)) throw Error("Orquestador en pausa");
          await limitedApi("pulls/" + i.pr, "PATCH", { state: "closed" });
        }
      });
      return this.save(b, "done");
    }
    // A stale open snapshot cannot undo an acknowledged or uncertain merge.
    if (b.selected && b.items.length > 1 && (b.state === "merging" || b.state === "closing"))
      return;
    if (b.direct && b.state === "closing") return;
    if (p.state !== "open" || p.draft)
      return this.save(b, "hold", "Candidate or inputs stale", {
        code: "candidate_or_inputs_stale",
      });
    if (
      b.direct &&
      p.base.sha !== b.base_sha &&
      originalSource(b, p, b.head!) &&
      (await api("branches/develop")).commit.sha === b.base_sha &&
      this.workflowElapsed(b) <= 7200000
    )
      return;
    const inputs = await this.inputs(b, api, true, undefined, b.direct ? p : undefined);
    if (inputs === "stale")
      return this.staleCandidate(b, api, p, "Candidate or inputs stale", {
        code: "candidate_or_inputs_stale",
      });
    const waitingReason = b.selectionRecheck ? selectionRecheckWaiting : sourceCIWaiting;
    if (inputs === "waiting") return this.save(b, "hold", waitingReason);
    if (b.state !== "retryQueued" && b.state !== "waiting" && this.workflowElapsed(b) > 7200000)
      return this.save(b, "hold", "CI timeout", { code: "ci_timeout" });
    const gate = await this.verifyCI({
      batch: b,
      pull: p,
      api,
      needsFix: this.needsFix(b, inputs.failures),
      ownerId: this.env.DASHBOARD_OWNER_ID,
      checkpoint: () => this.save(b, "checking"),
    });
    if (gate.state === "pause") return;
    if (gate.state === "pc") {
      if (await this.holdIfChangesRequested(b, api, b.pr!)) return;
      if (gate.request) b.pc = gate.request;
      return this.save(b, "hold", pcWait);
    }
    if (gate.state === "blocked") {
      this.save(b, "hold", gate.message, gate.reason);
      if (gate.interrupted) await this.retryInterrupted(b, api);
      return;
    }
    const { state: verdict, detail: ciDetail } = gate;
    if (verdict === "failed") {
      if (b.selected) return this.save(b, "hold", selectedCIFailure);
      if (b.attempt >= 2)
        return this.save(
          b,
          "hold",
          ciDetail ? "CI failed twice · " + ciDetail : "CI failed twice",
          {
            code: "ci_failed_twice",
            ...(ciDetail ? { params: { detail: ciDetail } } : {}),
          },
        );
      if (await this.holdIfChangesRequested(b, api, b.pr!)) return;
      try {
        this.reviews.session(b.repo);
      } catch {
        return this.save(b, "hold", reviewMessages.missingRepair, {
          code: missingRepairCode,
        });
      }
      // Admission and scope can expire while waiting for CI. Leave the
      // original retryable until launch reserves its replacement atomically.
      // The gate already returns pause/pc for a live or unconfirmed
      // fallback. A confirmed failure supersedes the old refusal receipt.
      const staleReceipt = b.direct && b.pc;
      if (staleReceipt) delete b.pc;
      if (b.state !== "retryQueued" || staleReceipt)
        this.save(b, "retryQueued", reviewMessages.waitingForRepair, {
          code: "ci_retry_queued",
          ...(ciDetail ? { params: { detail: ciDetail } } : {}),
        });
      if (!allowRetry || !this.budget(participants).order.includes(b.repo) || !this.hasSlot(b.repo))
        return;
      let items = b.items;
      if (b.direct) {
        const source = await inspectSource(api, b.repo, b.pr!, b.head);
        if (
          !source.item ||
          inspectionOnly(source.item) ||
          source.item.paths.some((path) => !b.items[0].paths.includes(path))
        )
          return this.save(b, "hold", "Candidate or inputs stale", {
            code: "candidate_or_inputs_stale",
          });
        if (!this.admitted(api, b.repo, source.item, b.base_sha))
          return "awaitingAdmission" as const;
        items = [source.item];
        const failure = await sourceCI(api, b.repo, source.item, b.direct.branch);
        if (!failure || failure === "waiting") return;
        if (!b.manual && this.loopAdmission?.(b.repo, b.pr!, b.head!, b.base_sha) === false)
          return "awaitingAdmission" as const;
        inputs.failures.push(failure);
      }
      await this.launch(
        {
          repo: b.repo,
          base_sha: b.base_sha,
          items,
          proof: b.direct ? undefined : b.proof,
          recoveredFrom: b.recoveredFrom,
          isolatedFrom: b.isolatedFrom,
          manual: b.manual,
          sourceFailures: inputs.failures.length ? inputs.failures : undefined,
        },
        b,
      );
      return;
    }
    if (verdict !== "green" || p.mergeable !== true || p.mergeable_state !== "clean") {
      if (b.state === "retryQueued")
        this.save(b, "hold", "Cambió el estado del CI durante la espera. Revisar el PR.", {
          code: "ci_state_changed",
        });
      return;
    }
    if (await this.holdIfChangesRequested(b, api, b.pr!)) return;
    const latest = await this.inputs(b, api);
    if (latest === "stale")
      return this.staleCandidate(b, api, p, "Inputs changed", {
        code: "inputs_changed",
      });
    if (latest === "waiting") return this.save(b, "hold", waitingReason);
    if (this.needsFix(b, latest.failures))
      return this.save(b, "retryQueued", "Falló el CI de origen antes del merge.");
    if (b.direct) {
      if (!b.direct.ci || (await originalGate(api, b)).state !== "green") return;
      const current = await api("pulls/" + b.pr);
      if (!originalOpen(b, current, b.head!))
        return this.staleCandidate(b, api, current, "Inputs changed", {
          code: "inputs_changed",
        });
      if (
        current.mergeable !== true ||
        current.mergeable_state !== "clean" ||
        current.merge_commit_sha !== p.merge_commit_sha
      )
        return;
      if (await this.holdIfChangesRequested(b, api, b.pr!)) return;
    }
    if (b.selectionRecheck && !(await recheckSelection(api, b)))
      return this.save(b, "hold", selectionRecheckWaiting);
    this.save(b, "merging");
    const m = await api("pulls/" + b.pr + "/merge", "PUT", {
      sha: b.head,
      merge_method: "squash",
    }).catch((error) => {
      if (b.selected && b.items.length > 1 && isGitHubRefusal(error, [405, 409]))
        return { merged: false };
      throw error;
    });
    if (m.merged) this.save(b, "closing");
    else this.save(b, "hold", "Merge declined", { code: "merge_declined" });
  }
  async recover(b: Batch, proof?: TestProof, authorized = () => true): Promise<RecoverResult> {
    try {
      return await this.recoverVerified(b, proof, authorized);
    } catch (err) {
      // The guarded API stops issuing requests as soon as a pause takes effect.
      if (this.controls.stopped(b.repo))
        return { ok: false, code: "paused", reason: "El proyecto está en pausa." };
      throw err;
    }
  }

  private async hasLateResult(b: Batch, api: API) {
    const refs = await api("git/matching-refs/heads/" + branch(b));
    return refs.some((x: { ref: string }) => x.ref === "refs/heads/" + branch(b));
  }

  private async resumeLateResult(b: Batch, api: API) {
    if (!b.timeoutRetry || !(await this.hasLateResult(b, api))) return false;
    delete b.timeoutRetry;
    this.save({ ...b, recoveryChecked: 0 }, "waiting", "No result after 1h", {
      code: "result_timeout",
    });
    return true;
  }

  // Keep the original session in rotation until its replacement can be
  // claimed. Loop can renew admission without acquiring any write rights.
  canRetryTimeout(b: Batch) {
    return (
      b.state === "waiting" &&
      resultTimedOut(b) &&
      !b.manual &&
      !b.items.some((i) => i.queuedReview?.manual) &&
      this.batchElapsed(b) > 3600000 &&
      b.items.length <= this.controls.read().batchSize &&
      this.store.snapshot(b.id) === JSON.stringify(b) &&
      this.recoveryEligibility(b).eligible
    );
  }

  // Serialize dashboard requests with automatic recovery and late results.
  async retryTimeout(id: string, authorized: () => boolean): Promise<RecoverResult> {
    while (this.running) await this.running.catch(() => {});
    const task = this.queueTimeout(id, authorized);
    const clear = () => {
      this.running = undefined;
    };
    this.running = task.then(clear, clear);
    return task;
  }

  private async queueTimeout(id: string, authorized: () => boolean): Promise<RecoverResult> {
    const b = this.findById(id);
    const stale = {
      ok: false,
      code: "superseded",
      reason: "El lote cambió. Actualizá el panel.",
    } as const;
    if (!b || !authorized() || !resultTimedOut(b)) return stale;
    const eligibility = this.recoveryEligibility(b);
    if (!eligibility.eligible)
      return { ok: false, code: eligibility.code, reason: eligibility.reason };
    const current = () =>
      authorized() &&
      this.store.snapshot(id) === JSON.stringify(b) &&
      this.recoveryEligibility(b).eligible;
    const api = this.client(b.repo);
    const base = (await api("branches/develop")).commit.sha;
    if (!oid.test(base) || !current()) return stale;
    const checked = await this.inputs({ ...b, base_sha: base, timeoutRetry: true }, api, false);
    if (typeof checked === "string")
      return {
        ok: false,
        code: "stale-pr",
        reason: "Cambió un PR de origen o tiene una revisión pendiente. Actualizá el panel.",
      };
    if (!current()) return stale;
    const late = await this.hasLateResult(b, api);
    return this.q.db
      .transaction((): RecoverResult => {
        if (!current()) return stale;
        if (late) {
          this.save({ ...b, recoveryChecked: 0 }, "waiting", b.message, b.reason);
          return { ok: true, code: "late-result" };
        }
        this.save(
          { ...b, timeoutRetry: true },
          "requeued",
          "Reintento solicitado. Se comprobará la sesión original antes de enviar otra revisión.",
        );
        return { ok: true, code: "timeout-queued" };
      })
      .immediate();
  }

  recoveryEligibility(
    b: Batch,
    opts?: { stopped?: boolean; hasNewer?: boolean; paused?: boolean; pending?: boolean },
  ): RecoveryEligibility {
    if (opts?.stopped ?? this.controls.stopped(b.repo))
      return {
        eligible: false,
        code: "paused",
        reason: "El proyecto está en pausa. Reanudalo antes de reintentar.",
      };
    const timeout = resultTimedOut(b);
    if (b.state !== "hold" && !(timeout && b.state === "waiting"))
      return {
        eligible: false,
        code: "not-hold",
        reason: "El lote ya no está en pausa.",
      };
    if (b.pr)
      return {
        eligible: false,
        code: "has-pr",
        reason: "El lote ya tiene un PR de integración abierto.",
      };
    if (!b.session)
      return {
        eligible: false,
        code: "no-session",
        reason: reviewMessages.noConfirmedSession,
      };
    if (b.attempt !== 1)
      return {
        eligible: false,
        code: "attempt-limit",
        reason: "El lote ya agotó el máximo de intentos.",
      };
    if (timeout) {
      if (opts?.paused ?? this.controls.read().paused)
        return { eligible: false, code: "paused", reason: "Las revisiones están en pausa." };
      if (
        !b.items.length ||
        b.head ||
        b.reviewVerdict ||
        b[assessmentField] ||
        b.proof ||
        b.direct ||
        b.scopeRepair ||
        b.previous_pr ||
        b.dispatchRejected ||
        b.localDispatchPending ||
        (b.cloud && b.cloud.phase !== "integration") ||
        b.recovery?.some((r) => r.status !== "waiting" || r.next)
      )
        return {
          eligible: false,
          code: "ineligible-reason",
          reason: "El lote no admite otra sesión automática.",
        };
      if (
        (opts?.hasNewer ?? this.hasNewerBatchForPRs(b)) ||
        (opts?.pending ??
          this.requests.pending(b.repo).some((r) => b.items.some((i) => i.pr === r.num)))
      )
        return {
          eligible: false,
          code: "superseded",
          reason: "Ya existe otra revisión para alguno de los PRs.",
        };
      return { eligible: true, timeout: true };
    }
    const recoverableReason =
      b.reason?.code === "missing_files" || b.reason?.code === "missing_files_unverified";
    const legacyRecoverable =
      !b.reason &&
      (b.message === "Blocked or unexpected result" ||
        !!b.message?.startsWith("Faltan archivos del lote"));
    if (!recoverableReason && !legacyRecoverable)
      return {
        eligible: false,
        code: "ineligible-reason",
        reason:
          "Este motivo de pausa no admite recuperación automática; inspeccioná el lote en GitHub.",
      };
    if (opts?.hasNewer ?? this.hasNewerBatchForPRs(b))
      return {
        eligible: false,
        code: "superseded",
        reason: "Ya existe un intento posterior para alguno de los PRs del lote.",
      };
    return { eligible: true };
  }

  private async recoverVerified(
    b: Batch,
    proof: TestProof | undefined,
    authorized: () => boolean,
  ): Promise<RecoverResult> {
    const eligibility = this.recoveryEligibility(b);
    if (!eligibility.eligible)
      return {
        ok: false,
        code: eligibility.code,
        reason: eligibility.reason,
      };
    if (eligibility.timeout)
      return {
        ok: false,
        code: "ineligible-reason",
        reason: "Confirmá el reintento de la sesión vencida.",
      };
    const before = JSON.stringify(b);
    if (!authorized() || JSON.stringify(this.findById(b.id)) !== before)
      return {
        ok: false,
        code: "superseded",
        reason: "Ya existe un intento posterior para alguno de los PRs del lote.",
      };
    const api = this.client(b.repo);
    const original = await api("commits/" + branch(b));
    let resolved = proof;
    if (resolved) {
      if (!reviewable(resolved.path))
        return {
          ok: false,
          code: "invalid-path",
          reason: "El archivo de test indicado no está permitido para recuperación.",
        };
      if (original.files?.some((f: any) => f.filename === resolved!.path))
        return {
          ok: false,
          code: "file-present",
          reason: "El archivo de test ya figura en el commit original.",
        };
      const err = resultError(b, original, resolved.path);
      if (err) return { ok: false, code: "invalid-result", reason: err };
      if (!(await verifyTest(b, resolved, api)))
        return {
          ok: false,
          code: "proof-mismatch",
          reason: "No se pudo verificar la equivalencia del test indicado.",
        };
    } else {
      const returned = new Set(original.files?.map((f: any) => f.filename));
      const missing = b.items.flatMap((i) => i.paths).filter((path) => !returned.has(path));
      if (missing.length !== 1 || !reviewable(missing[0]))
        return {
          ok: false,
          code: "missing-proof",
          reason: "Se requiere un único archivo de test omitido para recuperar el lote.",
        };
      const err = resultError(b, original, missing[0]);
      if (err) return { ok: false, code: "invalid-result", reason: err };
      let autoProof: TestProof | undefined;
      try {
        autoProof = await proveTest(b, missing[0], api);
      } catch {}
      if (!autoProof || !(await verifyTest(b, autoProof, api)))
        return {
          ok: false,
          code: "proof-mismatch",
          reason: "No se pudo demostrar la equivalencia del test omitido con develop.",
        };
      resolved = autoProof;
    }
    for (const i of b.items) {
      if (!eligible(await api("pulls/" + i.pr), b.repo, i.head_sha))
        return {
          ok: false,
          code: "stale-pr",
          reason: "Uno de los PRs de origen cambió o ya no apunta abierto a develop.",
        };
    }
    // Network checks may outlive a pause, logout, competing request or a newer batch.
    if (
      !authorized() ||
      JSON.stringify(this.findById(b.id)) !== before ||
      this.hasNewerBatchForPRs(b)
    )
      return {
        ok: false,
        code: "superseded",
        reason: "El lote o la sesión cambió. Actualizá el panel.",
      };
    if (this.controls.stopped(b.repo))
      return { ok: false, code: "paused", reason: "El proyecto está en pausa." };
    b.proof = resolved;
    b.reviewVerdict = "ok";
    this.save(
      b,
      "requeued",
      "El test " +
        resolved.path +
        " ya contenía el cambio. Se verificó su equivalencia. Pendiente de revisión sobre develop actualizado.",
      { code: "requeued_equivalent_test", params: { path: resolved.path } },
    );
    return { ok: true, code: "requeued" };
  }
  canRetryCI(b: Batch, ctx?: RetryCIContext) {
    if (!retryable(b)) return false;
    if (ctx) {
      return (
        !ctx.isStopped(b.repo) &&
        !ctx.paused &&
        !ctx.hasNewerBatch(b) &&
        !b.items.some((i) => ctx.hasPendingRequest(b.repo, i.pr))
      );
    }
    return (
      !this.controls.stopped(b.repo) &&
      !this.controls.read().paused &&
      !this.hasNewerBatchForPRs(b) &&
      !this.requests.pending(b.repo).some((r) => b.items.some((i) => i.pr === r.num))
    );
  }
  private async retryInterrupted(b: Batch, api: API) {
    if (b.pc || b.retryAfter || b.autoRetryAttempted) return;
    await this.requestRetry(b, api, () => true, true);
  }

  private async requestRetry(b: Batch, api: API, authorized: () => boolean, automatic: boolean) {
    const current = () =>
      authorized() &&
      this.canRetryCI(b) &&
      this.hasSlot(b.repo) &&
      JSON.stringify(this.findById(b.id)) === JSON.stringify(b);
    if (!current()) return "stale";
    const inputs = await this.inputs(b, api);
    if (typeof inputs === "string" || this.needsFix(b, inputs.failures) || !current())
      return "stale";
    return retryRun(
      b,
      api,
      current,
      (after) => {
        // A definite refusal restores manual retry eligibility, but must
        // not cause an automatic POST on every subsequent poll.
        if (automatic) b.autoRetryAttempted = true;
        const original = structuredClone(b);
        delete b.pc;
        delete b.recoveryChecked;
        if (b.direct) b.direct.ci = { after, start: Date.now() };
        b.retryAfter = after;
        this.save(b, "waiting", retryWait);
        return () => {
          if (JSON.stringify(this.findById(b.id)) === JSON.stringify(b))
            this.save(original, original.state, original.message, original.reason);
        };
      },
      automatic,
    );
  }

  async retryCI(id: string, head: string, enabled: Repo[], authorized: () => boolean) {
    // Serialize with the poller so a stale waiting snapshot can't undo the cursor.
    while (this.running) await this.running.catch(() => {});
    const b = this.findById(id);
    if (!b || b.head !== head || !enabled.includes(b.repo)) return "stale";
    const done = this.turns.claim(b.repo, "batch");
    if (!done) return "stale";
    const ticket = this.requestRetry(b, this.client(b.repo), authorized, false).catch(
      () => "unavailable",
    );
    this.running = ticket.then(() => {
      done();
      this.running = undefined;
    });
    return ticket;
  }
  draining = () => false;
  private recoveryDue(b: Batch) {
    return Date.now() - (b.recoveryChecked ?? 0) >= (b.pc ? 1 : 5) * 60000;
  }
  private recordRecoveryCheck(b: Batch) {
    b.recoveryChecked = Date.now();
    this.save(b, "waiting", b.message, b.reason);
  }
  tick(enabled: Repo[], participants = enabled) {
    this.running ??= this.run(enabled, participants).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(enabled: Repo[], participants: Repo[]) {
    const active = new Map<string, Batch>();
    for (const b of this.findActive()) if (!active.has(b.repo)) active.set(b.repo, b);
    const checks = new Set<Promise<void>>();
    const free: Repo[] = [];
    const errors: unknown[] = [];
    try {
      for (const repo of new Set(enabled)) {
        if (this.controls.stopped(repo)) continue;
        let current = active.get(repo);
        if (!current && this.draining()) {
          // PC checks release the global slot, but still own this project's
          // turn. Poll only the original, unsuperseded batch during a drain.
          const wait = this.projectCIWait(repo);
          if (!wait || !this.hasSlot(repo)) continue;
          current = this.findById(wait.batchId);
          if (!current?.pr || !this.recoveryDue(current)) continue;
        }
        if (!current) {
          free.push(repo);
          continue;
        }
        const release = this.turns.claim(repo, "batch");
        if (!release) continue;
        // Drain existing sessions even after the operator reduces capacity.
        const check = this.advanceBatch(current, participants)
          .finally(() => {
            release();
            // A project advances once per cycle. Request a coalesced follow-up
            // even when every project started this cycle busy.
            if (active.has(repo) && !this.findActive().some((b) => b.repo === repo))
              this.onWake?.();
          })
          .catch((error) => {
            errors.push(error);
          })
          .finally(() => {
            checks.delete(check);
          });
        checks.add(check);
      }
      if (free.length && !this.draining()) {
        await this.activity.poll("Comprobar recuperaciones y asignar turnos", () =>
          this.schedule(free, participants, checks),
        );
      }
    } finally {
      await Promise.all(checks);
    }
    if (errors.length) throw errors[0];
  }

  private async advanceBatch(b: Batch, participants: Repo[]) {
    try {
      if (b.state === "waiting") this.recordRecoveryCheck(b);
      await this.activity.poll(
        b.repo + " · Verificar integración de " + b.items.map((item) => "#" + item.pr).join(", "),
        () => this.step(b, false, participants),
      );
    } catch (error) {
      if (!(error instanceof CIReadUnavailable)) throw error;
      console.warn("CI check deferred", b.repo, b.id);
    }
    await this.reconcileHolds([b.repo]);
  }

  // Older workers put approved originals on hold when the PR snapshot
  // lagged develop. Resume the exact session and result through step(),
  // never launch a new review or change its original quota timestamp.
  private async resumeReviewed(enabled: Repo[]) {
    const candidates = this.findHeld(enabled).filter((b) => {
      const { items } = b;
      if (b.direct && b.pr && !b.direct.ci && items.length === 1) {
        return (
          !b.resumedReview &&
          ["recovering", "waiting", "hold"].includes(b.state) &&
          b.reason?.code === "inputs_changed" &&
          b.reviewVerdict === "ok" &&
          !!b.session &&
          !!b.head &&
          b.head !== items[0].head_sha &&
          !b.recovery?.some(
            (r) =>
              !["queued", "waiting"].includes(r.status) ||
              (r.sha !== items[0].head_sha && r.sha !== b.head),
          )
        );
      }
      return (
        ["waiting", "hold"].includes(b.state) &&
        (b.message === "Inputs changed" || b.message === workflowHold) &&
        b.reviewVerdict === "ok" &&
        !!b.session &&
        !!b.head &&
        !b.pr &&
        !b.direct &&
        !b.resumedReview &&
        items.length === 1 &&
        (!b.cloud || b.cloud.phase === "integration") &&
        !b.recovery?.some((r) => r.status !== "waiting" || r.sha !== items[0].head_sha)
      );
    });
    if (!candidates.length) return;
    const hasNewerBatch = newerBatchLookup(
      this.listForRepos([...new Set(candidates.map((b) => b.repo))]),
    );
    const bases = new Map<Repo, string>();
    for (const b of candidates) {
      const { repo, items } = b;
      if (
        this.controls.stopped(repo) ||
        (b.message !== workflowHold && this.batchElapsed(b) >= 7200000) ||
        hasNewerBatch(b) ||
        !this.hasSlot(repo)
      )
        continue;
      const api = this.client(repo);
      const item = items[0];
      try {
        if (b.message === workflowHold && this.projectCIWait(repo)) continue;
        if (!bases.has(repo)) bases.set(repo, (await api("branches/develop")).commit.sha);
        const base = bases.get(repo)!;
        if (base !== b.base_sha) {
          // A workflow hold may outlive its reviewed base. Let normal
          // stale-approval recovery claim one review on the new base.
          if (
            b.message === workflowHold &&
            oid.test(base) &&
            (await singlePRWorkflow(api, repo, base)) === "direct" &&
            !this.controls.stopped(repo) &&
            !this.hasNewerBatchForPRs(b) &&
            JSON.stringify(this.findById(b.id)) === JSON.stringify(b)
          )
            this.save(b, "hold", "Inputs changed", { code: "inputs_changed" });
          continue;
        }
        const p = await api("pulls/" + item.pr);
        if (b.direct) {
          if (
            !originalOpen(b, p, b.head!) ||
            this.projectCIWait(repo) ||
            (await changesRequested(api, item.pr, { ownerId: this.env.DASHBOARD_OWNER_ID })) ||
            (await mergeTree(api, p, b.base_sha)) !== b.direct.tree
          )
            continue;
        } else if (!originalSource(b, p, item.head_sha) || this.projectCIWait(repo)) continue;
        const refs = await api("git/matching-refs/heads/" + branch(b));
        if (
          !refs.some(
            (r: any) =>
              r.ref === "refs/heads/" + branch(b) && r.object.sha === (b.direct?.result ?? b.head),
          )
        )
          continue;
        if (
          (await singlePRWorkflow(api, repo, b.base_sha)) !== "direct" ||
          (await this.openPRs(repo, api)).integrating() ||
          this.controls.stopped(repo) ||
          !this.hasSlot(repo) ||
          this.requests.pending(repo).some((r) => r.num === item.pr) ||
          JSON.stringify(this.findById(b.id)) !== JSON.stringify(b)
        )
          continue;
        if (b.message === workflowHold) b.workflowResumedAt = Date.now();
        b.resumedReview = true;
        delete b.recovery;
        delete b.recoveryChecked;
        this.save(
          b,
          b.direct ? "checking" : "awaiting",
          "Revalidando el resultado aprobado sobre develop.",
        );
      } catch {
        console.warn("Cannot verify approved result", repo, b.id);
      }
    }
  }

  private async prepareRecoveries(enabled: Repo[], participants: Repo[]) {
    const config = this.env.RECHECK_BATCH?.split(":");
    if (config?.length === 4) {
      const [id, path, source, base] = config;
      const old = this.findById(id);
      if (
        old &&
        enabled.includes(old.repo) &&
        old.state === "hold" &&
        !this.hasNewerBatchForPRs(old)
      ) {
        try {
          await this.recover(old, { path, source, base });
        } catch {
          console.warn("Cannot verify recovery", old.id);
        }
      }
    }
    await this.resumeReviewed(enabled);
    await this.reconcileHolds(enabled);
    const waitingCandidates = this.findWaiting(enabled).filter(
      (b) => recheckExisting(b) && this.recoveryDue(b),
    );
    let waiting: Batch[] = [];
    if (waitingCandidates.length) {
      const hasNewerBatch = newerBatchLookup(
        this.listForRepos([...new Set(waitingCandidates.map((b) => b.repo))]),
      );
      waiting = waitingCandidates.filter((b) => !hasNewerBatch(b));
    }
    const checked = new Set<Repo>();
    const expired = new Map<Repo, Batch>();
    waiting.sort((a, b) => (a.recoveryChecked ?? 0) - (b.recoveryChecked ?? 0));
    for (const b of waiting) {
      if (checked.has(b.repo) || !this.hasSlot(b.repo) || this.controls.stopped(b.repo)) continue;
      checked.add(b.repo);
      this.recordRecoveryCheck(b);
      try {
        if (!b.pr) {
          const api = this.client(b.repo);
          let changed = false;
          for (const i of b.items) {
            if (!eligible(await api("pulls/" + i.pr), b.repo, i.head_sha)) changed = true;
          }
          if (changed) {
            this.save(b, "hold", "Inputs changed", { code: "inputs_changed" });
          } else {
            const refs = await api("git/matching-refs/heads/" + branch(b));
            if (refs.some((x: any) => x.ref === "refs/heads/" + branch(b))) {
              // Read the late result through the same session and scope gates.
              delete b.recovery;
              delete b.recoveryChecked;
              b.state = "awaiting";
              await this.step(b, false, participants);
            } else if (this.canRetryTimeout(b)) expired.set(b.repo, b);
          }
        } else await this.step(b, false, participants);
      } catch (error) {
        console.warn(
          "Integration check deferred",
          b.repo,
          b.id,
          error instanceof Error ? error.message : "check error",
        );
      }
      if (b.state === "hold") await this.reconcileHolds([b.repo]);
    }

    return expired;
  }

  private async schedule(
    enabled: Repo[],
    participants: Repo[],
    inProgress = new Set<Promise<void>>(),
  ) {
    // A temporary recovery claim is not an admission decision. With shared
    // capacity, prepare each project under its own turn as it becomes free.
    // The standalone worker can still sweep all recoveries in one query.
    const queue = new Set(enabled);
    let prepared: Map<Repo, Batch> | undefined;
    if (!this.turns.planner) {
      const releases: (() => void)[] = [];
      try {
        for (const repo of queue) {
          const release = this.turns.claim(repo, "batch");
          if (release) releases.push(release);
          else queue.delete(repo);
        }
        if (!queue.size) return;
        prepared = await this.prepareRecoveries([...queue], participants);
      } finally {
        for (const release of releases) release();
      }
    }

    const planning = new Map<Repo, Promise<void>>();
    const errors: unknown[] = [];
    try {
      while (queue.size && !this.draining()) {
        const budget = this.budget(participants);
        // Once launch persists its reservation it already counts in both limits,
        // even if the remote acknowledgement is still in flight.
        const pending = [...planning.keys()].filter((r) => !budget.activeRepos.includes(r)).length;
        let slots =
          Math.min(
            budget.remaining ?? budget.parallelBatches,
            budget.parallelBatches - budget.activeRepos.length,
          ) - pending;
        const order = this.turns.planner ? new Set([...budget.order, ...queue]) : budget.order;
        for (const repo of order) {
          if (!queue.has(repo)) continue;
          const candidate =
            budget.order.includes(repo) && Object.hasOwn(targets, repo) && !!checks[repo]?.length;
          if (candidate && (slots <= 0 || !this.hasSlot(repo, budget))) continue;
          if (!candidate && !this.turns.planner) continue;
          const release = this.turns.claim(repo, "batch");
          if (!release) continue;
          queue.delete(repo);
          if (candidate) slots--;
          const run = async () => {
            const expired = prepared ?? (await this.prepareRecoveries([repo], participants));
            if (candidate && this.canLaunch(repo, participants))
              await this.planProject(repo, participants, expired.get(repo));
          };
          const task = run()
            .catch((error) => {
              errors.push(error);
            })
            .finally(() => {
              planning.delete(repo);
              release();
            });
          planning.set(repo, task);
        }
        if (!planning.size && !inProgress.size) break;
        await Promise.race([...planning.values(), ...inProgress]);
      }
    } finally {
      await Promise.all(planning.values());
    }
    if (errors.length) throw errors[0];
  }

  private async planProject(repo: Repo, participants: Repo[], expired?: Batch) {
    this.planNotes.startPlanning(repo);
    try {
      await this.activity.poll(repo + " · Evaluar PRs para la próxima integración", () =>
        this.dispatch(repo, participants, expired),
      );
    } catch (error) {
      // Preserve ambiguous submissions and let other projects finish.
      if (this.budget(participants).activeRepos.includes(repo)) throw error;
      this.note(repo, {
        status: "blocked",
        reason:
          "El worker no pudo preparar la integración. Volverá a intentarlo en el próximo ciclo.",
      });
      console.warn(
        "Cannot prepare batch",
        repo,
        error instanceof Error ? error.message : "unknown",
      );
    } finally {
      this.planNotes.finishPlanning(repo);
    }
  }

  // A catalog outage can revoke write access without ending an admitted check.
  waitingForPC() {
    const held = this.store.heldWithPC();
    return [...new Set(held.map((b) => b.repo))].filter((repo) => this.projectCIWait(repo, held));
  }

  // A PC check frees the global slot but protects this project's develop
  // tip for up to two hours. The dashboard uses the same pause-aware clock.
  projectCIWait(r: Repo, history = this.findHeld([r]), hasNewerBatch?: NewerBatchLookup) {
    const now = Date.now();
    for (const b of history) {
      if (b.repo !== r || b.message !== pcWait || !b.pc) continue;
      // Direct checks have their own clock. Integrations use the same clock as
      // actionsGate, and only a session-bound, approved result can reserve CI.
      const start = b.direct
        ? b.state === "waiting"
          ? b.direct.ci?.start
          : undefined
        : waitingOnPC(b) && b.items.length
          ? b.started
          : undefined;
      if (start === undefined) continue;
      const remaining =
        7200000 - (b.direct ? this.controls.elapsed(r, start, now) : this.batchElapsed(b, now));
      if (remaining > 0 && !(hasNewerBatch ? hasNewerBatch(b) : this.hasNewerBatchForPRs(b)))
        return {
          batchId: b.id,
          pr: b.pr ?? b.items[0]?.pr,
          until: now + remaining,
        };
    }
  }

  private async dispatch(r: Repo, participants: Repo[], expired?: Batch) {
    this.planNotes.clear(r);
    const history = this.findHeld([r]);
    if (this.projectCIWait(r, history)) return;
    // A verified failed original that lacks admission keeps only its source.
    // Other waits (including live CI and uncertain effects) keep priority.
    for (const pending of this.store.listPending(r)) {
      if (pending.state !== "retryQueued" || !pending.pr)
        return this.dispatchRecovery(pending, participants);
      const result = await this.step(pending, true, participants);
      if (result !== "awaitingAdmission" || !canYieldRetry(pending) || this.evaluating(r)) return;
      // Publish the actual decision for this pass only. Scope already supplied
      // its own reason. Otherwise the confirmed failure is waiting for Loop.
      const source = { repo: r, num: pending.pr, sha: pending.head! };
      const note = this.planningNote(source) ?? {
        status: "eligible",
        waitingForLoop: true,
        reason: loopApprovalWait,
      };
      this.note(r, { ...note, yieldedRetry: pending.id }, source);
    }
    if (expired && !this.requests.pending(r).some((x) => expired.items.some((i) => i.pr === x.num)))
      return this.dispatchRecovery(expired, participants);
    const plan = await this.nextPlan(r, history);
    if (!plan || this.evaluating(r)) return;
    const verifiedScopeRepair = this.consumeVerifiedScopeRepair(plan);
    // A request may arrive while the ordinary planner is reading GitHub.
    if (
      this.requests
        .pending(r)
        .some((x) =>
          plan.items.some(
            (i) =>
              i.pr === x.num &&
              i.head_sha === x.sha &&
              !(i.queuedReview?.manual || (plan.manual && plan.items.length === 1)),
          ),
        )
    )
      return;
    if (!this.canLaunch(r, participants, plan.items.length)) return;
    this.activeDispatchScopeRepair = verifiedScopeRepair
      ? { plan, verified: verifiedScopeRepair }
      : undefined;
    try {
      await this.launch(plan);
    } finally {
      this.activeDispatchScopeRepair = undefined;
    }
  }

  // An absent approval is not a rejection. Split only for a verified repair
  // against this exact session, source and base. Repeat under the launch lock.
  private timeoutItems(batch: Batch, base: string) {
    const admitted: Item[] = [];
    for (const item of batch.items) {
      if (this.loopAdmission?.(batch.repo, item.pr, item.head_sha, base) !== false)
        admitted.push(item);
      else if (!this.loopTimeoutRepair?.(batch, item.pr, item.head_sha, base)) return [];
    }
    return admitted;
  }

  private async dispatchRecovery(source: Batch, participants: Repo[]) {
    const expired = source.state === "waiting" ? source : undefined;
    const b = expired ? { ...expired, timeoutRetry: true as const } : source;
    const r = b.repo;
    const api = this.client(r);
    if (b.timeoutRetry && !expired) {
      if (this.hasNewerBatchForPRs(b)) {
        this.store.replaceIfCurrent(b.id, JSON.stringify(b), {
          ...b,
          state: "superseded",
          message: "Ya existe una revisión posterior.",
        });
        return;
      }
      if (await this.resumeLateResult(b, api)) return;
    }
    const base_sha =
      b.state === "retryQueued" ? b.base_sha : (await api("branches/develop")).commit.sha;
    if (expired) {
      b.items = this.timeoutItems(expired, base_sha);
      if (!b.items.length) return;
    }
    const updated = { ...b, base_sha };
    if (b.timeoutRetry) {
      const fresh: Item[] = [];
      for (const original of b.items) {
        const { item } = await inspectSource(api, b.repo, original.pr, original.head_sha);
        if (
          !item ||
          (original.branch && original.branch !== item.branch) ||
          batchExclusion(fresh, item) ||
          (b.items.length > 1 && (item.conflict || item.incomplete || inspectionOnly(item)))
        ) {
          if (expired) return;
          delete b.timeoutRetry;
          this.save(b, "hold", "Cambió el alcance del lote. Revisá los PRs de origen.");
          return;
        }
        fresh.push({ ...item, queuedReview: original.queuedReview });
      }
      updated.items = fresh;
    }
    const inputs = await this.inputs(updated, api);
    if (inputs === "waiting" || !this.hasSlot(r) || this.controls.stopped(r)) return;
    if (
      inputs === "stale" ||
      (b.proof && !(await verifyTest(updated, b.proof, api))) ||
      (b.state === "requeued" && !b.proof && !b.timeoutRetry)
    ) {
      if (expired) return;
      if (b.timeoutRetry) {
        delete b.timeoutRetry;
        return this.save(b, "hold", "Cambió un PR o su revisión. Revisá los PRs de origen.");
      }
      this.save(b, "hold", "Cambió un PR o el test revisado. Se requiere otra inspección.", {
        code: "recovery_inputs_changed",
      });
      return;
    }
    if (b.state === "retryQueued" && !inputs.failures.length && b.session) {
      // A successful rerun while queued lets the original correlated
      // result go through all the same checks again without a new session.
      this.save(b, "awaiting");
      return;
    }
    const parent = b.isolatedFrom && this.findById(b.isolatedFrom);
    if ((await this.openPRs(b.repo, api)).integrating(parent ? parent.pr : undefined)) return;
    if (
      b.timeoutRetry &&
      ((expired ? await this.hasLateResult(b, api) : await this.resumeLateResult(b, api)) ||
        !oid.test(base_sha) ||
        (await api("branches/develop")).commit.sha !== base_sha)
    )
      return;
    if (!this.canLaunch(r, participants, b.timeoutRetry ? b.items.length : undefined)) return;
    await this.launch({
      expired,
      repo: b.repo,
      base_sha,
      items: updated.items,
      proof: b.proof,
      sourceFailures: inputs.failures.length ? inputs.failures : undefined,
      recoveredFrom: b.id,
      isolatedFrom: b.isolatedFrom,
      manual: b.manual,
    });
  }
}
