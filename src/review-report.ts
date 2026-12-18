import { classifyReview, type ReviewInput } from "./review-model";
import type { Batch } from "./worker";

export const blockedReview = "Claude bloqueó el lote durante la revisión.";
export const rejectionLabel = (label: { name: string }) =>
  /^(rejected|rechazado|stitch:rejected)$/i.test(label.name);

// Classify just this revision. Its partner and a CI retry can change the
// routine for the batch, but neither changes this PR's complexity.
export function classifyPR(item: ReviewInput) {
  if (!Number.isSafeInteger(item.lines) || item.lines! < 0) return;
  const { reasons, lines } = classifyReview([item], 1);
  const level = reasons.includes("backend")
    ? "backend"
    : reasons.length
      ? "complex"
      : "standard";
  return { level, reasons, lines };
}

// Old batches predate the structured verdict. An accepted result SHA or
// verified recovery is evidence of OK. A hold by itself says nothing about it.
export function reviewVerdict(batch: Batch) {
  if (batch.reviewVerdict) return batch.reviewVerdict;
  if (batch.primaryReviews?.some((r) => r.verdict === "manual"))
    return "manual";
  if (batch.reason?.code === "review_blocked") return "blocked";
  if (!batch.reason && batch.message === blockedReview) return "blocked";
  if (batch.head || batch.state === "requeued") return "ok";
  if (batch.state === "awaiting") return "pending";
  return "unknown";
}
