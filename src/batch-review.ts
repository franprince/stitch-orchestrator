import { inspectConcurrency } from "./batch-limits";
import { mapWithConcurrency } from "./concurrency";
import { type API, github, githubCli } from "./github";
import { collect, type Job, type Pull, type Queue, type Repo, targets } from "./queue";
import { quota } from "./quota";
import { defaultRoutine } from "./review/contract";
import { githubFeedback } from "./review/github-review";
import { dispatchClaimed, isTriggerId } from "./review/routine";

type Feedback = Awaited<ReturnType<typeof githubFeedback>>;

const quotaWindowMs = 86_400_000;
type Controls = NonNullable<Parameters<typeof quota>[3]>;

function tableExists(db: Queue["db"], name: string) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name);
}

function readStops(db: Queue["db"]): string[] {
  if (!tableExists(db, "pauses")) return [];
  return db
    .query<{ scope: string }, []>("SELECT scope FROM pauses WHERE ended IS NULL")
    .all()
    .map((row) => row.scope);
}

function readControls(db: Queue["db"]): Controls | undefined {
  if (!tableExists(db, "review_controls")) return undefined;
  const row = db.query<{ data: string }, []>("SELECT data FROM review_controls WHERE id=1").get();
  if (!row) return undefined;
  return JSON.parse(row.data) as Controls;
}

function ensureDispatchHistoryTable(db: Queue["db"]) {
  db.run(`
    CREATE TABLE IF NOT EXISTS batch_review_dispatches(
      repo TEXT NOT NULL,
      num INTEGER NOT NULL,
      sha TEXT NOT NULL,
      started INTEGER NOT NULL,
      PRIMARY KEY(repo, num, sha)
    );
    CREATE INDEX IF NOT EXISTS idx_batch_review_dispatches_started
      ON batch_review_dispatches(started);
  `);
}

function recordDispatch(db: Queue["db"], repo: Repo, num: number, sha: string, started: number) {
  db.run(
    `INSERT INTO batch_review_dispatches(repo, num, sha, started)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(repo, num, sha) DO UPDATE SET started=excluded.started`,
    [repo, num, sha, started],
  );
}

function removeDispatch(db: Queue["db"], repo: Repo, num: number, sha: string, started: number) {
  db.run("DELETE FROM batch_review_dispatches WHERE repo=? AND num=? AND sha=? AND started=?", [
    repo,
    num,
    sha,
    started,
  ]);
}

function readQuotaHistory(db: Queue["db"], now: number): Array<{ repo: Repo; started: number }> {
  const cutoff = now - quotaWindowMs;
  const history: Array<{ repo: Repo; started: number }> = [];
  if (tableExists(db, "batches")) {
    const recent = db
      .query<{ repo: Repo; started: number }, [number]>(
        `SELECT json_extract(data, '$.repo') AS repo, json_extract(data, '$.started') AS started
         FROM batches
         WHERE json_extract(data, '$.started') > ?`,
      )
      .all(cutoff);
    history.push(...recent);
  }
  const hasDispatchHistory = tableExists(db, "batch_review_dispatches");
  if (hasDispatchHistory) {
    const recentDispatches = db
      .query<{ repo: Repo; started: number }, [number]>(
        `SELECT repo, started
         FROM batch_review_dispatches
         WHERE started > ?`,
      )
      .all(cutoff);
    history.push(...recentDispatches);
  }
  const inFlight = hasDispatchHistory
    ? db
        .query<{ repo: Repo }, []>(
          `SELECT j.repo
           FROM jobs j
           WHERE j.state IN ('starting','running','unknown')
             AND NOT EXISTS (
               SELECT 1 FROM batch_review_dispatches d
               WHERE d.repo = j.repo AND d.num = j.num AND d.sha = j.sha
             )`,
        )
        .all()
    : db
        .query<{ repo: Repo }, []>(
          "SELECT repo FROM jobs WHERE state IN ('starting','running','unknown')",
        )
        .all();
  for (const job of inFlight) {
    history.push({ repo: job.repo, started: now });
  }
  return history;
}

type CycleSnapshot = {
  pulls: Map<string, Pull>;
  feedback: Map<string, Feedback>;
};

