import { GITHUB_OWNER } from "./config";
import { type API, GitHubError, githubRetryAt, postMergeAPI } from "./github";
import { fullName } from "./queue";
import { digest, validSha } from "./release-recovery";

type Branch = "develop" | "main";
type State = "pending" | "running" | "success" | "failure" | "cancelled" | "skipped" | "unknown";
type Job = {
  id: number;
  name: string;
  state: State;
  runner: "GitHub" | "PC" | "unknown" | null;
};
type Workflow = { id: number; attempt: number; name: string; state: State; jobs: Job[] };
export type PostMergeErrorCode =
  "rate_limited" | "unauthorized" | "branch_missing" | "incomplete_evidence" | "upstream_error";
export type PostMergeError = {
  code: PostMergeErrorCode;
  at: number;
};
export type PostMerge = {
  branch: Branch;
  sha: string | null;
  at: number;
  stale?: boolean;
  error?: PostMergeError;
  runs: Workflow[];
  original: Workflow[];
};

type Outcome = { status: string; conclusion: string | null };
type Run = Outcome & {
  id: number;
  run_attempt: number;
  name: string;
  path: string;
  head_sha: string;
  head_branch: string;
  event: string;
  head_repository: { full_name: string; private: boolean };
  actor: { login: string };
  triggering_actor: { login: string };
};
type ActionsJob = Outcome & {
  id: number;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  name: string;
  runner_id: number | null;
  runner_name: string | null;
  runner_group_name: string | null;
  labels: string[];
  steps?: unknown[];
};

class IncompleteEvidenceError extends Error {
  constructor() {
    super("Incomplete post-merge evidence");
  }
}
class BranchMissingError extends Error {
  constructor() {
    super("Post-merge branch not found");
  }
}
const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new IncompleteEvidenceError();
}

function classifyError(error: unknown): PostMergeErrorCode {
  if ((error instanceof GitHubError && error.status === 429) || githubRetryAt() > 0)
    return "rate_limited";
  if (
    (error instanceof GitHubError && (error.status === 401 || error.status === 403)) ||
    (error instanceof Error && error.message === "Missing GITHUB_TOKEN")
  )
    return "unauthorized";
  if (error instanceof BranchMissingError) return "branch_missing";
  if (error instanceof IncompleteEvidenceError) return "incomplete_evidence";
  return "upstream_error";
}

function state({ status, conclusion }: Outcome): State {
  if (status === "in_progress") return "running";
  if (["queued", "waiting", "pending", "requested"].includes(status)) return "pending";
  if (status !== "completed") return "unknown";
  switch (conclusion) {
    case "success":
    case "failure":
    case "cancelled":
    case "skipped":
      return conclusion;
    case "timed_out":
    case "startup_failure":
    case "action_required":
      return "failure";
    default:
      return "unknown";
  }
}

function summarize(job: ActionsJob): Job {
  const result = state(job);
  let runner: Job["runner"] = null;
  if (positive(job.runner_id) && job.runner_name && result !== "skipped" && result !== "pending") {
    if (
      /^stitch-[a-f0-9]{16}$/.test(job.runner_name) &&
      job.labels?.length === 1 &&
      job.labels[0] === "stitch-pc-" + job.run_id
    )
      runner = "PC";
    else if (
      job.runner_group_name === "GitHub Actions" &&
      /^GitHub Actions \d+$/.test(job.runner_name)
    )
      runner = "GitHub";
    else runner = "unknown";
  }
  const incomplete = result === "success" && (!runner || !job.steps?.length);
  return {
    id: job.id,
    name: job.name.slice(0, 160),
    state: incomplete ? "unknown" : result,
    runner,
  };
}

type Evidence = { run: Run; workflow: Workflow; refused: number[] };
async function inspect(api: API, run: Run): Promise<Evidence> {
  const result = await api(
    "actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100",
  );
  const rows: ActionsJob[] = result.jobs;
  requireEvidence(Array.isArray(rows) && rows.length === result.total_count);
  const refused: number[] = [];
  for (const row of rows) {
    requireEvidence(
      row.run_id === run.id &&
        row.run_attempt === run.run_attempt &&
        row.head_sha === run.head_sha &&
        positive(row.id),
    );
    if (
      row.conclusion === "failure" &&
      row.runner_id === 0 &&
      !row.runner_name &&
      row.steps?.length === 0
    )
      refused.push(row.id);
  }
  return {
    run,
    refused,
    workflow: {
      id: run.id,
      attempt: run.run_attempt,
      name: run.name.slice(0, 160),
      state: state(run),
      jobs: rows.map(summarize),
    },
  };
}

// Reconstruct the exact source key used by tools/pc-ci/{production,postmerge}.py.
// A rerun, a real test failure or a different merge invalidates the association.
function retryRef(repo: string, prefix: string, source: Evidence[]) {
  if (!source.some((x) => x.refused.length)) return;
  for (const { run, workflow, refused } of source) {
    if (
      !run.head_repository.private ||
      !workflow.jobs.length ||
      run.conclusion !== (refused.length ? "failure" : "success") ||
      workflow.jobs.some((j) => j.state !== "success" && !(j.state === "failure" && !j.runner)) ||
      workflow.jobs.filter((j) => j.state === "failure").length !== refused.length
    )
      return;
  }
  if (repo === "asaichi-coffee") {
    if (
      source.length !== 2 ||
      source[0].run.path !== ".github/workflows/checks.yml" ||
      source[1].run.path !== ".github/workflows/post-deploy-smoke.yml"
    )
      return;
    return (
      "stitch-pc/production-" + source.flatMap(({ run }) => [run.id, run.run_attempt]).join("-")
    );
  }
  const attempts = source.map(({ run }) => "[" + run.id + ", " + run.run_attempt + ", true]");
  const ids = source.flatMap((x) => x.refused).sort((a, b) => a - b);
  // Python json.dumps separates values with a comma and a space.
  return (
    prefix + "-" + digest("[[" + attempts.join(", ") + "], [" + ids.join(", ") + "]]").slice(0, 20)
  );
}

