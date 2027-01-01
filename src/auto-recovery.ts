import { inspectConcurrency, maxAutoMergeLines } from "./batch-limits";
import { changesRequested, includesRevision, inspectSource } from "./candidate";
import { isOpenDevelopPR } from "./ci";
import { retryWait } from "./ci-retry";
import { mapWithConcurrency } from "./concurrency";
import type { API } from "./github";
import { originalSource } from "./original-pr";
import { approvedBatch, pcWait } from "./pc-ci";
import { fullName } from "./queue";
import {
  assessmentField,
  integrationPrefix,
  missingRepairCode,
  reviewMessages,
  scopeRejected,
} from "./review/contract";
import { repairModel } from "./review/manual";
import { deferredReviews, unchangedReviewBlock } from "./review/recovery";
import { inspectionOnly } from "./review/review-model";
import {
  blockedReview,
  manualReasonCodes,
  mismatchedSession,
  operatorObservation,
  rejectionLabel,
  remoteReviewTimeout,
} from "./review/review-report";
import { oid } from "./review-patch";
import type { Batch } from "./worker";

// A verified admission wait can yield only for the failed original PR.
// Both dispatch and the dashboard keep PC and uncertain writes exclusive.
export function canYieldRetry(b: Batch) {
  return (
    b.state === "retryQueued" &&
    !!b.direct &&
    !!b.pr &&
    b.items.length === 1 &&
    b.pr === b.items[0].pr &&
    !b.direct.ci?.pending &&
    !b.pc
  );
}

export type Resolution = {
  pr: number;
  sha?: string;
  status: "queued" | "sensitive" | "waiting" | "skipped" | "sent" | "observing" | "discarded";
  reason: string;
  next?: string;
  loopHead?: string;
  timeoutRepair?: true;
};

export const held = (b: Batch) => ["hold", "recovering", "waiting", "observing"].includes(b.state);

// Only idle machine decisions may go back to the linked task. In
// particular, an operator observation or uncertain close stays reserved.
export function autonomousHold(b: Batch, pr: number) {
  if (b.items.length > 1) {
    const row = b.recovery?.find((r) => r.pr === pr);
    return (
      b.state === "waiting" &&
      b.message === remoteReviewTimeout &&
      b.cloud?.phase === "review" &&
      !b.session &&
      !b.manual &&
      !b.pr &&
      !b.previous_pr &&
      !b.direct &&
      !b.scopeRepair &&
      !b.reviewVerdict &&
      !deferredReviews(b) &&
      row?.status === "waiting" &&
      !row.next &&
      b.items.some((i) => i.pr === pr && i.head_sha === row.sha && !i.queuedReview?.manual)
    );
  }
  if (
    b.pr ||
    (b.previous_pr && b.previous_pr !== pr) ||
    b.direct ||
    b.scopeRepair?.publishing ||
    recheckExisting(b) ||
    b.items.length !== 1 ||
    b.items[0].pr !== pr
  )
    return false;
  const r = b.recovery?.find((x) => x.pr === pr);
  if (!r || r.next) return false;
  if (b.state === "observing" && r.status === "observing")
    return (
      (!!b[assessmentField]?.interrupted &&
        r.reason === b.message &&
        [
          reviewMessages.failedRepair,
          reviewMessages.uncertainRepair,
          reviewMessages.changedRepair,
        ].some((reason) => reason === r.reason)) ||
      scopeRejected(r.reason)
    );
  return (
    b.state === "waiting" &&
    r.status === "waiting" &&
    !deferredReviews(b) &&
    (b.message === remoteReviewTimeout || !!b.scopeRepair || recoverable(b))
  );
}

// A held source reserves its PR number across revisions until reconciled.
// History is newest first. A sibling may already have a separate attempt.
export function reservations(history: Batch[], repo: string) {
  const reserved = new Map<number, Batch>();
  for (const batch of history) {
    if (batch.repo !== repo || !held(batch)) continue;
    for (const { pr } of batch.items) {
      if (reserved.has(pr)) continue;
      const released = batch.recovery?.some(
        (r) => r.pr === pr && ["skipped", "sent", "discarded"].includes(r.status),
      );
      if (!released) reserved.set(pr, batch);
    }
  }
  return reserved;
}

const revisionWait = "Se espera una nueva revisión del PR para evitar repetir una sesión.";

