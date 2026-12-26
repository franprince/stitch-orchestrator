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

test("retire blocks closing when an initial human comment is replaced by a valid preview without changing comment count", async () => {
  const s = setup();
  s.integration.comments = 1;
  const worker = s.boot();
  const api = worker.client(repo);
  let replacedWithPreview = false;
  let commentReads = 0;
  let sourceReads = 0;
  worker.client = () => async (path, method, body) => {
    if (path === "pulls/1" || path === "pulls/2") {
      sourceReads++;
      replacedWithPreview = true;
    }
    if (path === "issues/3/comments?per_page=100") {
      commentReads++;
      return replacedWithPreview
        ? [{ user: { login: "vercel[bot]", id: 35613825, type: "Bot" }, body: "[vc]: #preview" }]
        : [{ user: { login: "human", id: 2, type: "User" }, body: "Wait" }];
    }
    return api(path, method, body);
  };
  expect(await maintainPulls(worker, repo)).toEqual([]);
  expect(s.writes).toEqual([]);
  expect(commentReads).toBe(1);
  expect(sourceReads).toBe(0);
  expect(
    s.q.db
      .query("SELECT 1 FROM pr_retirements WHERE repo=? AND pr=? AND head=?")
      .get(repo, 3, head),
  ).toBeNull();
  const saved = s.q.db
    .query<{ data: string }, [string]>("SELECT data FROM open_integrations WHERE repo=?")
    .get(repo);
  const [row] = JSON.parse(saved!.data);
  expect(row.processing.status).toBe("manual");
  expect(row.processing.reason).toContain("comentarios");
});

test("maintainPulls evaluates candidates concurrently with cap 3 and preserves candidate order", async () => {
  const q = new Queue();
  const openPulls: any[] = [];
  const pullsByNum = new Map<number, any>();
  const delays = new Map<number, number>([
    [101, 25],
    [102, 5],
    [103, 20],
    [104, 15],
    [105, 5],
  ]);
  const willClose = new Set([101, 103, 105]);
  let inFlight = 0;
  let peak = 0;

  const api: API = async (path, method) => {
    if (path.startsWith("pulls?state=open&per_page=100&page=1")) return openPulls;
    const match = /^pulls\/(\d+)$/.exec(path);
    if (match) {
      const pr = Number(match[1]);
      if (delays.has(pr) && !method) {
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        await Bun.sleep(delays.get(pr)!);
        inFlight--;
      }
      const row = pullsByNum.get(pr);
      if (!row) throw Error("Missing PR " + path);
      if (method === "PATCH") return { ...row, state: "closed" };
      return row;
    }
    if (path.includes("/reviews?")) return [];
    throw Error("Unexpected " + path);
  };

  const worker = new Worker(q, () => api);
  for (const pr of [101, 102, 103, 104, 105]) {
    const srcPr = pr + 100;
    const batchId = String(pr).padEnd(32, "a");
    const batchHead = String(pr).padEnd(40, "b");
    const srcSha = String(srcPr).padEnd(40, "1");
    const items = [{ pr: srcPr, branch: `stitch/task-${srcPr}`, head_sha: srcSha, paths: ["a"] }];
    const batch: Batch = {
      repo,
      id: batchId,
      state: "superseded",
      pr,
      session: "ok",
      attempt: 1,
      head: batchHead,
      reviewVerdict: "ok",
      items,
      base_sha: "c".repeat(40),
      started: Date.now(),
    };
    worker.save(batch, "superseded");
    const integration = {
      number: pr,
      user: { login: "franprince" },
      state: "open",
      merged: false,
      draft: false,
      auto_merge: null,
      comments: 0,
      review_comments: 0,
      requested_teams: [],
      requested_reviewers: [],
      labels: [],
      head: { ref: "claude/stitch-" + batchId, sha: batchHead, repo: dest },
      base: { ref: "develop", repo: dest },
      title: `feat: integrate Stitch #${srcPr}`,
      body: `Stitch batch ${batchId}\n#${srcPr} ${srcSha}\n`,
    };
    openPulls.push(integration);
    pullsByNum.set(pr, integration);
    pullsByNum.set(srcPr, {
      number: srcPr,
      state: willClose.has(pr) ? "closed" : "open",
      merged: willClose.has(pr),
      head: { ref: `stitch/task-${srcPr}`, sha: srcSha, repo: dest },
      base: { ref: "develop", repo: dest },
    });
  }

  const closed = await maintainPulls(worker, repo);
  expect(closed).toEqual([101, 103, 105]);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(3);
  const saved = q.db
    .query<{ data: string }, [string]>("SELECT data FROM open_integrations WHERE repo=?")
    .get(repo);
  expect(JSON.parse(saved!.data).map((row: { num: number }) => row.num)).toEqual([102, 104]);
});

