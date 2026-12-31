import { mkdirSync } from "node:fs";
import { inspectConcurrency } from "./batch-limits";
import { parsePositiveInt, runBatchReviewCycle } from "./batch-review";
import { mapWithConcurrency } from "./concurrency";
import { github, githubCli } from "./github";
import { Queue, type Repo, targets } from "./queue";
import { defaultRoutine, sessionURL } from "./review/contract";

import { dispatch } from "./review/routine";
import { createSyncer, parseSyncConcurrency } from "./sync";

const pollMs = 900000;

type MainBaseDeps = {
  env?: Record<string, string | undefined>;
  q?: Queue;
  repos?: Repo[];
  syncRepo?: (r: Repo, q: Queue, timeoutMs: number) => Promise<void>;
  runCycle?: typeof runBatchReviewCycle;
  serve?: (opts: {
    hostname: string;
    port: number;
    fetch: (req: Request) => Response | Promise<Response>;
  }) => unknown;
  schedule?: (fn: () => void, ms: number) => unknown;
};

type MainDeps = MainBaseDeps &
  (
    | {
        dispatchReview?: undefined;
        credentials?: (repo: Repo) => { id: string; token: string };
      }
    | {
        dispatchReview: typeof dispatch;
        credentials: (repo: Repo) => { id: string; token: string };
      }
  );

export async function runMain(argv = Bun.argv.slice(2), deps: MainDeps = {}) {
  if (deps.dispatchReview !== undefined && typeof deps.credentials !== "function") {
    throw Error("Injected dispatchReview requires explicit credentials");
  }
  const env = deps.env ?? process.env;
  const maxConcurrent = parsePositiveInt(env.REVIEW_CONCURRENCY, inspectConcurrency);
  const timeoutMs = parsePositiveInt(env.GITHUB_TIMEOUT_MS, 30000);
  const syncConcurrency = parseSyncConcurrency(env.SYNC_CONCURRENCY);
  let q = deps.q;
  if (!q) {
    const dir = env.DATA_DIR || "./data";
    mkdirSync(dir, { recursive: true });
    q = new Queue(dir + "/queue.sqlite");
  }
  const repos = deps.repos ?? (Object.keys(targets) as Repo[]);
  const [action, name, number, sha, flag] = argv;
  const repo = name as Repo;
  const num = Number(number);
  const runCycle = deps.runCycle ?? runBatchReviewCycle;
  const dispatchReview = deps.dispatchReview ?? dispatch;
  const serve = deps.serve ?? ((opts) => Bun.serve(opts));
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const syncer = createSyncer(q, {
    concurrency: syncConcurrency,
    client: (r) => (process.env.GITHUB_TOKEN ? github(r, timeoutMs) : githubCli(r, timeoutMs)),
    onSync: (r, count) => console.log(r, count),
    onError: (r, e) => console.error(r, String(e)),
  });
  async function sync(r: Repo) {
    if (deps.syncRepo) {
      await deps.syncRepo(r, q!, timeoutMs);
      return;
    }
    await syncer.sync(r);
  }
  async function refresh() {
    if (!deps.syncRepo) return (await syncer.refresh(repos)).ok;
    let ok = true;
    await mapWithConcurrency(repos, syncConcurrency, async (r) => {
      try {
        await sync(r);
      } catch (e) {
        ok = false;
        console.error(r, String(e));
      }
    });
    return ok;
  }
  if (action === "sync") {
    if (!(await refresh())) process.exitCode = 1;
  } else if (action === "cycle") {
    const result = await runCycle({
      q,
      repos,
      maxConcurrent,
      timeoutMs,
      syncConcurrency,
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(deps.credentials !== undefined ? { credentials: deps.credentials } : {}),
    });
    for (const err of result.errors) console.error(err.repo, err.num ?? "", err.message);
    if (!result.ok) process.exitCode = 1;
  } else if (action === "serve") {
    let healthy = false;
    async function poll() {
      healthy = await refresh();
      schedule(poll, pollMs);
    }
    const initialPoll = poll();
    serve({
      hostname: "127.0.0.1",
      port: Number(env.PORT || 3180),
      fetch(req) {
        const { hostname, pathname: path } = new URL(req.url);
        // Stops a website from reading the private queue through DNS rebinding.
        if (!["127.0.0.1", "localhost"].includes(hostname))
          return new Response("Forbidden", { status: 403 });
        if (path === "/health") {
          // Also catches a poll that stopped running after a successful one.
          const ok = healthy && q!.fresh(repos, 2 * pollMs);
          return Response.json({ healthy: ok }, { status: ok ? 200 : 503 });
        }
        if (path === "/queue")
          return Response.json(
            {
              syncs: q!.db.query("SELECT * FROM syncs").all(),
              jobs: q!.list(),
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        return new Response("Not found", { status: 404 });
      },
    });
    await initialPoll;
  } else if (action === "list") {
    for (const j of q.list())
      console.log(
        j.repo,
        j.num,
        j.sha,
        (j.draft ? "draft" : j.state) + (j.active ? "" : " (outdated)"),
        j.session || "",
      );
  } else if (
    action === "review" &&
    repos.includes(repo) &&
    Number.isSafeInteger(num) &&
    /^[0-9a-f]{40}$/.test(sha)
  ) {
    if (flag === "--done") {
      q.finish(repo, num, sha, "done");
    } else if (flag === "--fire") {
      await sync(repo);
      const { id, token } = deps.credentials ? deps.credentials(repo) : defaultRoutine(repo, env);
      const session = await dispatchReview(q, repo, num, sha, id, token);
      console.log(sessionURL(session));
    } else throw Error("Expected --fire or --done");
  } else throw Error("Expected sync, cycle, serve, list or review REPO NUMBER SHA --fire|--done");
}

if (import.meta.main) {
  await runMain();
}