// Only the already split timeout can wait for a repair without retaining
// the project. An unresolved session on its own is never proof of a split.
export function splitTimeoutRepair(b: Batch, pr: number): boolean {
  const row = b.recovery?.find((r) => r.pr === pr);
  return Boolean(
    b.state === "waiting" &&
      b.attempt === 1 &&
      b.session &&
      resultTimedOut(b) &&
      !b.manual &&
      !b.timeoutRetry &&
      !b.pr &&
      !b.previous_pr &&
      !b.direct &&
      !b.head &&
      !b.reviewVerdict &&
      !b.reviewFix &&
      !b.scopeRepair &&
      !b.publishingSince &&
      !b.cloud &&
      !b.localDispatchPending &&
      !b.pc &&
      row?.timeoutRepair &&
      row.status === "waiting" &&
      !row.next &&
      row.sha &&
      b.items.some((i) => i.pr === pr && i.head_sha === row.sha && !i.queuedReview?.manual) &&
      b.recovery?.some(
        (r) =>
          r.pr !== pr &&
          r.status === "sent" &&
          r.next &&
          r.next !== b.id &&
          b.items.some((i) => i.pr === r.pr && i.head_sha === r.sha),
      ),
  );
}

export const selectedCIFailure = "Falló el CI del lote. Se requiere una corrección.";

// This PR is itself the failed candidate. A separate integration, an
// uncertain label request or an operator decision must never be replaced.
export function failedOriginal(b: Batch) {
  return (
    b.selected &&
    !b.reason &&
    b.message === selectedCIFailure &&
    (b.state === "hold" || b.state === "waiting") &&
    !b.manual &&
    !b.previous_pr &&
    !b.publication &&
    !b.isolatedFrom &&
    !b.recoveredFrom &&
    !b.session &&
    !b.publishingSince &&
    !b.localDispatchPending &&
    !b.scopeRepair &&
    !b.cloud &&
    !!b.direct?.ci &&
    !b.direct.ci.pending &&
    b.items.length === 1 &&
    b.pr === b.items[0].pr &&
    b.head === b.items[0].head_sha &&
    b.direct.result === b.head &&
    b.direct.branch === b.items[0].branch &&
    !b.items[0].queuedReview &&
    !b.recovery?.some((r) => r.status !== "waiting" || r.next)
  );
}

// Keep the PR claim across revisions. An idle manual decision alone is
// never a project lock. Outstanding writes still own the project.
function manualWait(b: Batch, pr: number) {
  if (
    !held(b) ||
    b.pr ||
    b.previous_pr ||
    b.direct ||
    b.pc ||
    b.publishingSince ||
    b.publication === "sending" ||
    b.localDispatchPending ||
    b.scopeRepair?.publishing ||
    b.cloud?.phase === "sending" ||
    recheckExisting(b)
  )
    return false;
  const row = b.recovery?.find((r) => r.pr === pr);
  if (row?.next) return false;
  if (row?.status === "observing")
    return row.reason === operatorObservation || scopeRejected(row.reason);
  if (row && row.status !== "waiting" && row.status !== "sensitive") return false;
  if (b.session && !b.reviewVerdict) return false;
  return (
    row?.status === "sensitive" ||
    (b.reason && manualReasonCodes.has(b.reason.code)) ||
    b.primaryReviews?.some((v) => v.pr === pr && v.verdict === "manual") ||
    (b.message === remoteReviewTimeout && b.cloud?.phase === "review")
  );
}

export function passiveReservation(b: Batch, pr: number): boolean {
  if (splitTimeoutRepair(b, pr)) return true;
  if (manualWait(b, pr) || (failedOriginal(b) && approvedBatch(b))) return true;
  if (
    !b[assessmentField]?.interrupted ||
    b.session ||
    b.pr ||
    b.previous_pr ||
    b.direct ||
    b.scopeRepair ||
    b.head ||
    b.pc ||
    b.cloud?.jobs.length ||
    b.localDispatchPending ||
    b.publishingSince ||
    b.reviewVerdict ||
    b.items.length !== 1 ||
    b.items[0].pr !== pr
  )
    return false;
  const row = b.recovery?.find((r) => r.pr === pr);
  if (!row || row.next || !row.sha || row.sha !== b.items[0].head_sha) return false;
  return b.state === "observing"
    ? autonomousHold(b, pr)
    : b.state === "waiting" && row.status === "waiting" && row.reason === revisionWait;
}

