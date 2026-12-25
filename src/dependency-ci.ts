import {
  checks,
  inferredCI,
  matchesRunPR,
  prRunsPath,
  runJobsPath,
  unrelatedWorkflow,
  workflows,
} from "./ci-config";
import { mapWithConcurrency } from "./concurrency";
import type { Dependency } from "./dependency-review";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import { managedJobs, managedWorkflow, trustedCI } from "./managed-ci";
import {
  createNativeCIMemo,
  definition,
  fetchRunJobs,
  nativeRequest,
  nativeResult,
  pushOnly,
} from "./native-ci";
import { orchestratorJobs } from "./orchestrator-ci";
import { type PCRequest, unstarted } from "./pc-ci";
import { builtins, fullName } from "./queue";

const ciReadConcurrency = 8;

export type PrefetchedCI = {
  runs?: any;
  catalog?: any;
};

export type FailedJob = {
  workflow: string;
  run: number;
  attempt: number;
  id: number;
  name: string;
  steps: { name: string; start: number; end: number }[];
};
export type RetryCursor = Pick<FailedJob, "workflow" | "run" | "attempt"> & { created: number };
type Gate =
  | {
      state: "passed" | "waiting" | "blocked";
      pc?: PCRequest;
      replacement?: { run: number; job: number };
    }
  | { state: "failed"; failures: FailedJob[] };
