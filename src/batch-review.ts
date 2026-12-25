import { inspectConcurrency } from "./batch-limits";
import { mapWithConcurrency } from "./concurrency";
import { type API, github, githubCli } from "./github";
import { githubFeedback } from "./github-review";
import { collect, type Job, type Pull, type Queue, type Repo, targets } from "./queue";
import { reviewCredentials } from "./review-model";
import { dispatch } from "./routine";

export type Feedback = Awaited<ReturnType<typeof githubFeedback>>;

export type CycleSnapshot = {
  pulls: Map<string, Pull>;
  feedback: Map<string, Feedback>;
};

export type BatchReviewOptions = {
  q: Queue;
  repos: readonly Repo[];
  maxConcurrent?: number;
  timeoutMs?: number;
  syncConcurrency?: number;
  env?: Record<string, string | undefined>;
  client?: (repo: Repo) => API;
  credentials?: (repo: Repo) => { id: string; token: string };
  request?: typeof fetch;
};

export type BatchReviewResult = {
  ok: boolean;
  syncedRepos: Repo[];
  failedRepos: Repo[];
  completed: Array<{ repo: Repo; num: number; sha: string }>;
  dispatched: Array<{ repo: Repo; num: number; sha: string; session: string }>;
  skipped: Array<{ repo: Repo; num: number; sha: string; reason: string }>;
  errors: Array<{ repo: Repo; num?: number; message: string }>;
  snapshot: CycleSnapshot;
};

const pullKey = (repo: Repo, num: number) => `${repo}:${num}`;
const jobKey = (repo: Repo, num: number, sha: string) => `${repo}:${num}:${sha}`;

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export async function runBatchReviewCycle(options: BatchReviewOptions): Promise<BatchReviewResult> {
  const { q, repos } = options;
  const env = options.env ?? process.env;
  const maxConcurrent = Math.max(
    1,
    Math.floor(
      options.maxConcurrent ?? parsePositiveInt(env.REVIEW_CONCURRENCY, inspectConcurrency),
    ),
  );
  const timeoutMs = Math.max(
    1,
    Math.floor(options.timeoutMs ?? parsePositiveInt(env.GITHUB_TIMEOUT_MS, 30000)),
  );
  const syncConcurrency = Math.max(
    1,
    Math.floor(options.syncConcurrency ?? Math.max(1, repos.length)),
  );
  const getClient =
    options.client ??
    ((r: Repo) => (env.GITHUB_TOKEN ? github(r, { timeoutMs }) : githubCli(r, timeoutMs)));
  const getCredentials = options.credentials ?? ((r: Repo) => reviewCredentials(r, "sonnet", env));
  const request = options.request ?? fetch;

  const snapshot: CycleSnapshot = {
    pulls: new Map(),
    feedback: new Map(),
  };
  const syncedRepos: Repo[] = [];
  const failedRepos: Repo[] = [];
  const completed: BatchReviewResult["completed"] = [];
  const dispatched: BatchReviewResult["dispatched"] = [];
  const skipped: BatchReviewResult["skipped"] = [];
  const errors: BatchReviewResult["errors"] = [];
  const clients = new Map<Repo, API>();

  // 1. Sync configured repositories in parallel with conditional caching and explicit timeouts.
  await mapWithConcurrency(repos, syncConcurrency, async (repo) => {
    try {
      const api = getClient(repo);
      clients.set(repo, api);
      const rows = await collect(repo, (page) =>
        api("pulls?state=open&base=" + targets[repo] + "&per_page=100&page=" + page),
      );
      q.replace(repo, rows);
      for (const pull of rows) {
        snapshot.pulls.set(pullKey(repo, pull.number), pull);
      }
      syncedRepos.push(repo);
    } catch (err) {
      failedRepos.push(repo);
      errors.push({ repo, message: err instanceof Error ? err.message : String(err) });
    }
  });

  const syncedSet = new Set(syncedRepos);
  const jobs = q.list();

  // 2. Capture one shared feedback snapshot during prefetch for active running jobs and eligible queued jobs.
  const toPrefetch: Job[] = [];
  const seenKeys = new Set<string>();
  const addPrefetch = (job: Job) => {
    const key = jobKey(job.repo, job.num, job.sha);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    toPrefetch.push(job);
  };

  for (const job of jobs) {
    if (!syncedSet.has(job.repo)) continue;
    if (job.state === "running") {
      addPrefetch(job);
      continue;
    }
    if (job.state !== "queued") continue;
    const pull = snapshot.pulls.get(pullKey(job.repo, job.num));
    if (!pull || job.active !== 1) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: "closed" });
      continue;
    }
    if (pull.draft || job.draft === 1) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: "draft" });
      continue;
    }
    if (pull.head.sha !== job.sha) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: "force-pushed" });
      continue;
    }
    addPrefetch(job);
  }

  await mapWithConcurrency(toPrefetch, maxConcurrent, async (job) => {
    const api = clients.get(job.repo)!;
    try {
      const fb = await githubFeedback(api, { pr: job.num, head_sha: job.sha });
      snapshot.feedback.set(jobKey(job.repo, job.num, job.sha), fb);
    } catch (err) {
      errors.push({
        repo: job.repo,
        num: job.num,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 3. Reusing the shared snapshot, automatically complete commit-pinned running reviews and free their slots.
  for (const job of jobs) {
    if (job.state !== "running" || !syncedSet.has(job.repo)) continue;
    const fb = snapshot.feedback.get(jobKey(job.repo, job.num, job.sha));
    if (!fb || fb.verdict === undefined || fb.verdict === "pending") continue;
    q.finish(job.repo, job.num, job.sha, "done");
    completed.push({ repo: job.repo, num: job.num, sha: job.sha });
  }

  // 4. Filter eligible queued PRs from the shared snapshot without any per-PR GitHub re-fetches.
  const candidates: Job[] = [];
  for (const job of jobs) {
    if (job.state !== "queued" || !syncedSet.has(job.repo)) continue;
    const pull = snapshot.pulls.get(pullKey(job.repo, job.num));
    if (!pull || job.active !== 1 || pull.draft || job.draft === 1 || pull.head.sha !== job.sha)
      continue;
    const fb = snapshot.feedback.get(jobKey(job.repo, job.num, job.sha));
    if (!fb) continue;
    if (fb.requested) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: "changes-requested" });
      continue;
    }
    if (fb.verdict !== undefined) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: "already-reviewed" });
      continue;
    }
    candidates.push(job);
  }

  // 5. Dispatch eligible PRs through a barrier-free worker pool up to maxConcurrent across all repositories.
  await mapWithConcurrency(candidates, maxConcurrent, async (job) => {
    if (q.inFlightCount() >= maxConcurrent) return;
    let creds: { id: string; token: string };
    try {
      creds = getCredentials(job.repo);
    } catch (err) {
      errors.push({
        repo: job.repo,
        num: job.num,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    try {
      const session = await dispatch(
        q,
        job.repo,
        job.num,
        job.sha,
        creds.id,
        creds.token,
        request,
        maxConcurrent,
      );
      dispatched.push({ repo: job.repo, num: job.num, sha: job.sha, session });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== "Busy, draft, stale or already dispatched") {
        errors.push({ repo: job.repo, num: job.num, message });
      }
    }
  });

  return {
    ok: failedRepos.length === 0,
    syncedRepos,
    failedRepos,
    completed,
    dispatched,
    skipped,
    errors,
    snapshot,
  };
}
