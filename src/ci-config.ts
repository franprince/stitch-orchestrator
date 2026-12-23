import type { Repo } from "./queue";

export const checks: Record<Repo, string[]> = {
  "nihongo-renshuu": ["Verify"],
  "spoty-stats": ["verify"],
  "asaichi-coffee": ["Verify", "Integration tests", "Security audit", "Container image"],
  "brave-video-downloader": ["Koma tests"],
};
export const workflows: Partial<Record<Repo, string>> = {
  "nihongo-renshuu": "ci.yml",
  "brave-video-downloader": "ci.yml",
  "asaichi-coffee": "checks.yml",
  "spoty-stats": "deployment-persistence.yml",
};

export const prRunsPath = (head: string) =>
  "actions/runs?event=pull_request&head_sha=" + head + "&per_page=100";

export const runJobsPath = (runId: number) => "actions/runs/" + runId + "/jobs?per_page=100";

export function hasCompleteRunList(
  response: { total_count?: unknown; workflow_runs?: unknown } | null | undefined,
): boolean {
  return (
    Array.isArray(response?.workflow_runs) && response.total_count === response.workflow_runs.length
  );
}

export function hasCompleteJobList(
  response: { total_count?: unknown; jobs?: unknown } | null | undefined,
): boolean {
  return Array.isArray(response?.jobs) && response.total_count === response.jobs.length;
}

export function matchesRunPR(
  run: {
    pull_requests?: {
      number: number;
      base?: { ref?: string; sha?: string };
      head?: { sha?: string };
    }[];
  },
  pr: number | undefined,
  base: string | undefined,
  head: string | undefined,
): boolean {
  return Boolean(
    pr !== undefined &&
      base &&
      head &&
      run?.pull_requests?.some(
        (p) =>
          p?.number === pr &&
          p.base?.ref === "develop" &&
          p.base.sha === base &&
          p.head?.sha === head,
      ),
  );
}

export type WorkflowRun = {
  id?: unknown;
  event?: unknown;
  head_repository?: { full_name?: unknown } | null;
  head_sha?: unknown;
  head_branch?: unknown;
  pull_requests?: {
    number: number;
    base?: { ref?: string; sha?: string };
    head?: { sha?: string };
  }[];
};

export function isMatchingPRRun(
  run: WorkflowRun | null | undefined,
  expected: {
    repoFullName: string;
    pr: number;
    base: string;
    head: string;
    branch: string;
  },
): boolean {
  return Boolean(
    run &&
      typeof run.id === "number" &&
      Number.isSafeInteger(run.id) &&
      run.id >= 1 &&
      run.event === "pull_request" &&
      run.head_repository?.full_name === expected.repoFullName &&
      run.head_sha === expected.head &&
      run.head_branch === expected.branch &&
      matchesRunPR(run, expected.pr, expected.base, expected.head),
  );
}

export type WorkflowJob = {
  run_id?: unknown;
  head_sha?: unknown;
  status?: unknown;
};

export function isCompletedRunJob(
  job: WorkflowJob | null | undefined,
  runId: number,
  head: string,
): boolean {
  return Boolean(
    job && job.run_id === runId && job.head_sha === head && job.status === "completed",
  );
}
