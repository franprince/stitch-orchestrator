import { createLimiter } from "./concurrency";
import { type API, github, githubCli } from "./github";
import { collect, type Queue, type Repo, targets } from "./queue";

export const DEFAULT_SYNC_CONCURRENCY = 4;

export type SyncOptions = {
  concurrency?: number;
  client?: (repo: Repo) => API;
  onSync?: (repo: Repo, count: number, committed: boolean) => void;
  onError?: (repo: Repo, error: unknown) => void;
};

export type SyncResult = {
  repo: Repo;
  ok: boolean;
  count?: number;
  committed?: boolean;
  error?: unknown;
};

export type RefreshResult = {
  ok: boolean;
  results: SyncResult[];
};

export function parseSyncConcurrency(raw?: string): number {
  if (!raw) return DEFAULT_SYNC_CONCURRENCY;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : DEFAULT_SYNC_CONCURRENCY;
}

export function createSyncer(q: Queue, options: SyncOptions = {}) {
  const maxConcurrency = Math.max(
    1,
    Math.floor(options.concurrency ?? DEFAULT_SYNC_CONCURRENCY) || 1,
  );
  const client =
    options.client ?? ((repo: Repo) => (process.env.GITHUB_TOKEN ? github(repo) : githubCli(repo)));
  const limit = createLimiter(maxConcurrency);
  const serializeWrite = createLimiter(1);
  const nextSeq = new Map<Repo, number>();
  const committedSeq = new Map<Repo, number>();

  async function sync(repo: Repo): Promise<{ count: number; committed: boolean }> {
    return limit(async () => {
      const seq = (nextSeq.get(repo) ?? 0) + 1;
      nextSeq.set(repo, seq);
      const api = client(repo);
      const rows = await collect(repo, (page) =>
        api("pulls?state=open&base=" + targets[repo] + "&per_page=100&page=" + page),
      );
      const committed = await serializeWrite(async () => {
        if ((committedSeq.get(repo) ?? 0) >= seq) return false;
        q.replace(repo, rows);
        committedSeq.set(repo, seq);
        return true;
      });
      options.onSync?.(repo, rows.length, committed);
      return { count: rows.length, committed };
    });
  }

  async function refresh(repos: readonly Repo[], concurrency?: number): Promise<RefreshResult> {
    const batchLimit =
      concurrency !== undefined && concurrency < maxConcurrency
        ? createLimiter(concurrency)
        : undefined;
    const run = async (repo: Repo): Promise<SyncResult> => {
      try {
        const { count, committed } = await sync(repo);
        return { repo, ok: true, count, committed };
      } catch (error) {
        options.onError?.(repo, error);
        return { repo, ok: false, error };
      }
    };
    const results = await Promise.all(
      repos.map((repo) => (batchLimit ? batchLimit(() => run(repo)) : run(repo))),
    );
    return { ok: results.every((r) => r.ok), results };
  }

  return { sync, refresh };
}
