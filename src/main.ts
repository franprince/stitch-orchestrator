import { mkdirSync } from "node:fs";
import { inspectConcurrency } from "./batch-limits";
import { parsePositiveInt, runBatchReviewCycle } from "./batch-review";
import { mapWithConcurrency } from "./concurrency";
import { github, githubCli } from "./github";
import { collect, Queue, type Repo, targets } from "./queue";
import { reviewCredentials } from "./review-model";
import { dispatch } from "./routine";

const pollMs = 900000;
const maxConcurrent = parsePositiveInt(process.env.REVIEW_CONCURRENCY, inspectConcurrency);
const timeoutMs = parsePositiveInt(process.env.GITHUB_TIMEOUT_MS, 30000);
const dir = process.env.DATA_DIR || "./data";
mkdirSync(dir, { recursive: true });
const q = new Queue(dir + "/queue.sqlite");
const repos = Object.keys(targets) as Repo[];
const [action, name, number, sha, flag] = Bun.argv.slice(2);
const repo = name as Repo;
const num = Number(number);

async function sync(r: Repo) {
  const api = process.env.GITHUB_TOKEN ? github(r, { timeoutMs }) : githubCli(r, timeoutMs);
  const rows = await collect(r, (page) =>
    api("pulls?state=open&base=" + targets[r] + "&per_page=100&page=" + page),
  );
  q.replace(r, rows);
  console.log(r, rows.length);
}
async function refresh() {
  let ok = true;
  await mapWithConcurrency(repos, Math.max(1, repos.length), async (r) => {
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
  const result = await runBatchReviewCycle({ q, repos, maxConcurrent, timeoutMs });
  for (const err of result.errors) console.error(err.repo, err.num ?? "", err.message);
  if (!result.ok) process.exitCode = 1;
} else if (action === "serve") {
  let healthy = false;
  async function poll() {
    const result = await runBatchReviewCycle({ q, repos, maxConcurrent, timeoutMs });
    for (const err of result.errors) console.error(err.repo, err.num ?? "", err.message);
    healthy = result.ok;
    setTimeout(poll, pollMs);
  }
  void poll();
  Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.PORT || 3180),
    fetch(req) {
      const { hostname, pathname: path } = new URL(req.url);
      // Stops a website from reading the private queue through DNS rebinding.
      if (!["127.0.0.1", "localhost"].includes(hostname))
        return new Response("Forbidden", { status: 403 });
      if (path === "/health") {
        // Also catches a poll that stopped running after a successful one.
        const ok = healthy && q.fresh(repos, 2 * pollMs);
        return Response.json({ healthy: ok }, { status: ok ? 200 : 503 });
      }
      if (path === "/queue")
        return Response.json(
          {
            syncs: q.db.query("SELECT * FROM syncs").all(),
            jobs: q.list(),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      return new Response("Not found", { status: 404 });
    },
  });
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
    const { id, token } = reviewCredentials(repo, "sonnet", process.env);
    const session = await dispatch(q, repo, num, sha, id, token, fetch, maxConcurrent);
    console.log("https://claude.ai/code/" + session);
  } else throw Error("Expected --fire or --done");
} else throw Error("Expected sync, cycle, serve, list or review REPO NUMBER SHA --fire|--done");
