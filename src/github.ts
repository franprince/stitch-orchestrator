import { prRunsPath, runJobsPath } from "./ci-config";
import { GITHUB_OWNER } from "./config";
import { jobLog } from "./dependency-log";
import { reviewable } from "./eligibility";
import { ownRepo } from "./loop-api";
import { projectProfile } from "./project-profiles";
import { fullName, type Repo, slug, targets } from "./queue";
import { apiQuotas } from "./review/api-quotas";
import { reviewCommand, routineRead, selectionRead } from "./review/contract";

export type API = (path: string, method?: string, body?: object) => Promise<any>;
const repoPath = (repo: Repo, path: string) => "repos/" + fullName(repo) + (path ? "/" + path : "");

// Keep write authority at the GitHub boundary. The planner never selects
// a reviewer or a project from a list of credentials.
export function publicationAccess(
  repo: string,
  writer?: (repo: string) => boolean,
  workflow?: string | null,
) {
  const protectedPR = repo === ownRepo;
  const externalWriter = !protectedPR && !!writer?.(repo) && !workflow;
  return {
    protectedPR,
    externalWriter,
    handoff: protectedPR || externalWriter,
    combine: !protectedPR && (!!workflow || externalWriter),
    synchronize: !protectedPR && projectProfile(repo).preparation === "verify",
  };
}

export function github(repo: Repo): API {
  if (repo === ownRepo || !Object.hasOwn(targets, repo)) throw Error("Unknown repo");
  return repository(repo);
}

// Manual conflict resolution never registers the orchestrator as a batch
// target. No operation here can merge a PR or update develop.
export function conflictAPI(repo: Repo, pr: number, request = fetch): API {
  if ((repo !== ownRepo && !Object.hasOwn(targets, repo)) || !Number.isSafeInteger(pr) || pr < 1)
    throw Error("Invalid conflict target");
  const api = repository(repo, request);
  const pull = "pulls/" + pr;
  let ref: string | undefined;
  return async (path, method = "GET", body) => {
    if (method === "GET" && path === pull) {
      const result = await api(path);
      const branch = result.head?.ref;
      ref =
        result.head?.repo?.full_name === fullName(repo) &&
        typeof branch === "string" &&
        branch.startsWith("stitch/") &&
        !branch.includes("..") &&
        !branch.includes("\\")
          ? "git/refs/heads/" + branch.split("/").map(encodeURIComponent).join("/")
          : undefined;
      return result;
    }
    if (
      method === "GET" &&
      (path === "branches/develop" ||
        path === pull + "/reviews?per_page=100" ||
        (path.startsWith(pull + "/reviews?per_page=100&page=") &&
          /^[1-9]\d*$/.test(path.slice((pull + "/reviews?per_page=100&page=").length))) ||
        /^compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}\?per_page=1$/.test(path) ||
        /^git\/(commits|blobs)\/[a-f0-9]{40}$/.test(path) ||
        /^git\/trees\/[a-f0-9]{40}\?recursive=1$/.test(path))
    )
      return api(path);
    if (method === "POST" && (path === "git/trees" || path === "git/commits"))
      return api(path, method, body);
    const update = body as { sha?: string; force?: boolean };
    if (
      method === "PATCH" &&
      ref &&
      path === ref &&
      update?.force === false &&
      /^[a-f0-9]{40}$/.test(update.sha ?? "")
    )
      return api(ref, method, { sha: update.sha, force: false });
    throw Error("Invalid conflict operation");
  };
}

// Shared read allowlist for PR-scoped clients.
function pullRead(pr: number): (path: string) => boolean {
  const pull = "pulls/" + pr;
  const reads = new Set([
    pull,
    "branches/develop",
    "issues/" + pr + "/comments?per_page=100",
    "issues/" + pr + "/comments?per_page=100&page=2",
    "issues/" + pr + "/comments?per_page=100&page=3",
    pull + "/reviews?per_page=100",
    pull + "/comments?per_page=100",
  ]);
  const files = new RegExp("^" + pull + "/files[?]per_page=100(&page=[23])?$");
  return (path: string) =>
    reads.has(path) ||
    routineRead(path) ||
    files.test(path) ||
    /^compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}\?per_page=1$/.test(path) ||
    /^actions\/runs\/[1-9]\d*\/(?:attempts\/[1-9]\d*\/)?jobs\?per_page=100$/.test(path);
}