// A recovery that only waits to queue another review has no work in flight.
// It keeps its source reserved, but a selection of other PRs can use the project.
export function idleRecovery(b: Batch) {
  return (
    b.state === "recovering" &&
    !!b.recovery?.length &&
    b.recovery.every((r) => r.status === "queued" && !r.next) &&
    !b.selected &&
    !b.previous_pr &&
    !b.scopeRepair &&
    !b.localDispatchPending &&
    !b.direct?.ci?.pending
  );
}

export function projectOwner(reserved: Map<number, Batch>, yields?: (b: Batch) => boolean) {
  for (const [pr, b] of reserved) if (!passiveReservation(b, pr) && !yields?.(b)) return b;
}

export const selectionRecheckWaiting =
  "Falta confirmar los PRs de origen, las revisiones o el CI del lote. Se volverá a consultar GitHub.";
export const sourceCIWaiting =
  "El CI de origen sigue pendiente o no se pudo confirmar. Se volverá a consultar GitHub.";
export const baseChangedDuringCI =
  "Develop avanzó durante el CI. Se requiere otra revisión sobre la base actual.";

export function approvedOriginalCI(b: Batch, sha: string) {
  return (
    approvedBatch(b) &&
    !!b.direct?.ci &&
    !b.direct.ci.pending &&
    b.items.length === 1 &&
    b.pr === b.items[0].pr &&
    b.head === sha
  );
}

// Older workers recorded base drift under two generic messages, sometimes
// before publishing the reviewed result. Only retry the current source,
// never reuse the old approval or replace a separate integration PR.
export function staleApproval(b: Batch, sha: string) {
  if (b.message === baseChangedDuringCI) return approvedOriginalCI(b, sha);
  const stale = b.reason
    ? b.reason.code === "inputs_changed" || b.reason.code === "candidate_or_inputs_stale"
    : b.message === "Inputs changed" || b.message === "Candidate or inputs stale";
  return (
    stale &&
    b.reviewVerdict === "ok" &&
    !!b.session &&
    b.items.length === 1 &&
    (b.direct
      ? b.pr === b.items[0].pr && b.head === sha && !b.direct.ci?.pending
      : !b.pr && b.items[0].head_sha === sha)
  );
}

export function canRefreshBase(b: Batch, sha: string, base: string) {
  return staleApproval(b, sha) && oid.test(b.base_sha) && b.base_sha !== base && oid.test(base);
}
// A stale approval needs an entirely new review. Other recoveries still
// need to isolate the failed source or replace a specific integration PR.
export function groupableRecovery(b: Batch, sha: string) {
  return (
    staleApproval(b, sha) &&
    !b.previous_pr &&
    !b.sourceFailures?.length &&
    !b[assessmentField] &&
    !b.proof
  );
}
export function recoveryState(rows: Resolution[]) {
  if (rows.some((i) => i.status === "queued")) return "recovering";
  if (rows.some((i) => i.status === "sensitive")) return "hold";
  if (rows.some((i) => i.status === "waiting")) return "waiting";
  if (rows.some((i) => i.status === "observing")) return "observing";
  if (rows.some((i) => i.status === "discarded")) return "discarded";
  return "superseded";
}

