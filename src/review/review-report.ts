import type { BatchReasonCode } from "../reasons";
import type { Batch } from "../worker";
import {
  classifyReview,
  defaults,
  exceedsGroupSize,
  type ReviewInput,
  sizeReasons,
  thresholds,
} from "./review-model";

export const blockedReview = "Claude bloqueó el lote durante la revisión.";
export const manualReasonCodes = new Set<BatchReasonCode>([
  "inspection_required",
  "backend_inspection_required",
  "recovery_inputs_changed",
]);
export const operatorObservation = "En observación hasta que lo retomes desde el panel.";
export const remoteReviewFailed = "No se pudo verificar la revisión remota. Revisar manualmente.";
export const remoteReviewTimeout =
  "Sin veredicto remoto verificable después de una hora. Revisar manualmente.";
export const mismatchedSession = "La sesión de Claude no coincide.";
export const rejectionLabel = (label: { name: string }) =>
  /^(rejected|rechazado|stitch:rejected)$/i.test(label.name);

export const holdLabel = (label: { name: string }) =>
  rejectionLabel(label) ||
  /^(?:do[- ]not[- ]merge|hold|blocked|wip|ignore|invalid)$/i.test(label.name);

// Classify just this revision. Its partner and a CI retry can change the
// routine for the batch, but neither changes this PR's complexity.
export function classifyPR(item: ReviewInput, selector = defaults) {
  if (!Number.isSafeInteger(item.lines) || item.lines! < 0) return;
  const { reasons, lines, files } = classifyReview([item], 1, selector);
  return classification(lines, files, reasons, selector);
}

function classification(lines: number, files: number, reasons: string[], selector = defaults) {
  const level = reasons.includes("backend") ? "backend" : reasons.length ? "complex" : "standard";
  return {
    level,
    reasons,
    lines,
    files,
    thresholds: thresholds(selector),
    ...(exceedsGroupSize(files, lines) && { individual: true }),
  };
}

// Reapply the current size limits without retaining the GitHub file list.
export function preliminaryWith(item: ReturnType<typeof classifyPR>, selector = defaults) {
  if (!item || item.files === undefined) return item;
  const reasons = item.reasons.filter((r) => r !== "many-files" && r !== "large-diff");
  reasons.push(...sizeReasons(item.lines, item.files, selector));
  return classification(item.lines, item.files, reasons, selector);
}

// Old batches predate the structured verdict. An accepted result SHA or
// verified recovery is evidence of OK. A hold by itself says nothing about it.
export function reviewVerdict(batch: Batch) {
  if (batch.scopeRepair) return batch.state === "awaiting" ? "pending" : "manual";
  if (batch.astra?.interrupted) return "manual";
  if (batch.reviewVerdict) return batch.reviewVerdict;
  if (batch.primaryReviews?.some((r) => r.verdict === "manual")) return "manual";
  if (batch.reason?.code === "review_blocked") return "blocked";
  if (!batch.reason && batch.message === blockedReview) return "blocked";
  if (batch.head || (batch.state === "requeued" && !batch.timeoutRetry)) return "ok";
  if (batch.state === "awaiting") return "pending";
  return "unknown";
}