// Never register the worker's own repository as a general-purpose target.
// This client can read one PR and post only the fixed review command.
export function orchestratorReviewAPI(pr: number, request?: typeof fetch): API {
  if (!Number.isSafeInteger(pr) || pr < 1) throw Error("Invalid PR");
  const api = repository(ownRepo, request);
  const comments = "issues/" + pr + "/comments";
  const sharedRead = pullRead(pr);
  return async (path, method = "GET", body) => {
    if (
      method === "GET" &&
      (sharedRead(path) ||
        /^contents\/biome\.json\?ref=[a-f0-9]{40}$/.test(path) ||
        /^git\/trees\/[a-f0-9]{40}\?recursive=1$/.test(path) ||
        /^contents\/\.github\/workflows\/(?:ci|container-release)\.yml\?ref=[a-f0-9]{40}$/.test(
          path,
        ) ||
        /^actions\/runs\?event=pull_request&head_sha=[a-f0-9]{40}&per_page=100$/.test(path))
    )
      return api(path);
    if (
      method === "POST" &&
      path === comments &&
      (body as { body?: string })?.body === reviewCommand
    )
      return api(comments, "POST", { body: reviewCommand });
    throw Error("Invalid orchestrator review operation");
  };
}

// GitHub merges the PR's base into its source branch, never a force update.
export async function refreshOrchestratorPR(pr: number, sha: string, request = fetch) {
  if (!Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/.test(sha))
    throw Error("Invalid refresh target");
  return repository(ownRepo, request)("pulls/" + pr + "/update-branch", "PUT", {
    expected_head_sha: sha,
  });
}

// Separate from the review client. GitHub enforces the expected head atomically.
export async function mergeOrchestratorPR(pr: number, sha: string, request = fetch) {
  if (!Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/.test(sha))
    throw Error("Invalid merge target");
  return repository(ownRepo, request)("pulls/" + pr + "/merge", "PUT", {
    sha,
    merge_method: "merge",
  });
}

export class GitHubError extends Error {
  constructor(
    public status: number,
    method: string,
    path: string,
    public acceptedPermissions?: string | null,
  ) {
    super(method + " " + path.split("?")[0] + " HTTP " + status);
  }
}

const refusalStatuses = [401, 403, 404, 422, 429];

export function isGitHubRefusal(error: unknown, extra: readonly number[] = []): boolean {
  return (
    error instanceof GitHubError &&
    (refusalStatuses.includes(error.status) || extra.includes(error.status))
  );
}

// Share the REST limit across repositories. GraphQL dashboard syncs have their
// own quota and must keep running while REST waits for GitHub's reset.
let restToken: string | undefined;
let retryAt = 0;
const validators = new Map<string, { etag: string; json: string }>();

export function githubRetryAt() {
  return restToken === process.env.GITHUB_TOKEN && retryAt > Date.now() ? retryAt : 0;
}

function observeQuota(res: Response) {
  const now = Date.now();
  const exhausted = res.headers?.get("x-ratelimit-remaining") === "0";
  const reset = Number(res.headers?.get("x-ratelimit-reset")) * 1000;
  const after = Number(res.headers?.get("retry-after")) * 1000;
  const limited = res.status === 429 || (res.status === 403 && (exhausted || after > 0));
  if (!limited && !exhausted) return;
  const until = Math.max(
    exhausted && Number.isFinite(reset) ? reset : 0,
    limited && Number.isFinite(after) && after > 0 ? now + after : 0,
  );
  const next = until > now ? until + 1000 : now + 60_000;
  if (next > retryAt) {
    retryAt = next;
    console.warn("GitHub REST quota exhausted until", new Date(next).toISOString());
  }
}

