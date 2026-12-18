import { mkdirSync } from "node:fs";
import { slug, collect, Queue, targets, type Repo } from "./queue";
import { dispatch } from "./routine";

const dir = process.env.DATA_DIR || "./data";
mkdirSync(dir, { recursive: true });
const q = new Queue(dir + "/queue.sqlite");
const repos = Object.keys(targets) as Repo[];
const [action, name, number, sha, flag] = Bun.argv.slice(2);
const repo = name as Repo;
const num = Number(number);

async function sync(r: Repo) {
  const rows = await collect(r, async (page) => {
    const path =
      "repos/franprince/" +
      slug(r) +
      "/pulls?state=open&base=" +
      targets[r] +
      "&per_page=100&page=" +
      page;
    if (!process.env.GITHUB_TOKEN) {
      const proc = Bun.spawn(["gh", "api", path], {
        stdout: "pipe",
        stderr: "inherit",
      });
      const raw = await new Response(proc.stdout).text();
      if (await proc.exited) throw Error("gh api failed");
      return JSON.parse(raw);
    }
    const res = await fetch("https://api.github.com/" + path, {
      headers: { Authorization: "Bearer " + process.env.GITHUB_TOKEN },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw Error("GitHub HTTP " + res.status);
    return res.json();
  });
  q.replace(r, rows);
  console.log(r, rows.length);
}
async function refresh() {
  let ok = true;
  for (const r of repos) {
    try {
      await sync(r);
    } catch (e) {
      ok = false;
      console.error(r, String(e));
    }
  }
  return ok;
}
if (action === "sync") {
  if (!(await refresh())) process.exitCode = 1;
} else if (action === "serve") {
  let healthy = false;
  async function poll() {
    healthy = await refresh();
    setTimeout(poll, 900000);
  }
  void poll();
  Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.PORT || 3180),
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/health")
        return Response.json({ healthy }, { status: healthy ? 200 : 503 });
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
      j.draft ? "draft" : j.state,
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
    const prefix = repo.toUpperCase().replaceAll("-", "_");
    const session = await dispatch(
      q,
      repo,
      num,
      sha,
      process.env[prefix + "_ROUTINE_ID"] || "",
      process.env[prefix + "_ROUTINE_TOKEN"] || "",
    );
    console.log("https://claude.ai/code/" + session);
  } else throw Error("Expected --fire or --done");
} else
  throw Error(
    "Expected sync, serve, list or review REPO NUMBER SHA --fire|--done",
  );
