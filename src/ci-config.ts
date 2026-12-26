import type { API } from "./github";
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

export const attemptJobsPath = (runId: number, attempt: number) =>
  "actions/runs/" + runId + "/attempts/" + attempt + "/jobs?per_page=100";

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

// Distinguish the optional convention for new batch targets from explicit job requirements.
export const inferredCI = new Set<string>();

// A release or scheduled job need not run on a PR. Exempt a missing
// workflow only when its definition at the reviewed base proves that.
export async function unrelatedWorkflow(api: API, path: string, base: string) {
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) return false;
  const file = await api("contents/" + path + "?ref=" + base);
  if (file?.encoding !== "base64" || !file.content || file.content.length > 256000) return false;
  const config: unknown = Bun.YAML.parse(Buffer.from(file.content, "base64").toString());
  if (!config || typeof config !== "object" || !("on" in config)) return false;
  const trigger = config.on;
  const events =
    typeof trigger === "string"
      ? [trigger]
      : Array.isArray(trigger)
        ? trigger
        : trigger && typeof trigger === "object"
          ? Object.keys(trigger)
          : [];
  const unrelated = new Set([
    "push",
    "workflow_dispatch",
    "workflow_call",
    "schedule",
    "release",
    "repository_dispatch",
  ]);
  return !!events.length && events.every((event) => unrelated.has(event));
}