// The optional inventory fallback only needs conditional GETs, even for
// imports that have no branch writer. Share the normal REST quota guard.
export function priorityActions(
  repo: string,
  request: typeof fetch,
  signal: AbortSignal,
  env: Record<string, string | undefined>,
) {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo)) throw Error("Invalid project");
  const api = repository(repo, request, true, signal, env);
  return {
    runs: (head: string) => {
      if (!/^[a-f0-9]{40}$/.test(head)) throw Error("Invalid head");
      return api(prRunsPath(head));
    },
    jobs: (id: number) => {
      if (!Number.isSafeInteger(id) || id < 1) throw Error("Invalid run");
      return api(runJobsPath(id));
    },
  };
}

function repository(
  repo: Repo,
  request?: typeof fetch,
  cacheReads = false,
  signal?: AbortSignal,
  env: Record<string, string | undefined> = process.env,
): API {
  return async (path, method = "GET", body) => {
    const token = env.GITHUB_TOKEN;
    if (!token) throw Error("Missing GITHUB_TOKEN");
    if (restToken !== token) {
      restToken = token;
      retryAt = 0;
      validators.clear();
    }
    if (retryAt > Date.now()) throw new GitHubError(429, method, path);
    const log = method === "GET" && /^actions\/jobs\/[1-9]\d*\/logs$/.test(path);
    const key = repoPath(repo, path);
    const revalidate =
      method === "GET" &&
      (cacheReads || /^(pulls[/?]|branches\/develop$|issues\/\d+\/comments)/.test(path));
    const cached = revalidate ? validators.get(key) : undefined;
    const res = await (request ?? fetch)("https://api.github.com/" + key, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        ...(cached && { "If-None-Match": cached.etag }),
      },
      redirect: log ? "manual" : "error",
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ?? AbortSignal.timeout(30000),
    });
    apiQuotas.observe("GitHub REST", res);
    if (restToken === token) observeQuota(res);
    if (log && res.status === 302) return jobLog(res, request ?? fetch);
    // Reuse evidence only when GitHub has just confirmed that it is current.
    if (cached && res.status === 304) return JSON.parse(cached.json);
    if (!res.ok)
      throw new GitHubError(
        res.status,
        method,
        path,
        res.headers?.get("x-accepted-github-permissions"),
      );
    const etag = revalidate && res.headers?.get("etag");
    if (etag && res.status === 200) {
      const json = await res.text();
      const result = JSON.parse(json);
      if (restToken === token && json.length <= 128 * 1024) {
        validators.delete(key);
        if (validators.size >= 128) validators.delete(validators.keys().next().value!);
        validators.set(key, { etag, json });
      }
      return result;
    }
    return res.status === 204 ? null : res.json();
  };
}

export function githubCli(repo: Repo, timeout = 30000): API {
  if (repo === ownRepo || !Object.hasOwn(targets, repo)) throw Error("Unknown repo");
  return async (path, method = "GET", body) => {
    const args = ["gh", "api", "--method", method, repoPath(repo, path)];
    if (body) args.push("--input", "-");
    const signal = AbortSignal.timeout(timeout);
    const proc = Bun.spawn(args, {
      stdin: body ? new Blob([JSON.stringify(body)]) : "ignore",
      stdout: "pipe",
      stderr: "inherit",
      signal,
      killSignal: "SIGKILL",
    });
    const label = method + " " + path.split("?")[0] + " gh api";
    try {
      // A child of gh may keep the pipe open even after gh exits.
      const stdout = proc.stdout.pipeThrough(new TransformStream(), { signal });
      const [output, code] = await Promise.all([new Response(stdout).text(), proc.exited]);
      if (code) throw Error(label + " failed");
      return output.trim() ? JSON.parse(output) : null;
    } catch (error) {
      if (signal.aborted || proc.signalCode) throw Error(label + " killed or timed out");
      throw error;
    }
  };
}