export function resultTimedOut(b: Batch) {
  return b.reason ? b.reason.code === "result_timeout" : b.message === "No result after 1h";
}
// An infrastructure error or requested changes must be resolved on the same
// integration PR. A fresh PR would sidestep the original checks or reviewers.
export function recheckExisting(b: Batch) {
  if (
    b.message === sourceCIWaiting ||
    (b.selectionRecheck && b.message === selectionRecheckWaiting) ||
    b.reason?.code === "review_required" ||
    (!b.reason && b.message === "Review required")
  )
    return !!(b.pr || b.session);
  if (!b.pr && b.session && resultTimedOut(b)) return true;
  if (!b.pr) return false;
  if (b.reason)
    return [
      "ci_timeout",
      "too_many_checks",
      "external_ci_failure",
      "required_ci_unavailable",
      missingRepairCode,
      "merge_declined",
      "ci_state_changed",
    ].includes(b.reason.code);
  const m = b.message ?? "";
  return (
    [
      pcWait,
      retryWait,
      "CI timeout",
      "Too many checks",
      "External or infrastructure failure",
      "Required CI unavailable",
      reviewMessages.missingRepair,
      "Merge declined",
      "Cambió el estado del CI durante la espera. Revisar el PR.",
    ].includes(m) || m.startsWith("Required CI unavailable · ")
  );
}
function canReplace(b: Batch) {
  if (!b.pr) return true;
  if (b.reason)
    return ["ci_failed_twice", "candidate_or_inputs_stale", "inputs_changed"].includes(
      b.reason.code,
    );
  const m = b.message ?? "";
  return (
    [
      "CI failed twice",
      "Candidate or inputs stale",
      "Inputs changed",
      baseChangedDuringCI,
    ].includes(m) || m.startsWith("CI failed twice · ")
  );
}
export async function integrationReady(api: API, b: Batch, prior?: Batch) {
  if (b.direct?.ci?.pending) return false;
  if (failedOriginal(b)) {
    const p = await api("pulls/" + b.pr);
    const head = p.head?.sha;
    return (
      approvedBatch(b) &&
      p.base?.repo?.full_name === fullName(b.repo) &&
      oid.test(head) &&
      head !== b.head &&
      originalSource(b, p, head) &&
      p.requested_reviewers?.length === 0 &&
      p.requested_teams?.length === 0 &&
      !(await changesRequested(api, b.pr))
    );
  }
  if (b.previous_pr && (await changesRequested(api, b.previous_pr))) return false;
  // A session lost while fixing a previous integration is still a CI
  // repair. Only resume a known single-source attempt against its exact PR.
  if (b.message === mismatchedSession && b.previous_pr) {
    if (
      !recoverable(b) ||
      !prior ||
      prior.repo !== b.repo ||
      prior.pr !== b.previous_pr ||
      prior.state !== "superseded" ||
      prior.direct ||
      prior.attempt !== 1 ||
      prior.reviewVerdict !== "ok" ||
      !prior.head ||
      !oid.test(prior.head) ||
      prior.items.length !== 1 ||
      prior.items[0].pr !== b.items[0].pr ||
      prior.items[0].head_sha !== b.items[0].head_sha
    )
      return false;
    const p = await api("pulls/" + b.previous_pr);
    return (
      isOpenDevelopPR(p, fullName(b.repo), prior.pr) &&
      !p.auto_merge &&
      !p.labels?.some(rejectionLabel) &&
      p.head.ref === integrationPrefix + prior.id &&
      p.head.sha === prior.head
    );
  }
  if (!b.pr) return true;
  if (!canReplace(b) || !b.head) return false;
  const p = await api("pulls/" + b.pr);
  return (
    isOpenDevelopPR(p, fullName(b.repo), b.pr) &&
    (b.direct
      ? p.head.ref === b.direct.branch && !p.auto_merge && !p.labels?.some(rejectionLabel)
      : p.head.ref === integrationPrefix + b.id && p.head.sha === b.head) &&
    !(await changesRequested(api, b.pr))
  );
}

// Retry known validation failures using only current source PRs. Never replay
// a timeout with an unknown dispatch outcome or accept a mismatched result.
export function recoverable(b: Batch) {
  if (b.reason) {
    if (b.reason.code === "session_mismatch")
      return !!b.session && !b.head && !b.pr && !b.reviewVerdict;
    return [
      "review_blocked",
      "ci_failed_twice",
      "candidate_or_inputs_stale",
      "inputs_changed",
      "unexpected_file",
      "empty_result",
      "unexpected_base",
      "invalid_diff_size",
      "diff_too_large",
      "verified_test_changed",
      "recovery_inputs_changed",
      "missing_files",
      "missing_files_unverified",
      "incomplete_patch",
    ].includes(b.reason.code);
  }
  const m = b.message ?? "";
  // A returned commit with a wrong trailer is unusable. A new isolated
  // session has a new batch ID, branch and result, and can run only once.
  if (m === mismatchedSession)
    return (
      !!b.session &&
      !b.pr &&
      !b.head &&
      !b.reviewVerdict &&
      (!b.previous_pr ||
        (b.attempt === 2 && b.items.length === 1 && b.previous_pr !== b.items[0].pr))
    );
  return (
    [
      blockedReview,
      "Blocked or unexpected result",
      "CI failed twice",
      "Candidate or inputs stale",
      baseChangedDuringCI,
      "Inputs changed",
      "Archivo inesperado o renombrado en el resultado.",
      "El resultado no incluye cambios.",
      "El commit no parte de la base esperada.",
      "Tamaño del cambio inválido o superior a 2500 líneas.",
      "Cambió el test cuya equivalencia se había verificado.",
      "Cambió un PR o el test revisado. Se requiere otra inspección.",
    ].includes(m) ||
    m.startsWith("CI failed twice · ") ||
    m.startsWith("Faltan archivos del lote") ||
    m.startsWith("Parche incompleto en ")
  );
}

