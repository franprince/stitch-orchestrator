import { checks, matchesRunPR, prRunsPath, runJobsPath, workflows } from "./ci-config";
import type { Dependency } from "./dependency-review";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import { unrelatedWorkflow } from "./loop-ci";
import { orchestratorJobs } from "./orchestrator-ci";
import { type PCRequest, unstarted } from "./pc-ci";
import { fullName } from "./queue";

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
  | { state: "passed" | "waiting" | "blocked"; pc?: PCRequest }
  | { state: "failed"; failures: FailedJob[] };
const blocked: Gate = { state: "blocked" };
// Only the latest run per workflow counts. A successful rollup can be
// entirely skipped. Require an actual execution pinned to this PR and base.
export async function dependencyCI(
  api: API,
  x: Dependency,
  previous?: PCRequest,
  floor: RetryCursor[] = [],
): Promise<Gate> {
  const { repo, pr, head, base, branch } = x;
  const required = new Map<string, readonly string[]>();
  if (repo === ownRepo) {
    for (const [path, name] of orchestratorJobs) required.set(".github/workflows/" + path, [name]);
  } else if (workflows[repo]) required.set(".github/workflows/" + workflows[repo], checks[repo]);
  const failures: FailedJob[] = [];
  const runs = await api(prRunsPath(head));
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
  if (!required.size) {
    // Imports have no hard-coded job contract. Prove that every missing
    // workflow is unrelated to PRs from the trusted base.
    const catalog = await api("actions/workflows?per_page=100");
    if (
      !Array.isArray(catalog?.workflows) ||
      !catalog.total_count ||
      catalog.total_count !== catalog.workflows.length
    )
      return blocked;
    let matched = false;
    for (const flow of catalog.workflows) {
      if (latest.has(flow.path)) matched = true;
      else if (
        flow.path !== "dynamic/dependabot/dependabot-updates" &&
        !(await unrelatedWorkflow(api, flow.path, base))
      )
        return blocked;
    }
    if (!matched) return blocked;
  }
  for (const r of runs.workflow_runs) {
    if (latest.get(r.path) !== r.id) continue;
    if (
      !matchesRunPR(r, pr, base, head) ||
      !Number.isSafeInteger(r.run_attempt) ||
      r.run_attempt < 1
    )
      return blocked;
    const store =
      repo === "asaichi-coffee" && required.has(r.path) && r.head_repository.private === true;
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(r.status)) {
      return {
        state: "waiting",
        pc: store && previous && r.id > previous.run ? previous : undefined,
      };
    }
    if (r.status !== "completed") return blocked;
    if (store && r.conclusion === "failure") {
      const pc = await unstarted(api, repo, head, r);
      if (pc) return { state: "waiting", pc };
    }
    if (!["success", "failure"].includes(r.conclusion)) return blocked;
    const result = await api(runJobsPath(r.id));
    if (
      !Array.isArray(result?.jobs) ||
      !result.total_count ||
      result.total_count !== result.jobs.length
    )
      return blocked;
    const names: string[] = [];
    let failed = false;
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
    if (required.get(r.path)?.some((name) => names.filter((n) => n === name).length !== 1))
      return blocked;
    if (failed !== (r.conclusion === "failure")) return blocked;
  }
  if (failures.length > 5) return blocked;
  if (failures.length) return { state: "failed", failures: failures.sort((a, b) => a.id - b.id) };
  return { state: "passed" };
}