const AUTHORIZED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const DECISIVE_STATES = new Set(["CHANGES_REQUESTED", "APPROVED", "DISMISSED"]);
const REVIEW_ASSOCIATIONS = new Set([
  ...AUTHORIZED_ASSOCIATIONS,
  "NONE",
  "CONTRIBUTOR",
  "FIRST_TIMER",
  "FIRST_TIME_CONTRIBUTOR",
  "MANNEQUIN",
]);
const DEFAULT_MAX_REVIEW_PAGES = 10;

export type ReviewCheckOptions = {
  blockPending?: boolean;
  ownerId?: string | number;
  maxPages?: number;
};

type DecisiveReview = {
  reviewerId: number;
  state: string;
  id?: number;
  submittedAt?: number;
  index: number;
};

function normalizeOwnerId(ownerId?: string | number): string | null {
  if (ownerId === undefined || ownerId === null) return null;
  const trimmed = String(ownerId).trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

export async function changesRequested(
  api: API,
  pr: number,
  options: ReviewCheckOptions = {},
): Promise<boolean> {
  const maxPages = options.maxPages ?? DEFAULT_MAX_REVIEW_PAGES;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) return true;
  const ownerId = normalizeOwnerId(
    options.ownerId !== undefined ? options.ownerId : process.env.DASHBOARD_OWNER_ID,
  );

  const decisive: DecisiveReview[] = [];
  let index = 0;

  for (let page = 1; page <= maxPages; page++) {
    const rows = await api(`pulls/${pr}/reviews?per_page=100&page=${page}`);
    if (!Array.isArray(rows)) return true;

    for (const review of rows) {
      if (
        !review ||
        typeof review !== "object" ||
        typeof review.state !== "string" ||
        typeof review.author_association !== "string"
      )
        return true;

      if (review.user !== null && review.user !== undefined && typeof review.user !== "object")
        return true;

      const userId =
        typeof review.user?.id === "number" && Number.isSafeInteger(review.user.id)
          ? review.user.id
          : null;

      if (!REVIEW_ASSOCIATIONS.has(review.author_association)) return true;
      if (options.blockPending && review.state === "PENDING") return true;
      if (!DECISIVE_STATES.has(review.state)) {
        if (review.state === "COMMENTED" || review.state === "PENDING") continue;
        return true;
      }
      if (userId === null || userId < 1) return true;
      const authorized =
        AUTHORIZED_ASSOCIATIONS.has(review.author_association) ||
        (ownerId !== null && userId !== null && String(userId) === ownerId);

      if (authorized) {
        const parsedSubmitted =
          typeof review.submitted_at === "string" ? Date.parse(review.submitted_at) : Number.NaN;
        if (review.submitted_at != null && !Number.isFinite(parsedSubmitted)) return true;
        decisive.push({
          reviewerId: userId,
          state: review.state,
          id: typeof review.id === "number" && Number.isFinite(review.id) ? review.id : undefined,
          submittedAt: Number.isFinite(parsedSubmitted) ? parsedSubmitted : undefined,
          index,
        });
      }
      index++;
    }

    if (rows.length < 100) {
      const allHaveSubmittedAt = decisive.every((r) => r.submittedAt !== undefined);
      const allHaveId = decisive.every((r) => r.id !== undefined);
      if (allHaveSubmittedAt) {
        decisive.sort(
          (a, b) =>
            a.submittedAt! - b.submittedAt! || (allHaveId ? a.id! - b.id! : 0) || a.index - b.index,
        );
      } else if (allHaveId) {
        decisive.sort((a, b) => a.id! - b.id! || a.index - b.index);
      }

      const latestByReviewer = new Map<number, string>();
      for (const r of decisive) {
        latestByReviewer.set(r.reviewerId, r.state);
      }
      for (const state of latestByReviewer.values()) {
        if (state === "CHANGES_REQUESTED") return true;
      }
      return false;
    }
  }

  // Exceeded maxPages without reaching the last page — fail closed.
  return true;
}

