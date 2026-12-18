import { fullName, type Repo } from "./queue";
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
export async function actionsGate(
  x: {
    repo: Repo;
    sha?: string;
    start: number;
    branch: string;
    pr: number;
    base: string;
  },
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
      r.head_repository?.full_name === fullName(x.repo) &&
      Array.isArray(r.pull_requests) &&
      r.pull_requests.some(
        (p: any) =>
          p?.number === x.pr &&
          p?.base?.ref === x.base &&
          p?.head?.ref === x.branch,
      ) &&
      r.path === ".github/workflows/" + workflows[x.repo] &&
      Date.parse(r.created_at) >= x.start - 60000,
  );
  const run = matching.sort((a: any, b: any) => b.id - a.id)[0];
  if (!run || run.status !== "completed") return "waiting";
  if (run.conclusion === "failure") return "failed";
  if (run.conclusion !== "success") return "blocked";
  const jobs = await api("actions/runs/" + run.id + "/jobs?per_page=100");
  return checks[x.repo].length &&
    checks[x.repo].every((name) =>
      jobs.jobs.some(
        (j: any) =>
          j.name === name && j.conclusion === "success" && j.head_sha === x.sha,
      ),
    )
    ? "green"
    : "blocked";
}
