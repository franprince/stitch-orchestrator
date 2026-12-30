import { changesRequested } from "./candidate";
import { interruptedAttempt, interruptedCI, isOpenDevelopPR, latestRun, matchesRunPR } from "./ci";
import { type API, isGitHubRefusal } from "./github";
import { singlePRWorkflow } from "./onboard";
import { mergeTree, prepareLabel, requestCI } from "./original-pr";
import { approvedBatch, batchBranch, pcWait } from "./pc-ci";
import { fullName } from "./queue";
import { reviewMessages } from "./review/contract";
import { rejectionLabel } from "./review/review-report";
import { oid } from "./review-patch";
import type { Batch } from "./worker";

export const retryWait = "Reintento solicitado. Esperando una nueva ejecución de CI.";

// Both retry paths require an approved candidate. Neither
// selects a workflow, runner, Git ref or arbitrary pull request.
export function retryable(b: Batch) {
  const m = b.message ?? "";
  return (
    ["hold", "waiting"].includes(b.state) &&
    ([
      pcWait,
      "CI timeout",
      "Required CI unavailable",
      "External or infrastructure failure",
      reviewMessages.missingRepair,
      "CI failed twice",
    ].includes(m) ||
      m.startsWith("Required CI unavailable") ||
      m.startsWith("CI failed twice")) &&
    approvedBatch(b) &&
    oid.test(b.head) &&
    oid.test(b.base_sha) &&
    (!b.direct ||
      (!!b.direct.ci &&
        !b.direct.ci.pending &&
        b.items.length === 1 &&
        b.pr === b.items[0].pr &&
        b.direct.branch.startsWith("stitch/"))) &&
    !b.recovery?.some((r) => r.status !== "waiting")
  );
}

export async function retryRun(
  b: Batch,
  api: API,
  current: () => boolean,
  reserve: (after: number) => () => void,
  automatic = false,
) {
  const branch = batchBranch(b);
  const repo = fullName(b.repo);
  const candidate = (p: any) =>
    isOpenDevelopPR(p, repo, b.pr) &&
    p.mergeable === true &&
    !p.auto_merge &&
    !p.labels?.some(rejectionLabel) &&
    p.head.ref === branch &&
    p.head.sha === b.head &&
    p.base.repo?.full_name === repo &&
    p.base.sha === b.base_sha;
  const latest = () =>
    latestRun({ repo: b.repo, sha: b.head, branch, pr: b.pr, start: b.started }, api);
  const run = await latest();
  if (
    !Number.isSafeInteger(run?.id) ||
    run.id <= (b.direct?.ci?.after ?? b.retryAfter ?? 0) ||
    run.status !== "completed" ||
    (!interruptedCI(run.conclusion) && (automatic || run.conclusion !== "failure")) ||
    run.head_repository?.full_name !== repo ||
    !matchesRunPR(run, b.pr, b.base_sha, b.head) ||
    (automatic && !(await interruptedAttempt(api, run)))
  )
    return "stale";
  const path = "pulls/" + b.pr;
  const p = await api(path);
  if (
    !candidate(p) ||
    (b.direct && (await mergeTree(api, p, b.base_sha)) !== b.direct.tree) ||
    (await singlePRWorkflow(api, b.repo, b.base_sha)) !== "direct"
  )
    return "stale";
  for (const pr of new Set([...b.items.map((i) => i.pr), b.pr!])) {
    if (await changesRequested(api, pr)) return "stale";
  }
  if (!current()) return "stale";
  await prepareLabel(api, p);
  const last = await latest();
  if (
    last?.id !== run.id ||
    last.run_attempt !== run.run_attempt ||
    last.conclusion !== run.conclusion ||
    last.status !== "completed" ||
    last.head_repository?.full_name !== repo ||
    !matchesRunPR(last, b.pr, b.base_sha, b.head) ||
    !candidate(await api(path)) ||
    (await api("branches/develop")).commit.sha !== b.base_sha ||
    !current()
  )
    return "stale";
  // Record the cursor before POST. A lost reply must never replay the label
  // or let the previous run count toward a merge.
  const release = reserve(run.id);
  try {
    return (await requestCI(api, b.pr!)) ? "sent" : "unknown";
  } catch (error) {
    if (isGitHubRefusal(error)) {
      release();
      return "refused";
    }
    return "unknown";
  }
}