const loopChecks = `query LoopChecks($repo: String!, $pr: Int!) {
  repository(owner: "${GITHUB_OWNER}", name: $repo) {
    nameWithOwner
    ref(qualifiedName: "refs/heads/develop") { target { oid } }
    pullRequest(number: $pr) {
      number state isDraft baseRefName headRefOid headRefName mergeable mergeStateStatus
      commits(last: 1) {
        nodes { commit { oid status { state } statusCheckRollup { state } } }
      }
    }
  }
}`;

// Selection has no PR and needs only the transport parent and result commit.
export function selectionAPI(repo: string): API {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo)) throw Error("Invalid Loop repository");
  const api = repository(repo);
  return (path, method = "GET", body) => {
    if (
      method !== "GET" ||
      body !== undefined ||
      !(path === "branches/develop" || selectionRead(path) || /^commits\/[a-f0-9]{40}$/.test(path))
    )
      throw Error("Invalid selection read");
    return api(path);
  };
}

export type LoopPullAPI = API & {
  confirmNoChecks?: (base: string, branch: string) => Promise<boolean>;
  confirmGreen?: (base: string, branch: string, onRestricted?: () => void) => Promise<boolean>;
};

// This is a capability for one artifact of a selected Loop workspace. It
// cannot register a batch target, change refs, or write to another PR.
export function loopPullAPI(repo: string, pr: number, sha: string, request = fetch): LoopPullAPI {
  if (
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo) ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    !/^[a-f0-9]{40}$/.test(sha)
  )
    throw Error("Invalid Loop PR");
  const api = repository(repo, request);
  const pull = "pulls/" + pr;
  const sharedRead = pullRead(pr);
  const reads = new Set([
    "actions/workflows?per_page=100",
    prRunsPath(sha),
    "commits/" + sha + "/check-runs?per_page=100",
    "commits/" + sha + "/statuses?per_page=100",
  ]);
  // Only follow immutable objects reached from the comparison for this
  // PR. Never expose general blob reads to the scoped client.
  const compared = new Set<string>();
  const objects = new Set<string>();
  const object = /^[a-f0-9]{40}$/;
  const scoped: LoopPullAPI = async (path, method = "GET") => {
    if (
      method === "GET" &&
      (sharedRead(path) ||
        reads.has(path) ||
        objects.has(path) ||
        /^contents\/\.github\/workflows\/[\w.-]+\.ya?ml\?ref=[a-f0-9]{40}$/.test(path))
    ) {
      const data = await api(path);
      if (!data) return data;
      if (
        path === "compare/" + data.base_commit?.sha + "..." + sha + "?per_page=1" &&
        object.test(data.merge_base_commit?.sha) &&
        Array.isArray(data.files)
      ) {
        objects.add("git/commits/" + data.base_commit.sha);
        objects.add("git/commits/" + data.merge_base_commit.sha);
        for (const f of data.files)
          if (typeof f.filename === "string" && reviewable(f.filename)) compared.add(f.filename);
      } else if (path === "git/commits/" + data.sha && object.test(data.tree?.sha)) {
        objects.add("git/trees/" + data.tree.sha + "?recursive=1");
      } else if (
        path === "git/trees/" + data.sha + "?recursive=1" &&
        data.truncated === false &&
        Array.isArray(data.tree)
      ) {
        for (const f of data.tree)
          if (
            compared.has(f.path) &&
            f.type === "blob" &&
            f.mode === "100644" &&
            object.test(f.sha)
          )
            objects.add("git/blobs/" + f.sha);
      }
      return data;
    }
    if (
      method === "PUT" &&
      path === pull + "/update-branch" &&
      repo !== ownRepo &&
      projectProfile(repo).preparation === "verify"
    )
      return api(path, method, { expected_head_sha: sha });
    if (method === "PUT" && path === pull + "/merge" && repo !== ownRepo)
      return api(path, method, { sha, merge_method: "merge" });
    if (method === "PATCH" && path === pull) return api(path, method, { state: "closed" });
    throw Error("Invalid Loop operation");
  };
  const confirm = async (
    base: string,
    branch: string,
    green: boolean,
    onRestricted?: () => void,
  ) => {
    const token = process.env.GITHUB_TOKEN;
    if (!token || githubRetryAt()) return false;
    const res = await request("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ query: loopChecks, variables: { repo: slug(repo), pr } }),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    apiQuotas.observe("GitHub GraphQL", res);
    if (!res.ok) return false;
    const json = await res.json();
    const project = json?.data?.repository;
    const p = project?.pullRequest;
    const nodes = p?.commits?.nodes;
    const commit = nodes?.[0]?.commit;
    const current =
      project?.nameWithOwner === fullName(repo) &&
      project.ref?.target?.oid === base &&
      p?.number === pr &&
      p.state === "OPEN" &&
      p.isDraft === false &&
      p.baseRefName === "develop" &&
      p.headRefName === branch &&
      p.headRefOid === sha &&
      p.mergeable === "MERGEABLE" &&
      p.mergeStateStatus === "CLEAN" &&
      Array.isArray(nodes) &&
      nodes.length === 1 &&
      commit?.oid === sha;
    if (!current) return false;
    // Only the rollup itself may be hidden. Other errors or an explicit
    // negative result are never a substitute for the exact PR snapshot.
    if (json.errors !== undefined && !(Array.isArray(json.errors) && !json.errors.length)) {
      const path = [
        "repository",
        "pullRequest",
        "commits",
        "nodes",
        0,
        "commit",
        "statusCheckRollup",
      ];
      if (
        green &&
        Array.isArray(json.errors) &&
        json.errors.length === 1 &&
        json.errors[0]?.type === "FORBIDDEN" &&
        JSON.stringify(json.errors[0].path) === JSON.stringify(path) &&
        commit.statusCheckRollup === null &&
        (commit.status === null || commit.status?.state === "SUCCESS")
      )
        onRestricted?.();
      return false;
    }
    return green
      ? (commit.status === null || commit.status?.state === "SUCCESS") &&
          commit.statusCheckRollup?.state === "SUCCESS"
      : commit.status === null && commit.statusCheckRollup === null;
  };
  scoped.confirmNoChecks = (base, branch) => confirm(base, branch, false);
  scoped.confirmGreen = (base, branch, onRestricted) => confirm(base, branch, true, onRestricted);
  return scoped;
}