// A former policy could put an approved small backend change on inspection
// solely because of its name. Never reuse that approval or its candidate.
function priorInspection(b: Batch, sha: string) {
  const [original] = b.items;
  return (
    b.reason?.code === "inspection_required" &&
    b.items.length === 1 &&
    original.head_sha === sha &&
    Number.isSafeInteger(original.lines) &&
    original.lines !== undefined &&
    original.lines > 0 &&
    original.lines <= maxAutoMergeLines &&
    b.review?.model === repairModel &&
    b.reviewVerdict === "ok" &&
    !!b.session &&
    !b.pr &&
    !b.previous_pr &&
    !b.direct &&
    !b[assessmentField]?.interrupted &&
    !!b.head &&
    oid.test(b.head) &&
    oid.test(b.base_sha)
  );
}

async function obsoleteInspection(api: API, b: Batch, item: Batch["items"][number]) {
  if (!priorInspection(b, item.head_sha) || item.lines !== b.items[0].lines) return false;
  // A small source may have produced a large repair. Check the immutable
  // result against today's limits before releasing the inspection hold.
  const result = await api("commits/" + b.head);
  const total = result.stats?.total;
  const paths = new Set(item.paths);
  return (
    result.sha === b.head &&
    result.parents?.length === 1 &&
    result.parents[0].sha === b.base_sha &&
    Number.isSafeInteger(total) &&
    total > 0 &&
    total <= maxAutoMergeLines &&
    Array.isArray(result.files) &&
    result.files.length === paths.size &&
    result.files.every(
      (file: { filename: string; previous_filename?: string }) =>
        !file.previous_filename && paths.delete(file.filename),
    )
  );
}

// A returned commit with no verifiable session consumes its own retry,
// even when the bad result was itself an isolation for an unrelated error.
// Check the same history during planning and again when claiming the slot.
export function recoveryUsed(
  parent: Batch,
  history: Batch[],
  pr: number,
  sha: string,
  freshBase?: string,
) {
  const badSession = parent.message === mismatchedSession && includesRevision(parent, pr, sha);
  return history.some((x) => {
    if (x.repo !== parent.repo || !includesRevision(x, pr, sha)) return false;
    if (badSession)
      return (
        x.id !== parent.id && (x.message === mismatchedSession || x.isolatedFrom === parent.id)
      );
    // The inspection itself may have been an isolated review. Count only
    // its replacement, including when claiming the slot after a restart.
    if (priorInspection(parent, sha)) return x.isolatedFrom === parent.id;
    const retried = x.isolatedFrom || x.items.some((i) => i.pr === pr && i.queuedReview?.parent);
    return !!retried && (!freshBase || x.base_sha === freshBase);
  });
}

type ResolveBatchOptions = {
  concurrency?: number;
  base?: () => Promise<string>;
  changedHeads?: ReadonlyMap<number, string>;
};