type BatchReviewBaseOptions = {
  q: Queue;
  repos: readonly Repo[];
  maxConcurrent?: number;
  timeoutMs?: number;
  syncConcurrency?: number;
  env?: Record<string, string | undefined>;
  client?: (repo: Repo) => API;
  now?: () => number;
};

type BatchReviewOptions = BatchReviewBaseOptions &
  (
    | {
        request?: undefined;
        credentials?: (repo: Repo) => { id: string; token: string };
      }
    | {
        request: typeof fetch;
        credentials: (repo: Repo) => { id: string; token: string };
      }
  );

type BatchReviewResult = {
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
  if (options.request !== undefined && typeof options.credentials !== "function") {
    throw Error("Injected request transport requires explicit credentials");
  }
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
    ((r: Repo) => (process.env.GITHUB_TOKEN ? github(r, timeoutMs) : githubCli(r, timeoutMs)));
  const getCredentials = options.credentials ?? ((r: Repo) => defaultRoutine(r, env));
  const request = options.request ?? fetch;
  const getNow = options.now ?? Date.now;
  ensureDispatchHistoryTable(q.db);

  const isRepoPaused = (repo: Repo): boolean => {
    const stopped = readStops(q.db);
    if (stopped.includes("*") || stopped.includes(repo)) return true;
    return Boolean(readControls(q.db)?.paused);
  };

  const checkDispatchGate = (repo: Repo, now: number): "paused" | "quota" | undefined => {
    const stopped = readStops(q.db);
    const controls = readControls(q.db);
    if (stopped.includes("*") || stopped.includes(repo) || controls?.paused) {
      return "paused";
    }
    if (controls) {
      const history = readQuotaHistory(q.db, now);
      const budget = quota(history, [...repos], now, controls, stopped);
      if (!budget.order.includes(repo)) return "quota";
    }
    return undefined;
  };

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

  // 2. Capture one shared feedback snapshot during prefetch for eligible queued jobs.
  // Running jobs are routine review sessions whose completion cannot be inferred from external
  // GitHub reviews; they keep their concurrency slot until closed manually (--done).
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
    if (isRepoPaused(job.repo)) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: "paused" });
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

  // 3. Filter eligible queued PRs from the shared snapshot without any per-PR GitHub re-fetches.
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

  const reserveDispatch = q.db.transaction(
    (
      job: Job,
      now: number,
    ):
      | { status: "reserved" }
      | { status: "blocked"; reason: "paused" | "quota" }
      | { status: "busy" } => {
      const blockedReason = checkDispatchGate(job.repo, now);
      if (blockedReason) return { status: "blocked", reason: blockedReason };
      try {
        q.claim(job.repo, job.num, job.sha, maxConcurrent);
      } catch (err) {
        if (err instanceof Error && err.message === "Busy, draft, stale or already dispatched") {
          return { status: "busy" };
        }
        throw err;
      }
      recordDispatch(q.db, job.repo, job.num, job.sha, now);
      return { status: "reserved" };
    },
  );

  // 5. Dispatch eligible PRs through a barrier-free worker pool up to maxConcurrent across all repositories.
  await mapWithConcurrency(candidates, maxConcurrent, async (job) => {
    const now = getNow();
    const blockedReason = checkDispatchGate(job.repo, now);
    if (blockedReason) {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: blockedReason });
      return;
    }
    if (q.hasUnknown() || q.inFlightCount() >= maxConcurrent) return;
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
    if (!isTriggerId(creds.id) || !creds.token) {
      errors.push({
        repo: job.repo,
        num: job.num,
        message: "Missing routine credentials",
      });
      return;
    }
    const reservation = reserveDispatch.immediate(job, now);
    if (reservation.status === "blocked") {
      skipped.push({ repo: job.repo, num: job.num, sha: job.sha, reason: reservation.reason });
      return;
    }
    if (reservation.status === "busy") return;
    try {
      const session = await dispatchClaimed(
        q,
        job.repo,
        job.num,
        job.sha,
        creds.id,
        creds.token,
        request,
        () => removeDispatch(q.db, job.repo, job.num, job.sha, now),
      );
      dispatched.push({ repo: job.repo, num: job.num, sha: job.sha, session });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ repo: job.repo, num: job.num, message });
    }
  });

  return {
    ok: failedRepos.length === 0 && errors.length === 0,
    syncedRepos,
    failedRepos,
    completed,
    dispatched,
    skipped,
    errors,
    snapshot,
  };
}
