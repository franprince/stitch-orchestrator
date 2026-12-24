import type { API } from "./github";
import { fullName, type Repo } from "./queue";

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

export const isCompleteList = (items: unknown, total: unknown, { nonEmpty = false } = {}) =>
  Array.isArray(items) && total === items.length && (!nonEmpty || items.length > 0);
export type PRRun = Parameters<typeof matchesRunPR>[0] & {
  id?: number;
  path?: string;
  head_sha?: string;
  head_branch?: string;
  event?: string;
  head_repository?: { full_name?: string } | null;
};
export type PRRunMatch = {
  repo: Repo;
  head: string;
  branch: string;
  pr?: number;
  base?: string;
  matchPR?: boolean;
};
export function isPRRun<T extends PRRun>(
  run: T | null | undefined,
  { repo, head, branch, pr, base, matchPR }: PRRunMatch,
): run is T & { id: number; path: string } {
  return (
    !!run &&
    Number.isSafeInteger(run.id) &&
    run.id! >= 1 &&
    typeof run.path === "string" &&
    !!run.path &&
    run.head_sha === head &&
    run.head_branch === branch &&
    run.event === "pull_request" &&
    run.head_repository?.full_name === fullName(repo) &&
    (!matchPR || matchesRunPR(run, pr, base, head))
  );
}
export function latestPRRuns(runs: readonly PRRun[], match: PRRunMatch) {
  const latest = new Map<string, number>();
  for (const run of runs) {
    if (!isPRRun(run, match)) return null;
    latest.set(run.path, Math.max(run.id, latest.get(run.path) ?? 0));
  }
  return latest;
}
const pending = new Set<unknown>(["queued", "in_progress", "waiting", "pending", "requested"]);
export const isPendingRunStatus = (status: unknown) => pending.has(status);
export async function coversWorkflowCatalog(
  api: API,
  catalog: readonly ({ path?: unknown } | null | undefined)[],
  latest: ReadonlyMap<string, number>,
  base: string,
  { exempt = [] as readonly string[], requireMatch = false } = {},
) {
  let matched = false;
  for (const flow of catalog) {
    if (typeof flow?.path !== "string") return false;
    if (latest.has(flow.path)) matched = true;
    else if (!exempt.includes(flow.path) && !(await unrelatedWorkflow(api, flow.path, base)))
      return false;
  }
  return !requireMatch || matched;
}
