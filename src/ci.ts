import type { Repo } from "./queue";
import type { API } from "./github";
export const checks: Record<Repo, string[]> = {
  "nihongo-renshuu": ["Verify"],
  "spoty-stats": ["verify"],
  "asaichi-coffee": [
    "Verify",
    "Integration tests",
    "Security audit",
    "Container image",
  ],
  "brave-video-downloader": ["Koma tests"],
};
export const workflows: Partial<Record<Repo, string>> = {
  "nihongo-renshuu": "ci.yml",
  "brave-video-downloader": "ci.yml",
  "asaichi-coffee": "checks.yml",
  "spoty-stats": "deployment-persistence.yml",
};
export async function jobsSucceeded(
  api: API,
  runId: number,
  sha: string | undefined,
  expected: string[],
) {
  const jobs = await api("actions/runs/" + runId + "/jobs?per_page=100");
  return (
    expected.length > 0 &&
    expected.every((name) =>
      jobs.jobs.some(
        (j: any) =>
          j.name === name && j.conclusion === "success" && j.head_sha === sha,
      ),
    )
  );
}
export async function actionsGate(
  x: { repo: Repo; sha?: string; start: number; branch: string },
  api: API,
) {
  const list = await api(
    "actions/runs?event=pull_request&head_sha=" + x.sha + "&per_page=100",
  );
  if (list.total_count > 100) return "blocked";
  const matching = list.workflow_runs.filter(
    (r: any) =>
      r.event === "pull_request" &&
      r.head_sha === x.sha &&
      r.head_branch === x.branch &&
      r.path === ".github/workflows/" + workflows[x.repo] &&
      Date.parse(r.created_at) >= x.start - 60000,
  );
  const run = matching.sort((a: any, b: any) => b.id - a.id)[0];
  if (!run || run.status !== "completed") return "waiting";
  if (run.conclusion === "failure") return "failed";
  if (run.conclusion !== "success") return "blocked";
  return (await jobsSucceeded(api, run.id, x.sha, checks[x.repo]))
    ? "green"
    : "blocked";
}
