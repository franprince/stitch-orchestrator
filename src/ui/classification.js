function openPR(r) {
  return r.state === "OPEN" && !r.integrated;
}

function matchesRevision(item, sha) {
  return item.sha === sha || Boolean(item.finalSha && item.finalSha === sha);
}

function discardedSource(batch, pr) {
  return Boolean(batch?.recovery?.some((r) => r.pr === pr && r.status === "discarded"));
}

function canUnblock(r) {
  if (!openPR(r)) return false;
  // A conflict needs a new head before a review can address the right diff.
  if (r.conflict) {
    return ["ready", "error", "preparing", "proposed"].includes(r.conflictFix?.result ?? "");
  }
  if (r.reviewAction?.kind === "codex") return r.reviewAction.status === "ready";
  if (r.resolution?.status === "manual") {
    return !r.resolution.stopped && !r.resolution.astra;
  }
  return r.resolution?.status === "blocked" && !r.resolution.stopped;
}

function prStateCode(r) {
  if (r.integrated) return "merged";
  if (r.state !== "OPEN") return "closed";
  if (r.conflict) return "conflict";
  return r.draft ? "draft" : "open";
}

function fixingCI(b) {
  return (
    b?.state === "awaiting" &&
    Boolean(b.previous_pr || b.review?.reasons.includes("source-ci-failure"))
  );
}

function hasCodex(item) {
  return Boolean(item?.codexReview || item?.reviewAction?.status === "sent");
}

function repoOutsideWorker(enabledRepos, repo) {
  if (!repo || !enabledRepos) return false;
  return typeof enabledRepos.has === "function"
    ? !enabledRepos.has(repo)
    : !enabledRepos.includes(repo);
}

function classifyVerdict(b, item, enabledRepos, validKeys) {
  if (b?.astra === "manual") return "manual";
  if (!b && item?.codexReview === "RUNNING") return "pending";
  if (
    !b &&
    repoOutsideWorker(enabledRepos, item?.repo) &&
    (item.codexReview === "CLEAN" || item.codexReview === "APPROVED")
  )
    return "ok";
  if (fixingCI(b)) return "fixing";
  if (
    b?.state === "retryQueued" ||
    b?.reason?.code === "ci_failed_twice" ||
    b?.message === "CI failed twice" ||
    b?.message?.startsWith("CI failed twice · ")
  )
    return "failed";
  const key =
    (b?.cli || b?.cloud) && item
      ? item.primary?.verdict || (b.state === "awaiting" ? "pending" : "unknown")
      : b?.verdict || "unknown";
  return validKeys ? (Object.hasOwn(validKeys, key) ? key : "unknown") : key;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    openPR,
    matchesRevision,
    discardedSource,
    canUnblock,
    prStateCode,
    fixingCI,
    hasCodex,
    verdictKey: classifyVerdict,
  };
}