const blocked: Gate = { state: "blocked" };
// Only the latest run per workflow counts. A successful rollup can be
// entirely skipped. Require an actual execution pinned to this PR and base.
export async function dependencyCI(
  api: API,
  x: Dependency,
  previous?: PCRequest,
  floor: RetryCursor[] = [],
  prefetched?: PrefetchedCI,
): Promise<Gate> {
  const { repo, pr, head, base, branch } = x;
  const memo = createNativeCIMemo(ciReadConcurrency);
  const required = new Map<string, readonly string[]>();
  if (repo === ownRepo) {
    for (const [path, name] of orchestratorJobs) required.set(".github/workflows/" + path, [name]);
  } else if (workflows[repo]) required.set(".github/workflows/" + workflows[repo], checks[repo]);
  let replacement: { run: number; job: number } | undefined;
  const failures: FailedJob[] = [];
  const runs = prefetched?.runs !== undefined ? prefetched.runs : await api(prRunsPath(head));
  if (
    !Array.isArray(runs?.workflow_runs) ||
    !runs.total_count ||
    runs.total_count !== runs.workflow_runs.length
  )
    return blocked;
  const latest = new Map<string, number>();
  for (const r of runs.workflow_runs) {
    if (
      !Number.isSafeInteger(r?.id) ||
      r.id < 1 ||
      !r.path ||
      r.head_sha !== head ||
      r.head_branch !== branch ||
      r.event !== "pull_request" ||
      r.head_repository?.full_name !== fullName(repo)
    )
      return blocked;
    latest.set(r.path, Math.max(r.id, latest.get(r.path) ?? 0));
  }
  const managed = !Object.hasOwn(builtins, repo) && repo !== ownRepo && latest.has(managedWorkflow);
  if (managed && !(await trustedCI(api, base, head))) return blocked;
  if (inferredCI.has(repo) && !latest.has(".github/workflows/ci.yml")) required.clear();
  const custom = !managed && repo !== "asaichi-coffee";
  for (const path of required.keys()) if (!latest.has(path)) return blocked;
  for (const cursor of floor) {
    const id = latest.get(cursor.workflow) ?? 0;
    const sameRun =
      id === cursor.run &&
      runs.workflow_runs.some(
        (run: { id: number; run_attempt: number }) =>
          run.id === id && run.run_attempt > cursor.attempt,
      );
    if (id <= cursor.run && !sameRun)
      return Date.now() - cursor.created < 5 * 60_000 ? { state: "waiting" } : blocked;
  }
  if (
    !required.size ||
    managed ||
    (custom &&
      repo !== ownRepo &&
      runs.workflow_runs.some((r: any) => r.head_repository.private === true))
  ) {
    // Imports have no hard-coded job contract. Prove that every missing
    // workflow is unrelated to PRs from the trusted base.
    const catalog =
      prefetched?.catalog !== undefined
        ? prefetched.catalog
        : await api("actions/workflows?per_page=100");
    if (
      !Array.isArray(catalog?.workflows) ||
      !catalog.total_count ||
      catalog.total_count !== catalog.workflows.length
    )
      return blocked;
    const missingFlows: string[] = [];
    for (const flow of catalog.workflows) {
      if (custom && latest.has(flow.path) && flow.state && flow.state !== "active") break;
      if (!latest.has(flow.path) && flow.path !== "dynamic/dependabot/dependabot-updates")
        missingFlows.push(flow.path);
    }
    const unrelatedResults = await mapWithConcurrency(missingFlows, ciReadConcurrency, (flowPath) =>
      Promise.resolve()
        .then(() => memo.limit(() => unrelatedWorkflow(api, flowPath, base)))
        .then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        ),
    );
    let matched = false;
    let missingIdx = 0;
    for (const flow of catalog.workflows) {
      if (custom && latest.has(flow.path) && flow.state && flow.state !== "active") return blocked;
      if (latest.has(flow.path)) matched = true;
      else if (flow.path !== "dynamic/dependabot/dependabot-updates") {
        const settled = unrelatedResults[missingIdx++];
        if (!settled.ok) throw settled.error;
        if (!settled.value) return blocked;
      }
    }
    if (!matched) return blocked;
    if (managed) {
      if (
        !catalog.workflows.some(
          (flow: { path: string; state: string }) =>
            flow.path === managedWorkflow && flow.state === "active",
        )
      )
        return blocked;
      // Explicit project requirements remain mandatory even when the
      // configured path happens to be the managed workflow.
      if (required.get(managedWorkflow)?.some((job) => !managedJobs.includes(job))) return blocked;
      required.set(managedWorkflow, managedJobs);
    }
  }
  if (custom) {
    const current = runs.workflow_runs.filter((r: any) => latest.get(r.path) === r.id);
    const pc = await nativeRequest(api, x, current, required, previous, memo);
    if (pc) return { state: "waiting", pc };
  }
  const latestRuns: any[] = [];
  const fetchRuns: Array<{ run: any; shared: boolean; store: boolean }> = [];
  for (const r of runs.workflow_runs) {
    if (latest.get(r.path) !== r.id) continue;
    latestRuns.push(r);
    if (
      !matchesRunPR(r, pr, base, head) ||
      !Number.isSafeInteger(r.run_attempt) ||
      r.run_attempt < 1
    )
      break;
    const shared = managed && r.path === managedWorkflow;
    const store =
      (shared || repo === "asaichi-coffee") &&
      required.has(r.path) &&
      r.head_repository.private === true;
    if (
      ["queued", "in_progress", "waiting", "pending", "requested"].includes(r.status) ||
      r.status !== "completed" ||
      !["success", "failure"].includes(r.conclusion)
    )
      break;
    fetchRuns.push({ run: r, shared, store });
  }
  const jobResults = await mapWithConcurrency(fetchRuns, ciReadConcurrency, ({ run, store }) => {
    const jobsPath =
      store && run.conclusion === "failure"
        ? "actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100"
        : runJobsPath(run.id);
    return Promise.resolve()
      .then(() => fetchRunJobs(api, run.id, run.run_attempt, jobsPath, memo))
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
  });
  if (custom && fetchRuns.length) {
    const defWorkflows = new Set<string>();
    for (let i = 0; i < fetchRuns.length; i++) {
      const settled = jobResults[i];
      if (!settled.ok) break;
      const { run: r } = fetchRuns[i];
      const result = settled.value;
      if (
        !Array.isArray(result?.jobs) ||
        !result.total_count ||
        result.total_count !== result.jobs.length
      )
        break;
      const saved = previous?.custom?.find((f) => f.workflow === r.path);
      const hasPC = result.jobs.some((j: any) =>
        j?.labels?.some((v: string) => v.startsWith("stitch-pc-")),
      );
      if (!hasPC && saved) break;
      if (
        hasPC &&
        (r.run_attempt !== 1 ||
          r.actor?.login !== "franprince" ||
          r.head_repository?.private !== true ||
          (saved && saved.run >= r.id))
      )
        break;
      if (
        hasPC ||
        (repo !== ownRepo &&
          result.jobs.some(
            (j: any) =>
              j?.conclusion === "skipped" &&
              j.status === "completed" &&
              j.head_sha === head &&
              j.run_id === r.id &&
              j.run_attempt === r.run_attempt &&
              !required.get(r.path)?.includes(j.name),
          ))
      )
        defWorkflows.add(r.path);
    }
    if (defWorkflows.size) {
      await mapWithConcurrency([...defWorkflows], ciReadConcurrency, (workflow) =>
        definition(api, x, workflow, memo).then(
          () => undefined,
          () => undefined,
        ),
      );
    }
  }
  for (let i = 0; i < latestRuns.length; i++) {
    const r = latestRuns[i];
    if (
      !matchesRunPR(r, pr, base, head) ||
      !Number.isSafeInteger(r.run_attempt) ||
      r.run_attempt < 1
    )
      return blocked;
    const shared = managed && r.path === managedWorkflow;
    const store =
      (shared || repo === "asaichi-coffee") &&
      required.has(r.path) &&
      r.head_repository.private === true;
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(r.status)) {
      return {
        state: "waiting",
        pc: store && previous && r.id > previous.run ? previous : undefined,
      };
    }
    if (r.status !== "completed") return blocked;
    if (!["success", "failure"].includes(r.conclusion)) return blocked;
    const settled = jobResults[i];
    if (!settled.ok) throw settled.error;
    const result = settled.value;
    if (store && r.conclusion === "failure") {
      const pc = result
        ? await unstarted(api, repo, head, r, required.get(r.path), result)
        : undefined;
      if (pc) return { state: "waiting", pc };
    }
    if (
      !Array.isArray(result?.jobs) ||
      !result.total_count ||
      result.total_count !== result.jobs.length
    )
      return blocked;
    const names: string[] = [];
    let failed = false;
    if (custom && !(await nativeResult(api, x, r, result.jobs, previous, memo))) return blocked;
    for (const j of result.jobs) {
      if (
        repo === ownRepo &&
        r.path === ".github/workflows/container-release.yml" &&
        j?.name === "Publish attested GHCR image" &&
        j.conclusion === "skipped" &&
        j.status === "completed" &&
        j.run_id === r.id &&
        j.run_attempt === r.run_attempt &&
        j.head_sha === head
      )
        continue;
      if (
        custom &&
        repo !== ownRepo &&
        j?.conclusion === "skipped" &&
        j.status === "completed" &&
        j.head_sha === head &&
        j.run_id === r.id &&
        j.run_attempt === r.run_attempt &&
        !required.get(r.path)?.includes(j.name) &&
        (await pushOnly(api, x, r.path, j.name, memo))
      )
        continue;
      if (
        j?.run_id !== r.id ||
        j.run_attempt !== r.run_attempt ||
        j.head_sha !== head ||
        j.status !== "completed" ||
        !(j.runner_id > 0) ||
        !Array.isArray(j.steps) ||
        !j.steps.length ||
        !j.name ||
        j.name === "Await integration" ||
        !["success", "failure"].includes(j.conclusion)
      )
        return blocked;
      if (shared) {
        if (
          result.jobs.length !== 1 ||
          j.name !== managedJobs[0] ||
          !Array.isArray(j.labels) ||
          j.labels.length !== 1
        )
          return blocked;
        const pc =
          j.labels[0] === "stitch-pc-" + r.id &&
          r.actor?.login === "franprince" &&
          r.run_attempt === 1 &&
          store;
        if (
          pc &&
          previous &&
          !previous.custom &&
          r.id > previous.run &&
          Number.isSafeInteger(j.id) &&
          j.id > 0
        )
          replacement = { run: r.id, job: j.id };
        if (!pc && j.labels[0] !== "ubuntu-24.04") return blocked;
        if (
          j.conclusion === "success" &&
          !j.steps.some(
            (s: { name: string; conclusion: string }) =>
              s.name === "Run project checks" && s.conclusion === "success",
          )
        )
          return blocked;
      }
      names.push(j.name);
      if (j.conclusion === "failure") {
        if (
          !Number.isSafeInteger(j.id) ||
          j.id < 1 ||
          typeof j.name !== "string" ||
          j.name.length > 200 ||
          !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(r.path)
        )
          return blocked;
        const steps: FailedJob["steps"] = [];
        for (const step of j.steps) {
          if (step?.conclusion !== "failure") continue;
          const start = Date.parse(step.started_at);
          const end = Date.parse(step.completed_at);
          if (
            typeof step.name !== "string" ||
            step.name.length > 256 ||
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            end < start
          )
            return blocked;
          steps.push({ name: step.name, start, end });
        }
        if (!steps.length || steps.length > 10) return blocked;
        failures.push({
          workflow: r.path,
          run: r.id,
          attempt: r.run_attempt,
          id: j.id,
          name: j.name,
          steps,
        });
        failed = true;
      }
    }
    if (
      !names.length ||
      required.get(r.path)?.some((name) => names.filter((n) => n === name).length !== 1)
    )
      return blocked;
    if (failed !== (r.conclusion === "failure")) return blocked;
  }
  if (failures.length > 5) return blocked;
  if (failures.length) return { state: "failed", failures: failures.sort((a, b) => a.id - b.id) };
  return { state: "passed", ...(replacement && { replacement }) };
}
