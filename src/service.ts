import { GitHubLogin } from "./oauth";
import { Dashboard } from "./dashboard";
import { statusResponse } from "./health";
import { feedback } from "./stitch";
import { mkdirSync } from "node:fs";
import { Queue, targets, type Repo } from "./queue";
import { Worker } from "./worker";
import { Releases } from "./releases";
const [cmd, repo, version] = Bun.argv.slice(2);
const dir = process.env.DATA_DIR || "./data";
mkdirSync(dir, { recursive: true });
const worker = new Worker(new Queue(dir + "/queue.sqlite"));
const releases = new Releases(worker.q.db);
const enabled = (process.env.ENABLED_REPOS || "")
  .split(",")
  .filter(Boolean) as Repo[];
if (enabled.some((r) => !Object.hasOwn(targets, r)))
  throw Error("Invalid repo");
const batches = (process.env.BATCH_REPOS ?? enabled.join(","))
  .split(",")
  .filter(Boolean) as Repo[];
if (batches.some((r) => !enabled.includes(r)))
  throw Error("Invalid BATCH_REPOS");
const releaseRepos = (process.env.RELEASE_REPOS || "")
  .split(",")
  .filter(Boolean) as Repo[];
if (releaseRepos.some((r) => !enabled.includes(r)))
  throw Error("Invalid RELEASE_REPOS");
if (cmd === "release") {
  if (!version || !Object.hasOwn(targets, repo))
    throw Error("Expected release REPO VERSION");
  if (!releaseRepos.includes(repo as Repo)) throw Error("Release not enabled");
  if (!releases.enqueue(repo as Repo, version))
    throw Error("Already requested or release pending");
  console.log("Manual release queued", repo, version);
} else if (cmd === "status") {
  console.log(releases.list());
  console.log(
    worker.all().map(({ repo, id, state, pr, session, message }) => ({
      repo,
      id,
      state,
      pr,
      session,
      message,
    })),
  );
} else if (cmd === "serve") {
  const panel = new Dashboard(
    worker,
    releases,
    enabled,
    releaseRepos,
    new GitHubLogin({
      client: process.env.GITHUB_CLIENT_ID || "",
      key: process.env.GITHUB_CLIENT_SECRET || "",
      owner: process.env.DASHBOARD_OWNER_ID || "",
    }),
    batches,
  );
  if (process.env.GITHUB_TOKEN && panel.login.ready)
    void panel.metrics.poll(enabled);
  Bun.serve({
    maxRequestBodySize: 4096,
    hostname: "0.0.0.0",
    port: 3180,
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/dashboard")
        ? panel.handle(req)
        : statusResponse(req, panel.lastTick),
  });
  console.log(
    "Batches",
    batches.join(","),
    "Nightly 23:00 America/Argentina/Buenos_Aires",
    releaseRepos.join(","),
  );
  async function run() {
    try {
      if (!process.env.GITHUB_TOKEN || !enabled.length) {
        console.log("Paused: credentials or enabled repositories missing");
      } else {
        await releases.tick(releaseRepos);
        const publishing = new Set(
          releases
            .list()
            .filter((x) =>
              ["creating", "checking", "merging"].includes(x.state),
            )
            .map((x) => x.repo),
        );
        await worker.tick(batches.filter((r) => !publishing.has(r)));
        panel.lastTick = Date.now();
        console.log("Worker tick complete");
        const token = process.env.STITCH_ACCESS_TOKEN;
        if (token)
          for (const b of worker.all().filter((b) => b.state === "done")) {
            const ws =
              process.env[
                b.repo.toUpperCase().replaceAll("-", "_") + "_STITCH_WORKSPACE"
              ];
            if (ws) await feedback(worker.q.db, b, ws, token);
          }
      }
    } catch (e) {
      console.error(e instanceof Error ? e.message : "worker error");
    } finally {
      setTimeout(run, 120000);
    }
  }
  await run();
} else throw Error("Unknown command");
