import type { API } from "./github";
import { presets, resolveCI } from "./project-profiles";
import type { Repo } from "./queue";

export const checks: Record<Repo, string[]> = Object.fromEntries(
  [...presets].map(([r, p]) => [r, p.jobs]),
);
export const workflows: Partial<Record<Repo, string>> = Object.fromEntries(
  [...presets].map(([r, p]) => [r, p.workflow]),
);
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

// A direct Loop import need not be a branch writer. Resolve explicit CI
// without registering the project or installing the default worker gate.
export function ciRequirements(
  repo: string,
  env: Record<string, string | undefined> = process.env,
) {
  const configured = resolveCI(repo, env);
  if (configured.explicit) return configured;
  const workflow = workflows[repo];
  return workflow ? { workflow, jobs: checks[repo], inferred: inferredCI.has(repo) } : undefined;
}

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

type CheckRun = {
  id: number;
  app?: { id: number };
  name: string;
  head_sha: string;
  status: string;
  conclusion: string;
};

// A first page can prove a complete snapshot only when every ID is unique
// and the count matches. Each caller separately evaluates conclusions.
export function completeCheckRuns(
  payload: { total_count: number; check_runs: CheckRun[] },
  head: string,
) {
  const runs = payload?.check_runs;
  if (!Array.isArray(runs) || payload.total_count !== runs.length || runs.length > 100) return;
  const seen = new Set<number>();
  for (const run of runs) {
    if (
      !Number.isSafeInteger(run?.id) ||
      run.id < 1 ||
      seen.has(run.id) ||
      run.head_sha !== head ||
      run.status !== "completed"
    )
      return;
    seen.add(run.id);
  }
  return runs;
}
