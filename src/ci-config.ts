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
