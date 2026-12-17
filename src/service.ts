import { feedback } from "./stitch";
import { mkdirSync } from "node:fs";
import { Queue, targets, type Repo } from "./queue";
import { Worker } from "./worker";
import { release } from "./github";
const [cmd, repo, version] = Bun.argv.slice(2);
const dir = process.env.DATA_DIR || "./data";
mkdirSync(dir, { recursive: true });
const worker = new Worker(new Queue(dir + "/queue.sqlite"));
const enabled = (process.env.ENABLED_REPOS || "")
  .split(",")
  .filter(Boolean) as Repo[];
if (enabled.some((r) => !Object.hasOwn(targets, r)))
  throw Error("Invalid repo");
if (cmd === "release") {
  if (!version || !Object.hasOwn(targets, repo))
    throw Error("Expected release REPO VERSION");
  console.log(await release(repo as Repo, version));
} else if (cmd === "status") {
  console.log(
    worker
      .all()
      .map(({ repo, id, state, pr, session, message }) => ({
        repo,
        id,
        state,
        pr,
        session,
        message,
      })),
  );
} else if (cmd === "serve") {
  async function run() {
    try {
      if (!process.env.GITHUB_TOKEN || !enabled.length) {
        console.log("Paused: credentials or enabled repositories missing");
      } else {
        await worker.tick(enabled);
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
