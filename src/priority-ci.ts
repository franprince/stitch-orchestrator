import { ciRequirements, matchesRunPR } from "./ci-config";
import { mapWithConcurrency } from "./concurrency";
import type { Dependency } from "./dependency-review";
import { priorityActions } from "./github";
import { ownRepo } from "./loop-api";
import { managedJobs, managedWorkflow } from "./managed-ci";
import { orchestratorJobs } from "./orchestrator-ci";
import { fullName } from "./queue";
import { oid } from "./review-patch";

type Actions = ReturnType<typeof priorityActions>;

// This is a ranking hint only. In particular, it cannot authorize a merge,
// start a PC check, or substitute for the integration branch's own CI.
export async function successfulActions(actions: Actions, target: Dependency, managed: boolean) {
  const { repo, pr, head, branch, base } = target;
  const result = await actions.runs(head);
  const runs = result?.workflow_runs;
  if (!Array.isArray(runs) || !runs.length || runs.length !== result.total_count) return false;
  const latest = new Map<string, number>();
  for (const run of runs) {
    if (
      !Number.isSafeInteger(run?.id) ||
      run.id < 1 ||
      typeof run.path !== "string" ||
      !run.path ||
      run.head_sha !== head ||
      run.head_branch !== branch ||
      run.event !== "pull_request" ||
      run.head_repository?.full_name !== fullName(repo)
    )
      return false;
    latest.set(run.path, Math.max(run.id, latest.get(run.path) ?? 0));
  }
  const required = new Map<string, readonly string[]>();
  if (repo === ownRepo) {
    for (const [file, name] of orchestratorJobs) required.set(".github/workflows/" + file, [name]);
  } else {
    const policy = ciRequirements(repo);
    if (policy) {
      const path = ".github/workflows/" + policy.workflow;
      if (!policy.inferred || latest.has(path)) required.set(path, policy.jobs);
    }
    if (managed || latest.has(managedWorkflow)) {
      required.set(managedWorkflow, [
        ...new Set([...managedJobs, ...(required.get(managedWorkflow) ?? [])]),
      ]);
    }
  }
  for (const path of required.keys()) if (!latest.has(path)) return false;
  for (const run of runs) {
    if (latest.get(run.path) !== run.id) continue;
    if (
      run.status !== "completed" ||
      run.conclusion !== "success" ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 ||
      !matchesRunPR(run, pr, base, head)
    )
      return false;
    const response = await actions.jobs(run.id);
    const jobs = response?.jobs;
    if (!Array.isArray(jobs) || !jobs.length || jobs.length !== response.total_count) return false;
    const passed = new Set<string>();
    for (const job of jobs) {
      if (
        job?.run_id !== run.id ||
        job.run_attempt !== run.run_attempt ||
        job.head_sha !== head ||
        job.status !== "completed" ||
        typeof job.name !== "string" ||
        !job.name
      )
        return false;
      if (job.conclusion === "skipped" && !required.get(run.path)?.includes(job.name)) continue;
      if (job.conclusion !== "success" || job.name === "Await integration") return false;
      passed.add(job.name);
    }
    if (!passed.size || required.get(run.path)?.some((name) => !passed.has(name))) return false;
  }
  return true;
}

export async function actionsHints(
  repo: string,
  targets: Dependency[],
  managed: boolean,
  request: typeof fetch,
  stopped: () => boolean,
) {
  const green = new Map<number, string>();
  // One shared time budget across the entire project, including retries
  // during the GraphQL cooldown. A failed lookup clears only its own hint.
  const signal = AbortSignal.timeout(6000);
  const done = () => signal.aborted || stopped();
  if (!targets.length) return green;

  await mapWithConcurrency(
    targets,
    3,
    async (target) => {
      if (!oid.test(target.base) || !oid.test(target.head)) return;
      try {
        const actions = priorityActions(repo, request, signal);
        if (await successfulActions(actions, target, managed)) green.set(target.pr, target.head);
      } catch {
        // Optional evidence must never prevent a complete inventory sync.
      }
    },
    done,
  );
  return green;
}
