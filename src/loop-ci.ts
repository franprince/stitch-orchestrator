import {
  ciRequirements,
  matchesRunPR,
  prRunsPath,
  runJobsPath,
  unrelatedWorkflow,
} from "./ci-config";
import { mapWithConcurrency } from "./concurrency";
import { dependencyCI, installationFailure } from "./dependency-ci";
import { GitHubError, type LoopPullAPI } from "./github";
import { type loopFallback, managedWorkflow, trustedCI } from "./managed-ci";
import { fullName } from "./queue";
import { oid } from "./review-patch";

const denied = Symbol("missing permission");
const ciReadConcurrency = 8;
const restricted = (permission: string) => (error: unknown) => {
  if (
    error instanceof GitHubError &&
    error.status === 403 &&
    error.acceptedPermissions === permission
  )
    return denied;
  return undefined;
};

type VisibleCheck = { id: number; head_sha: string; status: string; conclusion: string };
function hostedChecks(
  checks: { total_count: number; check_runs: VisibleCheck[] } | typeof denied,
  head: string,
  job: number,
) {
  if (checks === denied) return true;
  const entries = checks?.check_runs;
  if (!Array.isArray(entries) || checks.total_count !== entries.length) return false;
  const seen = new Set<number>();
  for (const check of entries) {
    if (
      !Number.isSafeInteger(check?.id) ||
      check.id <= 0 ||
      seen.has(check.id) ||
      check.head_sha !== head ||
      check.status !== "completed" ||
      check.conclusion !== "success"
    )
      return false;
    seen.add(check.id);
  }
  return seen.has(job);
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
  fallback?: ReturnType<typeof loopFallback> & { onPCWait?: () => void; onPending?: () => void },
  requireReplacement = false,
  env?: Record<string, string | undefined>,
) {
  if (!oid.test(base) || !oid.test(head)) return "blocked";
  const policy = ciRequirements(repo, env);
  const [catalog, runs, checksForHead, statuses] = await Promise.all([
    api("actions/workflows?per_page=100"),
    api(prRunsPath(head)),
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
  // Only live work keeps an individual selection. Skipped or missing
  // checks still block the merge but let another source have a turn.
  const pending = (status: string) =>
    ["in_progress", "queued", "pending", "requested", "waiting"].includes(status);
  if (
    Array.isArray(checksForHead?.check_runs) &&
    checksForHead.check_runs.some(
      (check: { head_sha: string; status: string }) =>
        check?.head_sha === head && pending(check.status),
    )
  )
    fallback?.onPending?.();
  // Observe each workflow before any failed status or missing permission
  // can stop the merge check. Never grant a pass from partial run evidence.
  const latest = new Map<string, { id: number; status: string }>();
  let invalidRun = false;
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
    ) {
      invalidRun = true;
      continue;
    }
    if (run.id > (latest.get(run.path)?.id ?? 0)) latest.set(run.path, run);
  }
  const current = [...latest.values()];
  if (current.some((run) => pending(run.status))) fallback?.onPending?.();
  fallback?.observe(current.some((run) => run.status === "in_progress"));
  // The newest status per context wins, including on managed/private PRs.
  // Check activity before any workflow can short-circuit the decision.
  let statusBlocked = false;
  if (Array.isArray(statuses)) {
    const legacy = new Map<string, string>();
    for (const status of statuses) {
      if (!status?.context) return "blocked";
      if (!legacy.has(status.context)) legacy.set(status.context, status.state);
    }
    const states = [...legacy.values()];
    if (states.includes("pending")) fallback?.onPending?.();
    statusBlocked = states.some((state) => state !== "success");
  }
  // Imported Loop PRs use the same deployment-independent, pinned workflow.
  // Keep other projects on their own checks and require a clean rollup too.
  if (
    fallback &&
    branch.startsWith("stitch/") &&
    (catalog.workflows.some((flow: { path: string }) => flow.path === managedWorkflow) ||
      runs.workflow_runs.some((run: any) => run.head_repository?.private === true))
  ) {
    // A sibling merge can leave only runs on the old base. Ask for a
    // hosted check first. Never use that result or refusal on this base.
    const latestId = runs.workflow_runs.reduce(
      (id: number, r: { id: number }) => Math.max(id, r.id),
      0,
    );
    const last = runs.workflow_runs.find((r: { id: number }) => r.id === latestId);
    if (statusBlocked) return "blocked";
    if (
      last?.path === managedWorkflow &&
      last.event === "pull_request" &&
      last.status === "completed" &&
      last.head_sha === head &&
      last.head_branch === branch &&
      last.head_repository?.private === true &&
      last.head_repository.full_name === fullName(repo) &&
      last.pull_requests?.length === 1 &&
      oid.test(last.pull_requests[0]?.base?.sha) &&
      last.pull_requests[0].base.sha !== base &&
      matchesRunPR(last, num, last.pull_requests[0].base.sha, head) &&
      (await trustedCI(api, base, head))
    ) {
      fallback.confirm({ refresh: latestId });
      fallback.onPending?.();
      return "blocked";
    }
    const gate = await dependencyCI(
      api,
      { repo, pr: num, head, base, branch },
      fallback.previous,
      [],
      policy,
    );
    if (
      gate.state === "failed" &&
      gate.thermal &&
      fallback.previous &&
      last?.id === gate.thermal.run &&
      last.run_attempt === 1
    ) {
      const inspection = { ...fallback.previous, thermal: gate.thermal };
      if (!fallback.declined(inspection)) {
        fallback.save(inspection);
        fallback.onPending?.();
        return "blocked";
      }
    }
    fallback.save(gate.state === "waiting" ? gate.pc : undefined);
    if (gate.state === "waiting" && gate.pc) fallback.onPending?.();
    if (
      gate.state === "waiting" &&
      gate.pc &&
      last?.path === managedWorkflow &&
      matchesRunPR(last, num, base, head) &&
      last.head_branch === branch &&
      ((last.status === "completed" && last.id === gate.pc.run && last.conclusion === "failure") ||
        (last.status === "queued" && last.id >= gate.pc.run) ||
        (last.status === "pending" && last.id === gate.pc.run && gate.pendingJobVerified))
    )
      fallback.onPCWait?.();
    if (gate.state === "failed") return installationFailure(gate) ? "installation" : "failed";
    if (gate.state !== "passed") return "blocked";
    // A green rollup alone cannot authorize a thermal replacement.
    const thermal = gate.replacement && fallback.previous?.thermal?.run === gate.replacement.run;
    if (!thermal && !requireReplacement) {
      let restrictedRollup = false;
      if (
        await api.confirmGreen?.(base, branch, () => {
          restrictedRollup = true;
        })
      )
        return "passed";
      // The PC can read the independent checks hidden from a fine-grained
      // token. Only request confirmation of the exact verified hosted job.
      if (
        restrictedRollup &&
        gate.hosted &&
        // A previous base can have runs for the same head. dependencyCI
        // already checked the newest run of each workflow against this base.
        gate.hosted.run === latest.get(managedWorkflow)?.id &&
        (checksForHead === denied || statuses === denied) &&
        (statuses === denied || (Array.isArray(statuses) && statuses.length < 100)) &&
        hostedChecks(checksForHead, head, gate.hosted.job)
      ) {
        if (fallback.confirm({ hosted: true, ...gate.hosted })) return "passed";
      }
    }
    if (
      gate.replacement &&
      fallback.previous &&
      fallback.confirm({ original: fallback.previous, ...gate.replacement })
    )
      return "passed";
    return "blocked";
  }
  if (invalidRun || statusBlocked || requireReplacement) return "blocked";
  // A fine-grained token can read the PR rollup but lack one or both
  // REST scopes. Never contradict available evidence or infer a pass.
  if (checksForHead === denied || statuses === denied) {
    if (
      policy ||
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
  let failedCheck = false;
  for (const check of checksForHead.check_runs) {
    if (check?.head_sha !== head || check.status !== "completed") return "blocked";
    if (check.conclusion === "failure") failedCheck = true;
    else if (check.conclusion !== "success") return "blocked";
  }
  if (!runs.total_count) {
    return !catalog.total_count && !checksForHead.total_count && !statuses.length && !policy
      ? "absent"
      : "blocked";
  }
  const missingFlows: string[] = [];
  for (const flow of catalog.workflows) {
    if (typeof flow?.path !== "string") return "blocked";
    if (!latest.has(flow.path)) missingFlows.push(flow.path);
  }
  const expected = policy && ".github/workflows/" + policy.workflow;
  if (expected && !latest.has(expected)) return "blocked";
  const latestRuns: Array<{ id: number; path: string; status: string; conclusion: string }> = [];
  const jobRuns: Array<{ id: number; path: string; status: string; conclusion: string }> = [];
  for (const run of runs.workflow_runs) {
    if (latest.get(run.path)?.id !== run.id) continue;
    latestRuns.push(run);
    if (run.status !== "completed" || !["success", "failure"].includes(run.conclusion)) break;
    jobRuns.push(run);
  }
  if (!jobRuns.length) return "blocked";
  const tasks: Array<() => Promise<unknown>> = [
    ...missingFlows.map((path) => () => unrelatedWorkflow(api, path, base)),
    ...jobRuns.map((run) => () => api(runJobsPath(run.id))),
  ];
  const results = await mapWithConcurrency(tasks, ciReadConcurrency, (task) =>
    Promise.resolve()
      .then(task)
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
  );
  for (let i = 0; i < missingFlows.length; i++) {
    const settled = results[i];
    if (!settled.ok) throw settled.error;
    if (!settled.value) return "blocked";
  }
  for (let i = 0; i < latestRuns.length; i++) {
    const run = latestRuns[i];
    if (run.status !== "completed" || !["success", "failure"].includes(run.conclusion))
      return "blocked";
    const settled = results[missingFlows.length + i];
    if (!settled.ok) throw settled.error;
    const result = settled.value as Awaited<ReturnType<LoopPullAPI>>;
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
    if (run.path === expected && policy?.jobs?.some((name) => !names.has(name))) return "blocked";
  }
  return failedCheck ? "blocked" : "passed";
}
