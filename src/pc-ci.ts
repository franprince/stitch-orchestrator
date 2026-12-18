import type { API } from "./github";
import { checks, workflows } from "./ci-config";
import { fullName } from "./queue";
import type { Batch } from "./worker";

export const pcWait =
  "GitHub no inició los checks. Esperando verificación de cupo desde la PC.";
export type PCRequest = { run: number; attempt: number; checkIds: number[] };
export function waitingOnPC(
  b: Batch,
): b is Batch & { pc: PCRequest; pr: number; head: string } {
  return (
    (b.state === "hold" || b.state === "waiting") &&
    b.message === pcWait &&
    b.reviewVerdict === "ok" &&
    !!b.session &&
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
  const { jobs, total_count } = await api(
    "actions/runs/" +
      run.id +
      "/attempts/" +
      run.run_attempt +
      "/jobs?per_page=100",
  );
  if (
    !Array.isArray(jobs) ||
    jobs.length !== total_count ||
    !checks[repo].every(
      (name) => jobs.filter((j) => j.name === name).length === 1,
    )
  )
    return;
  const checkIds: number[] = [];
  for (const job of jobs) {
    if (job.conclusion === "skipped" && !checks[repo].includes(job.name))
      continue;
    if (
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      job.head_sha !== sha ||
      !checks[repo].includes(job.name)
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
        "https://api.github.com/repos/" +
          fullName(repo) +
          "/check-runs/" +
          job.id
    )
      return;
    checkIds.push(job.id);
  }
  if (checkIds.length)
    return { run: run.id, attempt: run.run_attempt, checkIds };
}

export function pcTarget(b: Batch, p: any, run: any) {
  const branch = b.direct?.branch ?? "claude/stitch-" + b.id;
  return (
    b.reviewVerdict === "ok" &&
    !!b.session &&
    !!b.items.length &&
    !!b.pr &&
    !!b.head &&
    (!b.direct || (!!b.direct.ci && run?.id > b.direct.ci.after)) &&
    p.number === b.pr &&
    p.base?.repo?.private === true &&
    p.base.repo.full_name === fullName(b.repo) &&
    p.base.sha === b.base_sha &&
    run?.head_branch === branch &&
    run.event === "pull_request" &&
    run.path === ".github/workflows/" + workflows[b.repo] &&
    run.pull_requests?.some(
      (x: any) =>
        x.number === b.pr &&
        x.base?.ref === "develop" &&
        x.base.sha === b.base_sha &&
        x.head?.sha === b.head,
    )
  );
}
