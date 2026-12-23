import { checks, matchesRunPR, workflows } from "./ci-config";
import { type API, GitHubError, type LoopPullAPI } from "./github";
import { fullName } from "./queue";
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

// A release or scheduled job need not run on a PR. Exempt a missing
// workflow only when its definition at the reviewed base proves that.
async function unrelatedWorkflow(api: API, path: string, base: string) {
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) return false;
  const file = await api("contents/" + path + "?ref=" + base);
  if (file?.encoding !== "base64" || !file.content || file.content.length > 256000) return false;
  const config: unknown = Bun.YAML.parse(Buffer.from(file.content, "base64").toString());
  if (!config || typeof config !== "object" || !("on" in config)) return false;
  const trigger = config.on;
  const events =
    typeof trigger === "string"
      ? [trigger]
      : Array.isArray(trigger)
        ? trigger
        : trigger && typeof trigger === "object"
          ? Object.keys(trigger)
          : [];
  const unrelated = new Set([
    "push",
    "workflow_dispatch",
    "workflow_call",
    "schedule",
    "release",
    "repository_dispatch",
  ]);
  return !!events.length && events.every((event) => unrelated.has(event));
}

// Imports do not necessarily have a declared workflow. A missing run is
// never proof of absent CI. Require complete lists and a clean GitHub gate.
export async function loopCI(
  api: LoopPullAPI,
  repo: string,
  num: number,
  head: string,
  base: string,
  branch: string,
) {
  if (!oid.test(base) || !oid.test(head)) return "blocked";
  const [catalog, runs, checksForHead, statuses] = await Promise.all([
    api("actions/workflows?per_page=100"),
    api("actions/runs?event=pull_request&head_sha=" + head + "&per_page=100"),
    api("commits/" + head + "/check-runs?per_page=100").catch(restricted("checks=read")),
    api("commits/" + head + "/statuses?per_page=100").catch(restricted("statuses=read")),
  ]);
  if (
    !Array.isArray(catalog?.workflows) ||
    catalog.total_count !== catalog.workflows.length ||
    !Array.isArray(runs?.workflow_runs) ||
    runs.total_count !== runs.workflow_runs.length
  )
    return "blocked";
  // A fine-grained token can read the PR rollup but lack one or both
  // REST scopes. Never contradict available evidence or infer a pass.
  if (checksForHead === denied || statuses === denied) {
    if (
      workflows[repo] ||
      catalog.total_count ||
      runs.total_count ||
      (checksForHead !== denied &&
        (!Array.isArray(checksForHead?.check_runs) ||
          checksForHead.total_count !== 0 ||
          checksForHead.check_runs.length)) ||
      (statuses !== denied && (!Array.isArray(statuses) || statuses.length))
    )
      return "blocked";
    return (await api.confirmNoChecks?.(base, branch)) ? "absent" : "blocked";
  }
  if (
    !Array.isArray(checksForHead?.check_runs) ||
    checksForHead.total_count !== checksForHead.check_runs.length ||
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
  const latest = new Map<string, number>();
  for (const run of runs.workflow_runs) {
    if (
      !Number.isSafeInteger(run?.id) ||
      run.id < 1 ||
      !run.path ||
      run.head_sha !== head ||
      run.head_branch !== branch ||
      run.event !== "pull_request" ||
      run.head_repository?.full_name !== fullName(repo) ||
      !matchesRunPR(run, num, base, head)
    )
      return "blocked";
    latest.set(run.path, Math.max(run.id, latest.get(run.path) ?? 0));
  }
  for (const flow of catalog.workflows) {
    if (
      typeof flow?.path !== "string" ||
      (!latest.has(flow.path) && !(await unrelatedWorkflow(api, flow.path, base)))
    )
      return "blocked";
  }
  const expected = workflows[repo] && ".github/workflows/" + workflows[repo];
  if (expected && !latest.has(expected)) return "blocked";
  for (const run of runs.workflow_runs) {
    if (latest.get(run.path) !== run.id) continue;
    if (run.status !== "completed" || !["success", "failure"].includes(run.conclusion))
      return "blocked";
    const result = await api("actions/runs/" + run.id + "/jobs?per_page=100");
    if (
      !Array.isArray(result?.jobs) ||
      !result.jobs.length ||
      result.jobs.length !== result.total_count
    )
      return "blocked";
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
