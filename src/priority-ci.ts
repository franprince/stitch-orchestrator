import { matchesRunPR } from "./ci-config";
import { mapWithConcurrency } from "./concurrency";
import type { Dependency } from "./dependency-review";
import { priorityActions } from "./github";
import { ownRepo } from "./loop-api";
import { managedJobs, managedWorkflow } from "./managed-ci";
import { orchestratorJobs } from "./orchestrator-ci";
import { resolveCI } from "./project-profiles";
import { fullName } from "./queue";
import { oid } from "./review-patch";

type Env = Record<string, string | undefined>;
type Actions = ReturnType<typeof priorityActions>;

function requiredJobs(repo: string, managed: boolean, env: Env) {
  const required = new Map<string, readonly string[]>();
  if (repo === ownRepo) {
    for (const [file, name] of orchestratorJobs) required.set(".github/workflows/" + file, [name]);
  } else {
    const policy = resolveCI(repo, env);
    if (policy.explicit && !policy.jobsConfigured) return null;
    if (policy.jobsConfigured) {
      const path = ".github/workflows/" + policy.workflow;
      required.set(path, policy.jobs);
    }
    if (managed) {
      required.set(managedWorkflow, [
        ...new Set([...managedJobs, ...(required.get(managedWorkflow) ?? [])]),
      ]);
    }
  }
  return required;
}

type Requirements = ReadonlyMap<string, readonly string[]>;
export type RollupPolicy =
  | { kind: "unavailable" }
  | { kind: "unconfigured" }
  | { kind: "configured"; required: Requirements };

export function rollupJobs(repo: string, managed = false, env: Env = {}): RollupPolicy {
  try {
    const required = requiredJobs(repo, managed, env);
    if (!required) return { kind: "unavailable" };
    return required.size ? { kind: "configured", required } : { kind: "unconfigured" };
  } catch {
    // Invalid CI settings must not prevent inventory synchronization.
    return { kind: "unavailable" };
  }
}

type Job = { path: string | undefined; name: string; conclusion: string | null };

// GraphQL and Actions supply different metadata, but the same workflow/job
// pair must succeed in both. A same-named check elsewhere cannot fill a gap.
function passingJobs(jobs: Job[], required: Requirements) {
  const passed = new Map<string | undefined, Set<string>>();
  for (const { path, name, conclusion } of jobs) {
    if (typeof name !== "string" || !name) return false;
    if (conclusion === "skipped" && !(path && required.get(path)?.includes(name))) continue;
    if (conclusion !== "success" || name === "Await integration") return false;
    const names = passed.get(path) ?? new Set<string>();
    names.add(name);
    passed.set(path, names);
  }
  for (const [path, names] of required) {
    if (!names.every((name) => passed.get(path)?.has(name))) return false;
  }
  return passed.size > 0;
}

type Rollup = {
  state: string;
  contexts?: {
    totalCount: number;
    nodes: (
      | {
          __typename: "CheckRun";
          name: string;
          status: string;
          conclusion: string | null;
          checkSuite?: {
            workflowRun?: { event: string; file?: { path: string } | null } | null;
          } | null;
        }
      | { __typename: "StatusContext"; state: string }
    )[];
  };
};

export function successfulRollup(rollup: Rollup | null | undefined, policy: RollupPolicy) {
  if (policy.kind === "unavailable" || rollup?.state !== "SUCCESS") return false;
  const contexts = rollup.contexts;
  const nodes = contexts?.nodes;
  if (!Array.isArray(nodes) || !nodes.length || nodes.length !== contexts?.totalCount) return false;
  const jobs: Job[] = [];
  for (const node of nodes) {
    if (node?.__typename === "StatusContext") {
      if (node.state !== "SUCCESS") return false;
      continue;
    }
    if (
      node?.__typename !== "CheckRun" ||
      node.status !== "COMPLETED" ||
      typeof node.conclusion !== "string"
    )
      return false;
    const run = node.checkSuite?.workflowRun;
    jobs.push({
      path: run?.event === "pull_request" ? run.file?.path : undefined,
      name: node.name,
      conclusion: node.conclusion.toLowerCase(),
    });
  }
  // A legacy status alone can signal CI only on a status-only project.
  if (!jobs.length) return policy.kind === "unconfigured";
  return passingJobs(jobs, policy.kind === "configured" ? policy.required : new Map());
}

// This is a ranking hint only. In particular, it cannot authorize a merge,
// start a PC check, or substitute for the integration branch's own CI.
export async function successfulActions(
  actions: Actions,
  target: Dependency,
  managed: boolean,
  env: Env,
) {
  const { repo, pr, head, branch, base } = target;
  const required = requiredJobs(repo, managed, env);
  // Runs alone cannot tell us which workflows or jobs failed to start.
  if (!required?.size) return false;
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
  for (const path of required.keys()) if (!latest.has(path)) return false;
  const results: Job[] = [];
  for (const run of runs) {
    if (latest.get(run.path) !== run.id) continue;
    if (
      run.status !== "completed" ||
      (run.conclusion !== "success" &&
        !(run.conclusion === "skipped" && !required.has(run.path))) ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 ||
      !matchesRunPR(run, pr, base, head)
    )
      return false;
    const response = await actions.jobs(run.id);
    const jobs = response?.jobs;
    if (!Array.isArray(jobs) || !jobs.length || jobs.length !== response.total_count) return false;
    for (const job of jobs) {
      if (
        job?.run_id !== run.id ||
        job.run_attempt !== run.run_attempt ||
        job.head_sha !== head ||
        job.status !== "completed" ||
        (run.conclusion === "skipped" && job.conclusion !== "skipped")
      )
        return false;
      results.push({ path: run.path, name: job.name, conclusion: job.conclusion });
    }
  }
  return passingJobs(results, required);
}

const concurrency = 3;

export class ActionsPriority {
  private readonly after = new Map<string, number>();

  async hints({
    repo,
    targets,
    managed,
    request,
    stopped,
    env,
    signal = AbortSignal.timeout(6000),
  }: {
    repo: string;
    targets: Dependency[];
    managed: boolean;
    request: typeof fetch;
    stopped: () => boolean;
    env: Env;
    signal?: AbortSignal;
  }) {
    const green = new Map<number, string>();
    const cursor = this.after.get(repo) ?? 0;
    // GitHub returns recently edited PRs first. Use stable PR numbers for
    // coverage, independently of the order Loop uses to select its turn.
    const ordered = targets
      .filter((t) => oid.test(t.base) && oid.test(t.head))
      .sort((a, b) => a.pr - b.pr);
    const next = ordered.findIndex((t) => t.pr > cursor);
    const start = Math.max(0, next);
    const queue = ordered.slice(start).concat(ordered.slice(0, start));
    const done = () => signal.aborted || stopped();
    await mapWithConcurrency(
      queue,
      concurrency,
      async (target) => {
        try {
          const actions = priorityActions(repo, request, signal, env);
          if (await successfulActions(actions, target, managed, env))
            green.set(target.pr, target.head);
        } catch {
          // Optional evidence must never prevent a complete inventory sync.
        }
      },
      done,
    );
    // Only the first group had the full time budget. Give the next group
    // first access even if some of its requests started just before timeout.
    if (signal.aborted && queue.length > concurrency)
      this.after.set(repo, queue[concurrency - 1].pr);
    else this.after.delete(repo);
    return green;
  }
}
