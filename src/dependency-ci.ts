import {
  attemptJobsPath,
  ciRequirements,
  matchesRunPR,
  prRunsPath,
  runJobsPath,
  unrelatedWorkflow,
} from "./ci-config";
import { mapWithConcurrency } from "./concurrency";
import { GITHUB_OWNER } from "./config";
import type { Dependency } from "./dependency-review";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import { managedJobs, managedWorkflow, trustedWorkflow } from "./managed-ci";
import {
  definition,
  nativeRequest,
  nativeResult,
  pushOnly,
  type WorkflowDefinitionCache,
} from "./native-ci";
import { orchestratorJobs } from "./orchestrator-ci";
import { type PCRequest, unstarted } from "./pc-ci";
import { projectProfile } from "./project-profiles";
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
  | {
      state: "passed" | "waiting" | "blocked";
      pc?: PCRequest;
      pendingJobVerified?: boolean;
      replacement?: { run: number; job: number };
    }
  | { state: "failed"; failures: FailedJob[]; thermal?: PCRequest["thermal"] };
const blocked: Gate = { state: "blocked" };
const ciReadConcurrency = 8;

// A setup failure still blocks CI, but it isn't a failed project assertion.
export function installationFailure(gate: Gate) {
  if (gate.state !== "failed" || gate.failures.length !== 1) return false;
  const [failure] = gate.failures;
  return (
    failure.workflow === managedWorkflow &&
    failure.name === managedJobs[0] &&
    failure.steps.length === 1 &&
    failure.steps[0].name === "Install media test dependencies"
  );
}