// A registered project may have no general batch writer. Restrict this
// capability to dependency maintenance and never accept model-provided text.
export function dependencyAPI(repo: string, request = fetch): API {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo)) throw Error("Invalid project");
  const api = repository(repo, request);
  return (path, method = "GET", body) => {
    if (
      method === "GET" &&
      !body &&
      (routineRead(path) ||
        path === "labels/stitch-ci" ||
        /^(pulls[/?]|branches\/develop$|actions\/|compare\/|contents\/)/.test(path)) &&
      !path.includes("/../")
    )
      return api(path);
    const value = body as Record<string, unknown> | undefined;
    const sha = value?.sha ?? value?.expected_head_sha;
    if (method === "PUT" && typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha)) {
      if (/^pulls\/[1-9]\d*\/merge$/.test(path) && value?.sha === sha)
        return api(path, method, { sha, merge_method: "merge" });
      if (/^pulls\/[1-9]\d*\/update-branch$/.test(path) && value?.expected_head_sha === sha)
        return api(path, method, { expected_head_sha: sha });
    }
    if (method === "PATCH" && /^pulls\/[1-9]\d*$/.test(path) && value?.state === "closed")
      return api(path, method, { state: "closed" });
    if (
      method === "POST" &&
      /^issues\/[1-9]\d*\/comments$/.test(path) &&
      (value?.body === "@dependabot rebase" || value?.body === "@dependabot recreate")
    )
      return api(path, method, { body: value.body });
    if (method === "DELETE" && /^issues\/[1-9]\d*\/labels\/stitch-ci$/.test(path) && !body)
      return api(path, method);
    if (
      method === "POST" &&
      /^issues\/[1-9]\d*\/labels$/.test(path) &&
      Array.isArray(value?.labels) &&
      value.labels.length === 1 &&
      value.labels[0] === "stitch-ci"
    )
      return api(path, method, { labels: ["stitch-ci"] });
    if (method === "POST" && path === "labels" && value?.name === "stitch-ci")
      return api(path, method, {
        name: "stitch-ci",
        color: "2451A4",
        description: "Validar el PR individual revisado por Stitch",
      });
    throw Error("Invalid dependency operation");
  };
}

