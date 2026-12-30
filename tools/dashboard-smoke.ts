// Copied only into the isolated smoke container. Gate GitHub replies across UI replacement.
import assert from "node:assert/strict";
import { Dashboard } from "../src/dashboard";
import { GitHubLogin } from "../src/oauth";
import { fullName, Queue } from "../src/queue";
import { Releases } from "../src/releases";
import { integrationPrefix } from "../src/review/contract";
import { type Batch, Worker } from "../src/worker";

const repo = "nihongo-renshuu";
const batch: Batch = {
  id: "smoke",
  repo,
  base_sha: "base",
  head: "result",
  pr: 2,
  attempt: 1,
  session: "review-1",
  started: Date.now(),
  state: "merging",
  items: [{ pr: 1, head_sha: "original", paths: ["src/example.ts"] }],
};
async function waitFor(name: string) {
  while (!(await Bun.file("/tmp/" + name).exists())) await Bun.sleep(50);
}
let closes = 0;
const worker = new Worker(new Queue("/tmp/queue.sqlite"), () => async (path, method) => {
  const source = path === "pulls/1";
  assert(source || path === "pulls/2");
  if (method === "PATCH" && source) {
    closes++;
    return {};
  }
  await waitFor(source ? "close" : "merged");
  return {
    merged: !source,
    state: source ? "open" : "closed",
    base: { ref: "develop" },
    head: {
      sha: source ? "original" : "result",
      ref: source ? "stitch/example" : integrationPrefix + "smoke",
      repo: { full_name: fullName(repo) },
    },
  };
});
worker.save(batch, "merging");
const dashboard = new Dashboard(
  worker,
  new Releases(worker.q.db),
  [repo],
  [],
  new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
);
dashboard.sessions.set("a".repeat(64), { csrf: "b".repeat(64), expires: Date.now() + 120000 });
Bun.serve({ port: 3180, fetch: (req) => dashboard.handle(req) });
await worker.tick([repo]);
assert.equal(closes, 1);
assert.equal(worker.budget([repo]).used, 1);
assert.equal(worker.all().length, 1);
assert.deepEqual(worker.findById(batch.id), { ...batch, state: "done" });
console.log("Batch complete with one reservation and one close");
