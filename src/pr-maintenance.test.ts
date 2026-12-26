import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import type { API } from "./github";
import { GitHubLogin } from "./oauth";
import { maintainPulls, resumeStranded } from "./pr-maintenance";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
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
    "append",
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
    if (issue === "append") p.body += "Keep this integration open";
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

test("a verified Vercel preview is routine activity on a delivered integration", async () => {
  const s = setup();
  const records = s.integration.body.trimEnd().split("\n").slice(1);
  s.integration.body = [
    "Stitch batch " + id,
    "",
    "Notes",
    "",
    "<details>",
    "<summary>Commits de origen</summary>",
    "",
    "```text",
    ...records,
    "```",
    "",
    "</details>",
  ].join("\r\n");
  s.integration.comments = 1;
  const worker = s.boot();
  const api = worker.client(repo);
  worker.client = () => async (path, method, body) =>
    path === "issues/3/comments?per_page=100"
      ? [{ user: { login: "vercel[bot]", id: 35613825, type: "Bot" }, body: "[vc]: #preview" }]
      : api(path, method, body);
  expect(await maintainPulls(worker, repo)).toEqual([3]);
});

test("legacy origins end at EOF and predate persisted branch names", async () => {
  const s = setup();
  s.integration.body = s.integration.body.trimEnd();
  s.next.body = s.next.body.trimEnd();
  for (const item of s.batch.items) Reflect.deleteProperty(item, "branch");
  s.boot().save(s.batch, "superseded");
  s.sources[0].merged = false;
  s.mergedReplacement();
  expect(await s.run()).toEqual([3]);
});