test("delivered checks sources concurrently with cap 4, deduplicates replacements, and stops early", async () => {
  const q = new Queue();
  const items = Array.from({ length: 6 }, (_, i) => ({
    pr: 10 + i,
    branch: `stitch/task-${10 + i}`,
    head_sha: String(10 + i).padEnd(40, "1"),
    paths: [`file-${i}`],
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
  const nextId = "d".repeat(32);
  const nextHead = "e".repeat(40);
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
    requested_reviewers: [],
    labels: [],
    head: { ref: "claude/stitch-" + id, sha: head, repo: dest },
    base: { ref: "develop", repo: dest },
    title: "feat: integrate Stitch " + items.map((i) => "#" + i.pr).join(", "),
    body:
      "Stitch batch " + id + "\n" + items.map((i) => "#" + i.pr + " " + i.head_sha + "\n").join(""),
  };
  const next = {
    ...integration,
    number: 4,
    state: "closed",
    merged: true,
    head: { ref: "claude/stitch-" + nextId, sha: nextHead, repo: dest },
    body: integration.body.replace(id, nextId),
  };

  let inFlight = 0;
  let peak = 0;
  let replacementFetches = 0;
  const api: API = async (path, method) => {
    if (path.startsWith("pulls?state=open&per_page=100&page=1")) return [integration];
    if (path === "pulls/3")
      return method === "PATCH" ? { ...integration, state: "closed" } : integration;
    if (path === "pulls/4") {
      replacementFetches++;
      await Bun.sleep(10);
      return next;
    }
    if (path.startsWith("pulls/3/reviews?")) return [];
    const match = /^pulls\/(\d+)$/.exec(path);
    if (match) {
      const pr = Number(match[1]);
      const item = items.find((i) => i.pr === pr)!;
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      await Bun.sleep(10);
      inFlight--;
      return {
        number: pr,
        state: "closed",
        merged: false,
        head: { ref: item.branch, sha: item.head_sha, repo: dest },
        base: { ref: "develop", repo: dest },
      };
    }
    throw Error("Unexpected " + path);
  };

  const worker = new Worker(q, () => api);
  worker.save(batch, "superseded");
  worker.save({ ...batch, id: nextId, pr: 4, head: nextHead, previous_pr: 3 }, "done");

  expect(await maintainPulls(worker, repo)).toEqual([3]);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(replacementFetches).toBe(1);

  // Early stop: when the first source is open, remaining sources past the initial window are not scheduled.
  const q2 = new Queue();
  const manyItems = Array.from({ length: 10 }, (_, i) => ({
    pr: 20 + i,
    branch: `stitch/task-${20 + i}`,
    head_sha: String(20 + i).padEnd(40, "2"),
    paths: [`file-${i}`],
  }));
  const batch2: Batch = { ...batch, items: manyItems };
  const integration2 = {
    ...integration,
    title: "feat: integrate Stitch " + manyItems.map((i) => "#" + i.pr).join(", "),
    body:
      "Stitch batch " +
      id +
      "\n" +
      manyItems.map((i) => "#" + i.pr + " " + i.head_sha + "\n").join(""),
  };
  let sourceFetches = 0;
  const api2: API = async (path) => {
    if (path.startsWith("pulls?state=open&per_page=100&page=1")) return [integration2];
    if (path === "pulls/3") return integration2;
    const match = /^pulls\/(\d+)$/.exec(path);
    if (match) {
      sourceFetches++;
      const pr = Number(match[1]);
      const item = manyItems.find((i) => i.pr === pr)!;
      await Bun.sleep(pr === 20 ? 2 : 15);
      return {
        number: pr,
        state: pr === 20 ? "open" : "closed",
        merged: pr !== 20,
        head: { ref: item.branch, sha: item.head_sha, repo: dest },
        base: { ref: "develop", repo: dest },
      };
    }
    throw Error("Unexpected " + path);
  };
  const worker2 = new Worker(q2, () => api2);
  worker2.save(batch2, "superseded");
  expect(await maintainPulls(worker2, repo)).toEqual([]);
  expect(sourceFetches).toBeLessThan(manyItems.length);
});

test("pre-PATCH verification preserves precedence of changesRequested, quiet, and TOCTOU state", async () => {
  for (const mode of ["review", "quiet", "changed"] as const) {
    const s = setup();
    s.integration.comments = 1;
    s.config.review = mode === "review";
    s.config.changed = true;
    const worker = s.boot();
    const api = worker.client(repo);
    let commentReads = 0;
    worker.client = () => async (path, method, body) => {
      if (path === "issues/3/comments?per_page=100") {
        commentReads++;
        return commentReads === 1 || mode === "changed"
          ? [{ user: { login: "vercel[bot]", id: 35613825, type: "Bot" }, body: "[vc]: #preview" }]
          : [{ user: { login: "human", id: 2, type: "User" }, body: "Wait" }];
      }
      return api(path, method, body);
    };
    expect(await maintainPulls(worker, repo)).toEqual([]);
    expect(s.writes).toEqual([]);
    const saved = s.q.db
      .query<{ data: string }, [string]>("SELECT data FROM open_integrations WHERE repo=?")
      .get(repo);
    const [row] = JSON.parse(saved!.data);
    if (mode === "review") {
      expect(row.processing.status).toBe("manual");
      expect(row.processing.reason).toContain("cambios solicitados");
    } else if (mode === "quiet") {
      expect(row.processing.status).toBe("manual");
      expect(row.processing.reason).toContain("conversación");
    } else {
      expect(row.processing.status).toBe("blocked");
      expect(row.processing.reason).toContain("cambió durante la comprobación");
    }
  }
});

test("retire re-reads the PR only after reviews and comments complete so mid-check mutations block closing", async () => {
  for (const pending of ["reviews", "comments"] as const) {
    const s = setup();
    s.integration.comments = 1;
    const worker = s.boot();
    const api = worker.client(repo);
    let prReads = 0;
    let commentReads = 0;
    let mutated = false;
    let pendingChecks = 0;
    let finalReadHadPendingChecks = false;

    worker.client = () => async (path, method, body) => {
      if (path === "pulls/3" && !method) {
        prReads++;
        if (prReads > 1 && pendingChecks > 0) finalReadHadPendingChecks = true;
        if (mutated)
          return { ...s.integration, head: { ...s.integration.head, sha: "9".repeat(40) } };
        return s.integration;
      }
      if (path.startsWith("pulls/3/reviews?")) {
        pendingChecks++;
        try {
          if (pending === "reviews") {
            await Bun.sleep(15);
            mutated = true;
          }
          return [];
        } finally {
          pendingChecks--;
        }
      }
      if (path === "issues/3/comments?per_page=100") {
        commentReads++;
        if (commentReads === 1) {
          return [
            { user: { login: "vercel[bot]", id: 35613825, type: "Bot" }, body: "[vc]: #preview" },
          ];
        }
        pendingChecks++;
        try {
          if (pending === "comments") {
            await Bun.sleep(15);
            mutated = true;
          }
          return [
            { user: { login: "vercel[bot]", id: 35613825, type: "Bot" }, body: "[vc]: #preview" },
          ];
        } finally {
          pendingChecks--;
        }
      }
      return api(path, method, body);
    };

    expect(await maintainPulls(worker, repo)).toEqual([]);
    expect(s.writes).toEqual([]);
    expect(prReads).toBe(2);
    expect(finalReadHadPendingChecks).toBeFalse();
    expect(
      s.q.db
        .query("SELECT 1 FROM pr_retirements WHERE repo=? AND pr=? AND head=?")
        .get(repo, 3, head),
    ).toBeNull();
    const saved = s.q.db
      .query<{ data: string }, [string]>("SELECT data FROM open_integrations WHERE repo=?")
      .get(repo);
    const [row] = JSON.parse(saved!.data);
    expect(row.processing.status).toBe("blocked");
    expect(row.processing.reason).toContain("cambió durante la comprobación");
  }
});

test("retire reads comments after reviews complete so a preview replaced by a human comment during reviews blocks closing", async () => {
  const s = setup();
  s.integration.comments = 1;
  const worker = s.boot();
  const api = worker.client(repo);
  let commentReads = 0;
  let reviewsCompleted = false;
  let replacedWithHuman = false;
  let secondCommentReadBeforeReviewsCompleted = false;

  worker.client = () => async (path, method, body) => {
    if (path.startsWith("pulls/3/reviews?")) {
      await Bun.sleep(15);
      replacedWithHuman = true;
      reviewsCompleted = true;
      return [];
    }
    if (path === "issues/3/comments?per_page=100") {
      commentReads++;
      if (commentReads === 2 && !reviewsCompleted) secondCommentReadBeforeReviewsCompleted = true;
      return replacedWithHuman
        ? [{ user: { login: "human", id: 2, type: "User" }, body: "Wait" }]
        : [{ user: { login: "vercel[bot]", id: 35613825, type: "Bot" }, body: "[vc]: #preview" }];
    }
    return api(path, method, body);
  };

  expect(await maintainPulls(worker, repo)).toEqual([]);
  expect(s.writes).toEqual([]);
  expect(commentReads).toBe(2);
  expect(secondCommentReadBeforeReviewsCompleted).toBeFalse();
  expect(
    s.q.db
      .query("SELECT 1 FROM pr_retirements WHERE repo=? AND pr=? AND head=?")
      .get(repo, 3, head),
  ).toBeNull();
  const saved = s.q.db
    .query<{ data: string }, [string]>("SELECT data FROM open_integrations WHERE repo=?")
    .get(repo);
  const [row] = JSON.parse(saved!.data);
  expect(row.processing.status).toBe("manual");
  expect(row.processing.reason).toContain("conversación");
});