async function workflows(api: API, repo: string, sha: string, ref: string, verification: boolean) {
  const query = verification ? "branch=" + encodeURIComponent(ref) : "head_sha=" + sha;
  const response = await api("actions/runs?event=push&" + query + "&per_page=100");
  const rows: Run[] = response.workflow_runs;
  requireEvidence(Array.isArray(rows) && rows.length === response.total_count);
  const matching = rows.filter(
    (r) =>
      r.head_branch === ref &&
      r.event === "push" &&
      r.head_repository?.full_name === fullName(repo) &&
      (verification || r.head_sha === sha),
  );
  requireEvidence(matching.length <= 16);
  if (verification && matching.length) {
    const head = matching[0].head_sha;
    requireEvidence(
      validSha(head) &&
        matching.every(
          (r) =>
            r.head_sha === head &&
            r.head_repository.private &&
            r.actor?.login === GITHUB_OWNER &&
            r.triggering_actor?.login === GITHUB_OWNER,
        ),
    );
    const commit = await api("git/commits/" + head);
    requireEvidence(
      commit.sha === head && commit.parents.length === 1 && commit.parents[0].sha === sha,
    );
  }
  const evidence: Evidence[] = [];
  for (const run of matching.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    requireEvidence(positive(run.id) && positive(run.run_attempt));
    evidence.push(await inspect(api, run));
  }
  return evidence;
}

export async function readPostMerge(repo: string, branch: Branch, api: API): Promise<PostMerge> {
  let tip: { commit: { sha: string; parents?: { sha: string }[]; commit?: { message?: string } } };
  try {
    tip = await api("branches/" + branch);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      if (branch === "develop") return readPostMerge(repo, "main", api);
      throw new BranchMissingError();
    }
    throw error;
  }
  const { commit } = tip;
  // Nihongo's semantic-release fast-forwards main with a single generated child.
  const semantic =
    repo === "nihongo-renshuu" &&
    branch === "main" &&
    commit.parents?.length === 1 &&
    commit.commit?.message?.startsWith("chore(release):");
  const sha = semantic ? commit.parents?.[0].sha : commit.sha;
  requireEvidence(validSha(sha));
  const prefix = "stitch-pc/post-" + branch + "-" + sha;
  let source = await workflows(api, repo, sha, branch, false);
  if (!source.length && repo !== "asaichi-coffee")
    source = await workflows(api, repo, sha, prefix, true);
  const ref = retryRef(repo, prefix, source);
  const retry = ref ? await workflows(api, repo, sha, ref, true) : [];
  const original = source.map((x) => x.workflow);
  if (retry.length) {
    const jobs = retry.flatMap((x) => x.workflow.jobs);
    requireEvidence(
      retry.every((x) => x.run.run_attempt === 1) &&
        jobs.every((j) => !j.runner || j.runner === "PC"),
    );
    if (retry.every((x) => x.workflow.state === "success")) {
      const names = (rows: Evidence[]) =>
        rows.flatMap((x) => x.workflow.jobs.map((j) => j.name)).sort();
      requireEvidence(
        JSON.stringify(names(source)) === JSON.stringify(names(retry)) &&
          jobs.every((j) => j.runner === "PC" && j.state === "success"),
      );
    }
    return { branch, sha, at: Date.now(), runs: retry.map((x) => x.workflow), original };
  }
  return { branch, sha, at: Date.now(), runs: original, original: [] };
}

export class PostMergeChecks {
  private latest = new Map<string, PostMerge>();
  constructor(private client: (repo: string) => API = postMergeAPI) {}
  private recordFailure(repo: string, branch: Branch, code: PostMergeErrorCode, at = Date.now()) {
    const previous = this.latest.get(repo);
    const error: PostMergeError = { code, at };
    if (previous) {
      this.latest.set(repo, {
        ...previous,
        branch: previous.sha ? previous.branch : branch,
        stale: true,
        error,
      });
    } else {
      this.latest.set(repo, {
        branch,
        sha: null,
        at: 0,
        stale: true,
        error,
        runs: [],
        original: [],
      });
    }
  }
  async refresh(repos: string[], publish: string[]) {
    for (const repo of this.latest.keys()) if (!repos.includes(repo)) this.latest.delete(repo);
    for (const repo of repos) {
      const branch: Branch = publish.includes(repo) ? "main" : "develop";
      if (githubRetryAt()) {
        this.recordFailure(repo, branch, "rate_limited");
        continue;
      }
      try {
        const entry = await readPostMerge(repo, branch, this.client(repo));
        this.latest.set(repo, entry);
      } catch (error) {
        this.recordFailure(repo, branch, classifyError(error));
      }
    }
  }
  snapshot(repos: string[], now = Date.now()): Record<string, PostMerge> {
    return Object.fromEntries(
      repos.flatMap((repo) => {
        const entry = this.latest.get(repo);
        if (!entry) return [];
        const expired = entry.at > 0 && now - entry.at > 420000;
        return [[repo, expired && !entry.stale ? { ...entry, stale: true } : entry]];
      }),
    );
  }
}