test("only tracked integrations get a read-only dashboard row and a reason when cleanup waits", async () => {
  const s = setup();
  s.sources[0].state = "open";
  await s.run();
  const worker = s.boot();
  const panel = new Dashboard(
    worker,
    new Releases(s.q.db),
    [repo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [repo],
  );
  const row = panel.prDetail(repo, 3)?.pr;
  expect(row).toMatchObject({ batchId: id, processing: { status: "blocked" }, canMerge: false });
  expect(row?.processing?.reason).toContain("origen");
  expect(row?.reviewAction).toBeUndefined();
  expect(row?.resolution).toBeUndefined();
  expect(row?.conflictFix).toBeUndefined();
  expect(panel.snapshot("test").rows).toEqual([]);
  expect(panel.listPRs(new URLSearchParams("state=integration")).items.map((r) => r.num)).toEqual([
    3,
  ]);
  expect(panel.metrics.openPullRows(repo)).toEqual([]);
  expect(worker.q.list().map((r) => r.num)).toEqual([7]);
  s.sources[0].state = "closed";
  await s.run();
  expect(panel.prDetail(repo, 3)).toBeNull();
});

test("a spoofed preview or a new human comment prevents cleanup", async () => {
  for (const change of ["account", "type", "marker", "discussion"]) {
    const s = setup();
    s.integration.comments = 1;
    const worker = s.boot();
    const api = worker.client(repo);
    let reads = 0;
    worker.client = () => async (path, method, body) => {
      if (!path.startsWith("issues/3/comments?")) return api(path, method, body);
      const user = {
        login: "vercel[bot]",
        type: change === "type" ? "User" : "Bot",
        id: change === "account" ? 1 : 35613825,
      };
      const preview = { user, body: change === "marker" ? "Other" : "[vc]: #preview" };
      if (change === "discussion" && ++reads === 2)
        return [preview, { user: { login: "human" }, body: "Wait" }];
      return [preview];
    };
    await maintainPulls(worker, repo);
    expect(s.writes).toEqual([]);
  }
});

test("a legacy verdict requires the matching result, session, parent and scope", async () => {
  const s = setup();
  delete s.batch.reviewVerdict;
  const worker = s.boot();
  worker.save(s.batch, "superseded");
  const api = worker.client(repo);
  const result = {
    sha: head,
    parents: [{ sha: s.batch.base_sha }],
    files: ["file1", "file2"].map((filename) => ({ filename, patch: "+change" })),
    stats: { total: 2 },
    commit: { message: "Stitch-Result: " + id + " ok\nClaude-Session: https://claude.ai/code/ok" },
  };
  let commit = result;
  worker.client = () => async (path, method, body) =>
    path === "commits/" + head ? commit : api(path, method, body);
  for (const bad of [
    { commit: { message: result.commit.message.replace(" ok", " blocked") } },
    { commit: { message: result.commit.message.replace("/ok", "/other") } },
    { parents: [{ sha: head }] },
    { files: result.files.slice(1) },
  ]) {
    commit = { ...result, ...bad };
    expect(await maintainPulls(worker, repo)).toEqual([]);
    expect(s.writes).toEqual([]);
  }
  commit = result;
  expect(await maintainPulls(worker, repo)).toEqual([3]);
});

test("newer sources require verified ancestry and delivery of the new revision", async () => {
  const s = setup();
  const worker = s.boot();
  const api = worker.client(repo);
  const old = s.sources[0].head.sha;
  const latest = "f".repeat(40);
  s.sources[0].head.sha = latest;
  s.sources[0].merged = false;
  const comparison = {
    status: "ahead",
    behind_by: 0,
    base_commit: { sha: old },
    merge_base_commit: { sha: old },
  };
  worker.client = () => async (path, method, body) =>
    path === "compare/" + old + "..." + latest + "?per_page=1"
      ? comparison
      : api(path, method, body);
  s.mergedReplacement();
  expect(await maintainPulls(worker, repo)).toEqual([]);
  s.batch.items[0].head_sha = latest;
  s.next.body = s.next.body.replace(old, latest);
  s.mergedReplacement();
  comparison.merge_base_commit.sha = head;
  expect(await maintainPulls(worker, repo)).toEqual([]);
  comparison.merge_base_commit.sha = old;
  comparison.status = "diverged";
  expect(await maintainPulls(worker, repo)).toEqual([]);
  expect(s.writes).toEqual([]);
  comparison.status = "ahead";
  expect(await maintainPulls(worker, repo)).toEqual([3]);
});

test("modified integration PR preserves originating batch link without inflating open or unassigned counts", async () => {
  const s = setup();
  s.sources[0].state = "open";
  s.integration.head.sha = "e".repeat(40);
  await s.run();
  const worker = s.boot();
  const panel = new Dashboard(
    worker,
    new Releases(s.q.db),
    [repo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [repo],
  );
  const detail = panel.prDetail(repo, 3);
  expect(detail?.pr).toMatchObject({
    integration: true,
    modified: true,
    originBatchId: id,
    processing: { status: "manual" },
  });
  expect(detail?.pr.batchId).toBeUndefined();
  expect(detail?.batch?.id).toBe(id);

  const snap = panel.snapshot("test");
  expect(snap.summary[repo]).toMatchObject({
    open: 0,
    unassigned: 0,
    integrations: 1,
  });
  expect(snap.charts[repo].open.total).toBe(0);
  expect(panel.listPRs(new URLSearchParams("loose=1")).items).toEqual([]);
  expect(panel.listPRs(new URLSearchParams("state=open")).items).toEqual([]);
  expect(panel.listPRs(new URLSearchParams("category=open")).items).toEqual([]);
  const integrationList = panel.listPRs(new URLSearchParams("state=integration"));
  expect(integrationList.items.map((r) => r.num)).toEqual([3]);
  expect(integrationList.batches[id]?.id).toBe(id);
});

test("only a verified stranded source from a conflicting superseded integration returns to planning", async () => {
  for (const mode of ["safe", "changed", "review", "clean", "newer", "paused", "base"]) {
    const s = setup();
    const worker = s.boot();
    const source = { ...s.live, number: 1 };
    s.q.replace(repo, [source]);
    worker.save(s.batch, "superseded");
    if (mode === "newer") s.mergedReplacement();
    s.config.changed = mode === "changed";
    s.config.review = mode === "review";
    Object.assign(s.integration, {
      mergeable: mode === "clean",
      mergeable_state: mode === "clean" ? "clean" : "dirty",
    });
    const resume = () =>
      resumeStranded(
        worker,
        s.batch,
        1,
        source.head.sha,
        s.batch.base_sha,
        () => mode !== "paused",
      );
    Object.assign(s.sources[0], source);
    const client = worker.client(repo);
    worker.client = () => async (path, method, data) => {
      if (path === "branches/develop")
        return { commit: { sha: mode === "base" ? head : s.batch.base_sha } };
      if (path.startsWith("pulls/1/reviews?")) return [];
      return client(path, method, data);
    };
    expect(await resume()).toBe(mode === "safe");
    expect(s.q.list()[0].state).toBe(
      mode === "safe" ? "queued" : mode === "newer" ? "done" : "superseded",
    );
    expect(s.writes).toEqual([]);
  }
});
