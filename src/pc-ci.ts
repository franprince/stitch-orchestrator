import { createHash } from "node:crypto";
import { attemptJobsPath, checks, matchesRunPR, workflows } from "./ci-config";
import type { API } from "./github";
import { fullName } from "./queue";
import { integrationPrefix } from "./review/contract";
import type { Batch } from "./worker";

export const pcWait = "GitHub no inició los checks. Esperando verificación de cupo desde la PC.";
type Refusal = { run: number; attempt: number; checkIds: number[] };
export type NativeFlow = Refusal & { workflow: string; jobs: string[] };
export type PCRequest = Refusal & {
  custom?: NativeFlow[];
  direct?: true;
  thermal?: { run: number; job: number; until: number };
};
export function waitingOnPC(b: Batch): b is Batch & { pc: PCRequest; pr: number; head: string } {
  return (
    (b.state === "hold" || b.state === "waiting") &&
    b.message === pcWait &&
    approvedBatch(b) &&
    !!b.pc &&
    !!b.pr &&
    !!b.head
  );
}

// The server can read Actions jobs, but a fine-grained token may lack
// Checks:read. Only the PC can confirm the actual annotation and dispatch.
export async function unstarted(
  api: API,
  repo: string,
  sha: string,
  run: any,
  required: readonly string[] = checks[repo],
  payload?: { jobs?: any[]; total_count?: number },
): Promise<PCRequest | undefined> {
  if (
    run?.status !== "completed" ||
    run.conclusion !== "failure" ||
    !Number.isSafeInteger(run.id) ||
    run.id < 1 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt < 1 ||
    run.head_sha !== sha ||
    run.head_repository?.private !== true ||
    run.head_repository.full_name !== fullName(repo)
  )
    return;
  const result =
    payload !== undefined ? (payload ?? {}) : await api(attemptJobsPath(run.id, run.run_attempt));
  return refusedJobs(result, repo, sha, run, required);
}

export function refusedJobs(
  { jobs, total_count }: { jobs?: any[]; total_count?: number },
  repo: string,
  sha: string,
  run: { id: number; run_attempt: number },
  required: readonly string[],
) {
  if (
    !Array.isArray(jobs) ||
    jobs.length !== total_count ||
    !required.every((name) => jobs.filter((j) => j.name === name).length === 1)
  )
    return;
  const checkIds: number[] = [];
  for (const job of jobs) {
    if (job.conclusion === "skipped" && !required.includes(job.name)) continue;
    if (
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      job.head_sha !== sha ||
      !required.includes(job.name)
    )
      return;
    if (job.conclusion === "success") continue;
    if (
      job.conclusion !== "failure" ||
      job.runner_id !== 0 ||
      job.runner_name ||
      job.steps?.length !== 0 ||
      job.labels?.length !== 1 ||
      !["ubuntu-24.04", "ubuntu-latest"].includes(job.labels[0]) ||
      !Number.isSafeInteger(job.id) ||
      job.id < 1 ||
      job.check_run_url !==
        "https://api.github.com/repos/" + fullName(repo) + "/check-runs/" + job.id
    )
      return;
    checkIds.push(job.id);
  }
  if (checkIds.length) return { run: run.id, attempt: run.run_attempt, checkIds };
}

// A deterministic publisher has no remote model session. Bind its persisted
// approval to the exact selection and published candidate, including the base.
export function selectionProof(b: Batch) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        b.repo,
        b.id,
        b.base_sha,
        b.items.map((i) => [i.pr, i.head_sha, i.branch, i.paths]),
        b.pr,
        b.head,
        batchBranch(b),
        b.direct?.tree,
      ]),
    )
    .digest("hex");
}

export function approvedBatch(b: Batch): b is Batch & { pr: number; head: string } {
  return (
    b.reviewVerdict === "ok" &&
    (b.selected ? b.selectionProof === selectionProof(b) : !!b.session) &&
    !!b.items.length &&
    !!b.pr &&
    !!b.head
  );
}

export function batchBranch(b: Batch): string {
  return b.direct?.branch ?? integrationPrefix + b.id;
}

export function pcTarget(b: Batch, p: any, run: any) {
  const branch = batchBranch(b);
  return (
    approvedBatch(b) &&
    (!b.direct || (!!b.direct.ci && run?.id > b.direct.ci.after)) &&
    p.number === b.pr &&
    p.base?.repo?.private === true &&
    p.base.repo.full_name === fullName(b.repo) &&
    p.base.sha === b.base_sha &&
    run?.head_branch === branch &&
    run.event === "pull_request" &&
    run.path === ".github/workflows/" + workflows[b.repo] &&
    matchesRunPR(run, b.pr, b.base_sha, b.head)
  );
}

const queuedStatuses = new Set(["queued", "pending", "waiting", "requested"]);

export function pcRequestRunning(
  pc: PCRequest,
  latest: ReadonlyMap<string, { id: number; status: string }>,
  options?: { workflow?: string; pendingJobVerified?: boolean },
): boolean {
  if (pc.custom?.length) {
    let hasRunning = false;
    for (const flow of pc.custom) {
      const run = latest.get(flow.workflow);
      if (!run) return false;
      if (run.status === "in_progress") {
        hasRunning = true;
        continue;
      }
      if (queuedStatuses.has(run.status) || (run.status === "completed" && run.id === flow.run))
        return false;
    }
    return hasRunning;
  }
  const managed = options?.workflow ? latest.get(options.workflow) : undefined;
  const candidates = managed ? [managed] : [...latest.values()];
  for (const run of candidates) {
    if (run.id > pc.run || (pc.direct && run.id === pc.run)) {
      if (run.status === "in_progress") return true;
      if (
        pc.direct &&
        run.id === pc.run &&
        run.status === "pending" &&
        !options?.pendingJobVerified
      )
        return true;
    }
  }
  return false;
}
