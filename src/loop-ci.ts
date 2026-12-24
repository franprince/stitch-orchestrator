import {
  checks,
  coversWorkflowCatalog,
  isCompleteList,
  latestPRRuns,
  prRunsPath,
  runJobsPath,
  workflows,
} from "./ci-config";
import { dependencyCI } from "./dependency-ci";
import { GitHubError, type LoopPullAPI } from "./github";
import { type loopFallback, managedWorkflow } from "./managed-ci";
import { oid } from "./review-patch";

const denied = Symbol("missing permission");
const restricted = (permission: string) => (error: unknown) => {
  if (
    error instanceof GitHubError &&
    error.status === 403 &&
    error.acceptedPermissions === permission
  )
    return denied;
  return undefined;
};

// Imports do not necessarily have a declared workflow. A missing run is
// never proof of absent CI. Require complete lists and a clean GitHub gate.
export async function loopCI(
  api: LoopPullAPI,
  repo: string,
  num: number,
  head: string,
  base: string,
  branch: string,
  fallback?: ReturnType<typeof loopFallback>,
) {
  if (!oid.test(base) || !oid.test(head)) return "blocked";
  const [catalog, runs, checksForHead, statuses] = await Promise.all([
    api("actions/workflows?per_page=100"),
    api(prRunsPath(head)),
    api("commits/" + head + "/check-runs?per_page=100").catch(restricted("checks=read")),
    api("commits/" + head + "/statuses?per_page=100").catch(restricted("statuses=read")),
  ]);
  if (
    !isCompleteList(catalog?.workflows, catalog?.total_count) ||
    !isCompleteList(runs?.workflow_runs, runs?.total_count)
  )
    return "blocked";
  // Imported Loop PRs use the same deployment-independent, pinned workflow.
  // Keep other projects on their own checks and require a clean rollup too.
  if (
    fallback &&
    branch.startsWith("stitch/") &&
    catalog.workflows.some((flow: { path: string }) => flow.path === managedWorkflow)
  ) {
    const gate = await dependencyCI(api, { repo, pr: num, head, base, branch }, fallback.previous);
    fallback.save(gate.state === "waiting" ? gate.pc : undefined);
    if (gate.state === "failed") return "failed";
    if (gate.state !== "passed") return "blocked";
    return (await api.confirmGreen?.(base, branch)) ? "passed" : "blocked";
  }
  // A fine-grained token can read the PR rollup but lack one or both
  // REST scopes. Never contradict available evidence or infer a pass.
  if (checksForHead === denied || statuses === denied) {
    if (
      workflows[repo] ||
      catalog.total_count ||
      runs.total_count ||
      (checksForHead !== denied &&
        (!isCompleteList(checksForHead?.check_runs, checksForHead?.total_count) ||
          checksForHead.total_count)) ||
      (statuses !== denied && (!Array.isArray(statuses) || statuses.length))
    )
      return "blocked";
    return (await api.confirmNoChecks?.(base, branch)) ? "absent" : "blocked";
  }
  if (
    !isCompleteList(checksForHead?.check_runs, checksForHead?.total_count) ||
    !Array.isArray(statuses) ||
    statuses.length >= 100
  )
    return "blocked";
  const legacy = new Set<string>();
  for (const status of statuses) {
    if (!status?.context) return "blocked";
    if (legacy.has(status.context)) continue;
    legacy.add(status.context);
    if (status.state !== "success") return "blocked";
  }
  let failedCheck = false;
  for (const check of checksForHead.check_runs) {
    if (check?.head_sha !== head || check.status !== "completed") return "blocked";
    if (check.conclusion === "failure") failedCheck = true;
    else if (check.conclusion !== "success") return "blocked";
  }
  if (!runs.total_count) {
    return !catalog.total_count &&
      !checksForHead.total_count &&
      !statuses.length &&
      !workflows[repo]
      ? "absent"
      : "blocked";
  }
  const match = { repo, head, branch, pr: num, base, matchPR: true };
  const latest = latestPRRuns(runs.workflow_runs, match);
  if (!latest || !(await coversWorkflowCatalog(api, catalog.workflows, latest, base)))
    return "blocked";
  const expected = workflows[repo] && ".github/workflows/" + workflows[repo];
  if (expected && !latest.has(expected)) return "blocked";
  for (const run of runs.workflow_runs) {
    if (latest.get(run.path) !== run.id) continue;
    if (run.status !== "completed" || !["success", "failure"].includes(run.conclusion))
      return "blocked";
    const result = await api(runJobsPath(run.id));
    if (!isCompleteList(result?.jobs, result?.total_count, { nonEmpty: true })) return "blocked";
    const names = new Set<string>();
    for (const job of result.jobs) {
      if (
        job?.run_id !== run.id ||
        job.head_sha !== head ||
        job.status !== "completed" ||
        !["success", "failure"].includes(job.conclusion) ||
        !job.name ||
        job.name === "Await integration"
      )
        return "blocked";
      if (job.conclusion === "failure") return run.conclusion === "failure" ? "failed" : "blocked";
      names.add(job.name);
    }
    if (run.conclusion !== "success") return "blocked";
    if (run.path === expected && checks[repo]?.some((name) => !names.has(name))) return "blocked";
  }
  return failedCheck ? "blocked" : "passed";
}