// Discovery may inspect a new import without granting a batch or PR writer.
export function projectAPI(repo: string): API {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo)) throw Error("Invalid project");
  const api = repository(repo, fetch, true);
  return (path, method = "GET", body) => {
    if (
      method !== "GET" ||
      body ||
      !(
        path === "" ||
        path === "branches/develop" ||
        path === "actions/workflows?per_page=100" ||
        /^contents\/\.github\/workflows\/stitch-ci\.yml\?ref=[a-f0-9]{40}$/.test(path)
      )
    )
      throw Error("Invalid project read");
    return api(path);
  };
}

// Dashboard reads include the orchestrator and imported projects without granting a writer.
export function postMergeAPI(repo: string, request = fetch): API {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo)) throw Error("Invalid project");
  const api = repository(repo, request, true);
  return (path, method = "GET", body) => {
    if (
      method !== "GET" ||
      body ||
      !/^(branches\/(main|develop)|git\/commits\/[a-f0-9]{40}|actions\/runs(\?event=push&(head_sha=[a-f0-9]{40}|branch=stitch-pc%2F[\w-]+)&per_page=100|\/[1-9]\d*\/attempts\/[1-9]\d*\/jobs\?per_page=100))$/.test(
        path,
      )
    )
      throw Error("Invalid post-merge read");
    return api(path);
  };
}

// Only the integration namespace is writable. Never modify a source branch or develop.
export function batchPublisher(repo: string, id: string, request = fetch): API {
  if (repo === ownRepo || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(repo) || !/^[a-f0-9]{32}$/.test(id))
    throw Error("Invalid group");
  const api = repository(repo, request);
  const branch = "stitch/integration-" + id;
  const ref = "refs/heads/" + branch;
  return (path, method = "GET", body) => {
    const data = body as Record<string, unknown> | undefined;
    if (
      (method === "GET" &&
        (path === "branches/develop" ||
          path === "git/ref/heads/" + branch ||
          /^git\/commits\/[a-f0-9]{40}$/.test(path) ||
          /^git\/trees\/[a-f0-9]{40}\?recursive=1$/.test(path) ||
          /^contents\/\.github\/workflows\/stitch-ci\.yml\?ref=[a-f0-9]{40}$/.test(path))) ||
      (method === "POST" &&
        (path === "git/trees" ||
          path === "git/commits" ||
          (path === "git/refs" && data?.ref === ref && /^[a-f0-9]{40}$/.test(String(data.sha))) ||
          (path === "pulls" && data?.head === branch && data.base === "develop")))
    )
      return api(path, method, body);
    throw Error("Invalid integration operation");
  };
}

// Read-only Actions variable lookup for a repository's 1-hour direct PC billing window.
export function billingVariableAPI(repo: Repo, request = fetch): API {
  const api = repository(repo, request, true);
  return (path, method = "GET", body) => {
    if (method !== "GET" || body || path !== "actions/variables/STITCH_PC_BILLING")
      throw Error("Invalid billing variable read");
    return api(path);
  };
}
