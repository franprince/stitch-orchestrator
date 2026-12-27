import { inspectConcurrency } from "./batch-limits";
import { changesRequested } from "./candidate";
import { interruptedAttempt, interruptedCI, isOpenDevelopPR, latestRun, matchesRunPR } from "./ci";
import { mapWithConcurrency } from "./concurrency";
import { type API, isGitHubRefusal } from "./github";
import { singlePRWorkflow } from "./onboard";
import { mergeTree, prepareLabel, requestCI } from "./original-pr";
import { approvedBatch, batchBranch, pcWait } from "./pc-ci";
import { fullName } from "./queue";
import { oid } from "./review-patch";
import { rejectionLabel } from "./review-report";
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
      "Missing Opus routine",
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
  if (!current()) return "stale";
  const latest = () =>
    latestRun({ repo: b.repo, sha: b.head, branch, pr: b.pr, start: b.started }, api);
  const path = "pulls/" + b.pr;
  const reviewPRs = [...new Set([...b.items.map((i) => i.pr), b.pr!])];
  const validRun = (r: any) =>
    Number.isSafeInteger(r?.id) &&
    r.id > (b.direct?.ci?.after ?? b.retryAfter ?? 0) &&
    r.status === "completed" &&
    (interruptedCI(r.conclusion) || (!automatic && r.conclusion === "failure")) &&
    r.head_repository?.full_name === repo &&
    matchesRunPR(r, b.pr, b.base_sha, b.head);
  let stale = false;
  const [run, p] = await Promise.all([
    latest().then((r) => {
      if (!validRun(r)) stale = true;
      return r;
    }),
    api(path).then((pr) => {
      if (!candidate(pr)) stale = true;
      return pr;
    }),
    singlePRWorkflow(api, b.repo, b.base_sha).then((workflow) => {
      if (workflow !== "direct") stale = true;
      return workflow;
    }),
    mapWithConcurrency(
      reviewPRs,
      inspectConcurrency,
      async (pr) => {
        const blocked = await changesRequested(api, pr);
        if (blocked) stale = true;
        return blocked;
      },
      () => stale || !current(),
    ),
  ]);
  if (stale || !current()) return "stale";
  if (automatic || b.direct) {
    const [interruptedOk, treeOk] = await Promise.all([
      automatic ? interruptedAttempt(api, run) : true,
      b.direct ? mergeTree(api, p, b.base_sha).then((tree) => tree === b.direct!.tree) : true,
    ]);
    if (!interruptedOk || !treeOk || !current()) return "stale";
  }
  await prepareLabel(api, p);
  const [last, fresh, develop] = await Promise.all([latest(), api(path), api("branches/develop")]);
  if (
    last?.id !== run.id ||
    last.run_attempt !== run.run_attempt ||
    last.conclusion !== run.conclusion ||
    last.status !== "completed" ||
    last.head_repository?.full_name !== repo ||
    !matchesRunPR(last, b.pr, b.base_sha, b.head) ||
    !candidate(fresh) ||
    develop.commit.sha !== b.base_sha ||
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