async function assess(
  api: API,
  b: Batch,
  history: Batch[],
  pr: number,
  getBase: () => Promise<string>,
  observed?: { previous: Resolution; head: string },
): Promise<Resolution> {
  const original = b.items.find((i) => i.pr === pr)!;
  const source = await inspectSource(api, b.repo, pr, observed?.head);
  if (observed && (!source.item || source.item.head_sha === observed.previous.sha))
    return observed.previous;
  if ("reason" in source) return { pr, status: source.status, reason: source.reason };
  const item = source.item;
  const sha = item.head_sha;
  const same = includesRevision(b, pr, sha);
  const repair = b.recovery?.find(
    (r) => r.pr === pr && r.timeoutRepair && r.sha === sha && r.status === "waiting",
  );
  if (same && repair && resultTimedOut(b)) return repair;
  if (same && b.scopeRepair)
    return { pr, sha, status: "waiting", reason: b.message || "Se espera un cambio en el PR." };
  const reassess = same && !inspectionOnly(item) && (await obsoleteInspection(api, b, item));
  if (
    inspectionOnly(item) ||
    (same &&
      ((inspectionOnly(original) && original.lines !== undefined) ||
        (b.items.length === 1 &&
          ((b.reason?.code === "inspection_required" && !reassess) ||
            b.reason?.code === "backend_inspection_required" ||
            (!b.reason &&
              (b.message?.includes("Requiere inspección") ||
                b.message === "Se requiere inspección del backend."))))))
  )
    return {
      pr,
      sha,
      status: "sensitive",
      reason: "Cambio de datos o backend de gran tamaño. Requiere inspección.",
    };
  const prior = history.filter((x) => x.repo === b.repo && includesRevision(x, pr, sha));
  if (prior.some((x) => x.state === "done"))
    return {
      pr,
      sha,
      status: "skipped",
      reason: "Esta revisión ya se integró.",
    };
  // A sibling's confirmed blocker must neither requeue the blocked SHA
  // nor strand a separately approved PR in the same batch.
  const approvedSibling =
    !b.session &&
    b.primaryReviews?.some((r) => r.verdict !== "ok") &&
    b.primaryReviews.some((r) => r.pr === pr && r.head_sha === sha && r.verdict === "ok");
  const base = staleApproval(b, sha) ? await getBase() : undefined;
  const refresh = base && canRefreshBase(b, sha, base);
  if (
    (base && !refresh) ||
    recoveryUsed(b, prior, pr, sha, refresh ? base : undefined) ||
    (same && !approvedSibling && !reassess && !recoverable(b)) ||
    (!same && prior.length)
  )
    return {
      pr,
      sha,
      status: "waiting",
      reason: revisionWait,
    };
  if (await changesRequested(api, pr))
    return {
      pr,
      sha,
      status: "waiting",
      reason: "GitHub registra cambios solicitados.",
    };
  const blocked = await unchangedReviewBlock(api, b, sha, base ?? getBase);
  if (blocked) return blocked;
  return {
    pr,
    sha,
    status: "queued",
    reason: reassess
      ? "El cambio ya no requiere inspección. Nueva evaluación con las reglas actuales."
      : !same
        ? "Se revisará individualmente el nuevo commit."
        : b.message === mismatchedSession
          ? "El resultado se descartó. Se revisará el PR con una sesión nueva."
          : groupableRecovery(b, sha)
            ? "Nueva revisión sobre develop actualizado. Puede compartir lote."
            : "Revisión individual sobre develop actualizado.",
  };
}

export async function resolveBatch(
  api: API,
  b: Batch,
  history: Batch[],
  options: ResolveBatchOptions = {},
) {
  const concurrency = options.concurrency ?? inspectConcurrency;
  let cachedBase: Promise<string> | undefined;
  const getBase =
    options.base ??
    (() => {
      if (!cachedBase) {
        cachedBase = (async () => {
          try {
            return (await api("branches/develop")).commit.sha;
          } catch (error) {
            cachedBase = undefined;
            throw error;
          }
        })();
      }
      return cachedBase;
    });
  // Newest batch wins per source, even when only one sibling has advanced.
  const newer = history.slice(
    0,
    history.findIndex((x) => x.id === b.id),
  );
  const ready = await integrationReady(
    api,
    b,
    b.previous_pr ? history.find((x) => x.repo === b.repo && x.pr === b.previous_pr) : undefined,
  );
  return mapWithConcurrency(b.items, concurrency, async ({ pr }) => {
    const previous = b.recovery?.find((x) => x.pr === pr);
    const head = options.changedHeads?.get(pr);
    const observed =
      previous?.status === "observing" && head && ready ? { previous, head } : undefined;
    if (
      previous &&
      !observed &&
      ["sent", "skipped", "observing", "discarded"].includes(previous.status)
    )
      return previous;
    const next = newer.find((x) => x.repo === b.repo && x.items.some((i) => i.pr === pr));
    if (next)
      return {
        pr,
        status: "skipped" as const,
        reason: "Ya existe un intento posterior.",
        next: next.id,
      };
    if (failedOriginal(b))
      return ready
        ? {
            pr,
            status: "skipped" as const,
            reason: "Nuevo commit del PR original. Requiere revisión y CI propios.",
          }
        : {
            pr,
            status: "waiting" as const,
            reason: "Falló el CI. Se espera una revisión nueva del PR original.",
          };
    if (!ready)
      return {
        pr,
        status: "waiting" as const,
        reason: "La integración original no se puede reemplazar.",
      };
    return assess(api, b, history, pr, getBase, observed);
  });
}
