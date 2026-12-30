import type { Resolution } from "../auto-recovery";
import type { API } from "../github";
import type { Batch } from "../worker";
import { primaryTier } from "./review-model";
import { blockedReview, remoteReviewFailed, remoteReviewTimeout } from "./review-report";
export const reviewWait = "Astra limitó la revisión. Se reintentará cuando haya cupo.";

// A retryAt is written only after a confirmed refusal. Never release a
// project while a mention, validation or integration may still be running.
export function throttledReviews(b: Batch) {
  if (
    b.manual ||
    b.items.some((i) => i.queuedReview?.manual) ||
    b.cloud?.phase !== "review" ||
    b.cloud.jobs.length !== b.items.length ||
    !b.primaryReviews ||
    b.session ||
    b.pr ||
    b.direct ||
    b.previous_pr ||
    b.head ||
    b.reviewVerdict ||
    b.reviewFix ||
    b.scopeRepair ||
    b.astra ||
    b.sourceFailures?.length ||
    b.reason ||
    b.localDispatchPending ||
    b.dispatchRejected
  )
    return;
  const refused = new Map<number, { retryAt: number; tier: ReturnType<typeof primaryTier> }>();
  for (const { pr, head_sha } of b.items) {
    const job = b.cloud.jobs.find((j) => j.pr === pr && j.head_sha === head_sha);
    if (!job) return;
    const vote = b.primaryReviews.find((v) => v.pr === pr && v.head_sha === head_sha);
    if (vote) {
      if (vote.verdict !== "ok" || !job.primary || vote.sha256 !== job.sha256) return;
      continue;
    }
    if (
      job.reviewer !== "astra" ||
      !job.retryAt ||
      job.retryAt < 0 ||
      !Number.isSafeInteger(job.retryAt) ||
      job.primary ||
      job.task ||
      job.commentId ||
      job.validating
    )
      return;
    refused.set(pr, { retryAt: job.retryAt, tier: primaryTier(job.reasons) });
  }
  if (refused.size) return refused;
}

export function deferredReviews(b: Batch) {
  if (
    b.message === reviewWait ||
    b.message === remoteReviewTimeout ||
    b.message === remoteReviewFailed
  )
    return throttledReviews(b);
}

// Isolation and escalation add nothing if Opus already blocked this PR
// alone against the same base. A manual request can still retry it.
export async function unchangedReviewBlock(
  api: API,
  b: Batch,
  sha: string,
  base?: string | (() => Promise<string>),
): Promise<Resolution | undefined> {
  if (
    b.message === blockedReview &&
    b.review?.model === "opus" &&
    b.items.length === 1 &&
    b.items[0].head_sha === sha &&
    b.base_sha ===
      (typeof base === "function"
        ? await base()
        : (base ?? (await api("branches/develop")).commit.sha))
  )
    return {
      pr: b.items[0].pr,
      sha,
      status: "waiting",
      reason:
        "Opus ya bloqueó este PR por separado. Se espera un cambio en el PR o en develop, o una revisión manual.",
    };
}