// Only the latest run per workflow counts. A successful rollup can be
// entirely skipped. Require an actual execution pinned to this PR and base.
export async function dependencyCI(
  api: API,
  x: Dependency,
  previous?: PCRequest,
  floor: RetryCursor[] = [],
  policy = ciRequirements(x.repo),
): Promise<Gate> {
  const { repo, pr, head, base, branch } = x;
  const required = new Map<string, readonly string[]>();
  if (repo === ownRepo) {
    for (const [path, name] of orchestratorJobs) required.set(".github/workflows/" + path, [name]);
  } else if (policy) required.set(".github/workflows/" + policy.workflow, policy.jobs);
  let replacement: { run: number; job: number } | undefined;
  const failures: FailedJob[] = [];
  let thermal: PCRequest["thermal"];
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
  const managed =
    projectProfile(repo).fallback === "discover" && repo !== ownRepo && latest.has(managedWorkflow);
  const workflow = managed ? await trustedWorkflow(api, base, head) : undefined;
  if (managed && !workflow) return blocked;
  if (policy?.inferred && !latest.has(".github/workflows/ci.yml")) required.clear();
  const custom = !managed && !projectProfile(repo).releaseRunner;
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
    const catalog = await api("actions/workflows?per_page=100");
    if (
      !Array.isArray(catalog?.workflows) ||
      !catalog.total_count ||
      catalog.total_count !== catalog.workflows.length
    )
      return blocked;
    let matched = false;
    const missingFlows: string[] = [];
    for (const flow of catalog.workflows) {
      if (custom && latest.has(flow.path) && flow.state && flow.state !== "active") return blocked;
      if (latest.has(flow.path)) matched = true;
      else if (flow.path !== "dynamic/dependabot/dependabot-updates") missingFlows.push(flow.path);
    }
    if (!matched) return blocked;
    const missingResults = await mapWithConcurrency(missingFlows, ciReadConcurrency, (path) =>
      Promise.resolve()
        .then(() => unrelatedWorkflow(api, path, base))
        .then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        ),
    );
    for (const settled of missingResults) {
      if (!settled.ok) throw settled.error;
      if (!settled.value) return blocked;
    }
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
  const definitions: WorkflowDefinitionCache = new Map();
  if (custom) {
    const current = runs.workflow_runs.filter((r: any) => latest.get(r.path) === r.id);
    const pc = await nativeRequest(api, x, current, required, previous, definitions);
    if (pc) return { state: "waiting", pc };
  }
  type ScannedRun = {
    r: any;
    shared: boolean;
    store: boolean;
    retry: boolean;
    direct: boolean;
    completed: boolean;
  };
  const scannedRuns: ScannedRun[] = [];
  const jobRuns: ScannedRun[] = [];
  for (const r of runs.workflow_runs) {
    if (latest.get(r.path) !== r.id) continue;
    const validRun =
      matchesRunPR(r, pr, base, head) && Number.isSafeInteger(r.run_attempt) && r.run_attempt >= 1;
    const shared = managed && r.path === managedWorkflow;
    const store = Boolean(
      (shared || projectProfile(repo).releaseRunner) &&
        required.has(r.path) &&
        r.head_repository.private === true,
    );
    const retry = Boolean(
      store &&
        previous?.thermal?.run === r.id &&
        r.run_attempt === 2 &&
        r.triggering_actor?.login === GITHUB_OWNER &&
        r.pull_requests?.length === 1,
    );
    const direct = Boolean(
      shared &&
        store &&
        workflow?.direct &&
        branch.startsWith("stitch/") &&
        (r.run_attempt === 1 || retry) &&
        r.pull_requests?.length === 1 &&
        (r.actor?.login === GITHUB_OWNER ||
          (r.actor?.login === "google-labs-stitch[bot]" && r.actor.id === 315546542)),
    );
    const completed =
      validRun && r.status === "completed" && ["success", "failure"].includes(r.conclusion);
    const entry: ScannedRun = { r, shared, store, retry, direct, completed };
    scannedRuns.push(entry);
    if (!completed) break;
    jobRuns.push(entry);
  }
  const jobResults = await mapWithConcurrency(jobRuns, ciReadConcurrency, ({ r, store }) =>
    Promise.resolve()
      .then(() =>
        api(
          store && r.conclusion === "failure"
            ? attemptJobsPath(r.id, r.run_attempt)
            : runJobsPath(r.id),
        ),
      )
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
  );
  if (custom) {
    const warmPaths = new Set<string>();
    for (let i = 0; i < jobRuns.length; i++) {
      const settled = jobResults[i];
      if (!settled.ok) continue;
      const result = settled.value;
      if (
        !Array.isArray(result?.jobs) ||
        !result.total_count ||
        result.total_count !== result.jobs.length
      )
        continue;
      const { r } = jobRuns[i];
      const saved = previous?.custom?.find((f) => f.workflow === r.path);
      if (
        result.jobs.some((j: any) => j?.labels?.some((v: string) => v.startsWith("stitch-pc-"))) &&
        r.run_attempt === 1 &&
        r.actor?.login === GITHUB_OWNER &&
        r.head_repository?.private === true &&
        (!saved || saved.run < r.id)
      )
        warmPaths.add(r.path);
      if (
        repo !== ownRepo &&
        result.jobs.some(
          (j: any) =>
            j?.conclusion === "skipped" &&
            j.status === "completed" &&
            j.head_sha === head &&
            j.run_id === r.id &&
            j.run_attempt === r.run_attempt &&
            !required.get(r.path)?.includes(j.name),
        )
      )
        warmPaths.add(r.path);
    }
    if (warmPaths.size) {
      await mapWithConcurrency([...warmPaths], ciReadConcurrency, (wf) =>
        definition(api, x, wf, definitions).then(
          () => {},
          () => {},
        ),
      );
    }
  }
  for (let i = 0; i < scannedRuns.length; i++) {
    const { r, shared, store, retry, direct } = scannedRuns[i];
    if (
      !matchesRunPR(r, pr, base, head) ||
      !Number.isSafeInteger(r.run_attempt) ||
      r.run_attempt < 1
    )
      return blocked;
    // GitHub can report a pending workflow with a queued, unassigned job.
    if (direct && !retry && (r.status === "queued" || r.status === "pending")) {
      const pending = await api(runJobsPath(r.id));
      const job = pending?.jobs?.[0];
      if (
        pending?.total_count === 1 &&
        pending.jobs.length === 1 &&
        job?.name === managedJobs[0] &&
        job.run_id === r.id &&
        job.run_attempt === 1 &&
        job.head_sha === head &&
        job.status === "queued" &&
        (job.runner_id === 0 || job.runner_id === null) &&
        !job.runner_name &&
        Number.isSafeInteger(job.id) &&
        job.id > 0 &&
        job.labels?.length === 1 &&
        job.labels[0] === "stitch-direct-" + r.id
      ) {
        return {
          state: "waiting",
          ...(r.status === "pending" && { pendingJobVerified: true }),
          pc: { run: r.id, attempt: 1, checkIds: [job.id], direct: true },
        };
      }
    }
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(r.status)) {
      return {
        state: "waiting",
        pc:
          store && previous && (r.id > previous.run || (previous.direct && previous.run === r.id))
            ? previous
            : undefined,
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
    if (custom && !(await nativeResult(api, x, r, result.jobs, previous, definitions)))
      return blocked;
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
        (await pushOnly(api, x, r.path, j.name, definitions))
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
        const directJob =
          direct &&
          j.labels[0] === "stitch-direct-" + r.id &&
          previous?.direct &&
          previous.attempt === 1 &&
          previous.run === r.id &&
          previous.checkIds.length === 1 &&
          (retry
            ? previous.checkIds[0] === previous.thermal?.job && j.id !== previous.thermal?.job
            : previous.checkIds[0] === j.id);
        if (directJob) replacement = { run: r.id, job: j.id };
        const pc =
          j.labels[0] === "stitch-pc-" + r.id &&
          r.actor?.login === GITHUB_OWNER &&
          (r.run_attempt === 1 ||
            (retry && !previous?.direct && j.id !== previous?.thermal?.job)) &&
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
        if (!directJob && !pc && j.labels[0] !== "ubuntu-24.04") return blocked;
        // The worker only asks for inspection. The local dispatcher must
        // separately prove the stop, annotations and exact guest identity.
        const ended = Date.parse(j.completed_at);
        const now = Date.now();
        if (
          replacement &&
          branch.startsWith("stitch/") &&
          replacement.run === r.id &&
          r.run_attempt === 1 &&
          j.conclusion === "failure" &&
          /^stitch-[a-f0-9]{16}$/.test(j.runner_name) &&
          Number.isSafeInteger(ended) &&
          ended <= now &&
          now - ended < 10 * 60000
        ) {
          thermal = { run: r.id, job: j.id, until: ended + 10 * 60000 };
        }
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
  if (failures.length) {
    const [failure] = failures;
    if (
      thermal &&
      failures.length === 1 &&
      failure.id === thermal.job &&
      failure.steps.length === 1 &&
      failure.steps[0].name === "Run project checks"
    )
      return { state: "failed", failures, thermal };
    return { state: "failed", failures: failures.sort((a, b) => a.id - b.id) };
  }
  return { state: "passed", ...(replacement && { replacement }) };
}
