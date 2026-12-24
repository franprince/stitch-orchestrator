import { expect, test } from "bun:test";
import type { API } from "./github";
import { maintainPulls } from "./pr-maintenance";
import { fullName, Queue } from "./queue";
import { type Batch, Worker } from "./worker";

const repo = "asaichi-coffee",
  dest = { full_name: fullName(repo) };
const id = "a".repeat(32),
  head = "b".repeat(40);
function setup() {
  const q = new Queue();
  const items = [1, 2].map((pr) => ({
    pr,
    branch: "stitch/task-" + pr,
    head_sha: String(pr).repeat(40),
    paths: ["file" + pr],
  }));
  const batch: Batch = {
    repo,
    id,
    state: "superseded",
    pr: 3,
    session: "ok",
    attempt: 1,
    head,
    reviewVerdict: "ok",
    items,
    base_sha: "c".repeat(40),
    started: Date.now(),
  };
  const integration = {
    number: 3,
    user: { login: "franprince" },
    state: "open",
    merged: false,
    draft: false,
    auto_merge: null,
    comments: 0,
    review_comments: 0,
    requested_teams: [],
    requested_reviewers: [] as string[],
    labels: [] as { name: string }[],
    head: { ref: "claude/stitch-" + id, sha: head, repo: dest },
    base: { ref: "develop", repo: dest },
    title: "feat: integrate Stitch #1, #2",
    body:
      "Stitch batch " + id + "\n" + items.map((i) => "#" + i.pr + " " + i.head_sha + "\n").join(""),
  };
  const sources = items.map((i) => ({
    ...integration,
    number: i.pr,
    head: { ...integration.head, ref: i.branch, sha: i.head_sha },
    state: "closed",
    merged: true,
  }));
  const nextId = "d".repeat(32);
  const next = {
    ...integration,
    number: 4,
    body: integration.body.replace(id, nextId),
    head: { ...integration.head, ref: "claude/stitch-" + nextId, sha: "e".repeat(40) },
    state: "closed",
    merged: true,
  };
  const live = {
    ...sources[0],
    state: "open",
    merged: false,
    number: 7,
    created_at: new Date().toISOString(),
  };
  const config = { lost: false, review: false, changed: false, second: false, close: false };
  const writes: string[] = [];
  let reads = 0;
  const api: API = async (path, method, data) => {
    if (path.endsWith("&page=1") && path.startsWith("pulls?")) {
      return [
        integration,
        ...Array(99).fill({ ...integration, head: { ...integration.head, ref: "feature/manual" } }),
      ];
    }
    if (path.endsWith("&page=2")) {
      config.second = true;
      return [
        live,
        { ...live, number: 8, head: { ...live.head, repo: { full_name: "fork/repo" } } },
      ];
    }
    if (path === "pulls/1" || path === "pulls/2") return sources[Number(path.slice(-1)) - 1];
    if (path === "pulls/4") return next;
    if (path.startsWith("pulls/3/reviews?"))
      return config.review ? [{ state: "CHANGES_REQUESTED" }] : [];
    if (path === "pulls/3" && !method) {
      if (++reads > 1 && config.changed)
        return { ...integration, head: { ...integration.head, sha: "9".repeat(40) } };
      return integration;
    }
    if (method) {
      writes.push(method + " " + path + " " + JSON.stringify(data));
      config.close = config.second;
      if (config.lost) throw Error("lost");
      return { ...integration, state: "closed" };
    }
    throw Error("Unexpected " + path);
  };
  const boot = () => new Worker(q, () => api);
  boot().save(batch, "superseded");
  const mergedReplacement = () =>
    boot().save({ ...batch, pr: 4, id: nextId, head: next.head.sha, previous_pr: 3 }, "done");
  return {
    q,
    config,
    sources,
    live,
    integration,
    next,
    batch,
    writes,
    boot,
    mergedReplacement,
    run: () => maintainPulls(boot(), repo),
  };
}

test("maintenance reads all pages, syncs Stitch sources at quota and retires an integration only once", async () => {
  const s = setup();
  s.boot().controls.change(new URLSearchParams("action=save&revision=0&limit=1"), [repo]);
  expect(await s.run()).toEqual([3]);
  expect(s.config.close).toBeTrue();
  expect(s.q.list().map((j) => j.num)).toEqual([7]);
  expect(await s.run()).toEqual([]);
  expect(s.writes).toEqual(['PATCH pulls/3 {"state":"closed"}']);
  expect(s.boot().findById(id)).toEqual(s.batch);
});

test("a closed source requires delivery via a matching, merged replacement", async () => {
  const s = setup();
  s.sources[1].merged = false;
  expect(await s.run()).toEqual([]);
  s.mergedReplacement();
  s.next.merged = false;
  expect(await s.run()).toEqual([]);
  s.next.merged = true;
  s.next.head.sha = head;
  expect(await s.run()).toEqual([]);
  s.next.head.sha = "e".repeat(40);
  expect(await s.run()).toEqual([3]);
});

test("a lost close response stays reserved through restart", async () => {
  const s = setup();
  s.config.lost = true;
  await s.run();
  await s.run();
  expect(s.writes).toHaveLength(1);
});

test("no cleanup of unverified, changing, paused, rejected or still needed integrations", async () => {
  for (const issue of [
    "draft",
    "title",
    "body",
    "source",
    "open",
    "branch",
    "review",
    "pending",
    "auto",
    "author",
    "fork",
    "paused",
    "race",
    "label",
    "active",
    "direct",
    "untracked",
  ]) {
    const s = setup();
    const p = s.integration;
    if (issue === "draft") p.draft = true;
    if (issue === "title") p.title = "edited";
    if (issue === "body") p.body = "edited";
    if (issue === "source") s.sources[1].head.ref = "stitch/other";
    if (issue === "open") s.sources[0].state = "open";
    if (issue === "branch") p.base = { ...p.base, ref: "main" };
    if (issue === "review") s.config.review = true;
    if (issue === "pending") p.requested_reviewers.push("reviewer");
    if (issue === "auto") Object.assign(p, { auto_merge: {} });
    if (issue === "author") p.user.login = "someone";
    if (issue === "fork") p.head.repo = { full_name: "other/repo" };
    if (issue === "paused")
      s.q.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [repo, Date.now()]);
    if (issue === "race") s.config.changed = true;
    if (issue === "label") p.labels.push({ name: "rejected" });
    if (issue === "active") s.boot().save(s.batch, "checking");
    if (issue === "direct")
      s.boot().save(
        { ...s.batch, direct: { branch: "stitch/original", tree: head, result: head } },
        "superseded",
      );
    if (issue === "untracked") s.q.db.run("DELETE FROM batches");
    expect(await s.run()).toEqual([]);
    expect(s.writes).toEqual([]);
  }
});

test("a newer planning snapshot wins when inventory reads overlap", async () => {
  const s = setup();
  const worker = s.boot();
  const api = worker.client(repo);
  worker.client = () => async (path, method, body) => {
    if (path.endsWith("&page=2")) s.q.replace(repo, [{ ...s.live, number: 92 }]);
    return api(path, method, body);
  };
  await maintainPulls(worker, repo);
  expect(s.q.list().map((j) => j.num)).toEqual([92]);
});
