import { expect, test } from "bun:test";
import { sourceScope } from "./candidate";
import { Dashboard } from "./dashboard";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { type API, GitHubError, githubRetryAt, orchestratorReviewAPI } from "./github";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { blockedReview } from "./review/review-report";
import type { Batch } from "./worker";

const repo = "spoty-stats";
const origin = "https://stitch.franprince.dev";
const sha = "a".repeat(40);
const base = "c".repeat(40);
const batch = "7882fe8";
const pr = 286;
const target = { repo, pr: String(pr), sha, batch };

function setup() {
  const q = new Queue();
  const env = {
    OPENAI_API_KEY: "private-server",
    SPOTY_STATS_OPUS_ROUTINE_ID: "trig_opus",
    SPOTY_STATS_OPUS_ROUTINE_TOKEN: "private-opus",
  };
  const pull = {
    state: "open",
    number: pr,
    draft: false,
    merged: false,
    title: "Select",
    created_at: "2026-01-01T00:00:00Z",
    changed_files: 1,
    additions: 1,
    deletions: 1,
    base: { ref: "develop" },
    head: { ref: "stitch/select", sha, repo: { full_name: fullName(repo) } },
  };
  const files = [
    {
      filename: "src/select.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-old\n+new",
    },
  ];
  const writes: unknown[] = [];
  const calls: any[] = [];
  const tickets: any[] = [];
  const config = { lost: false, astra: "ok", changes: false, advance: false };
  const api: API = async (path, method = "GET", body) => {
    if (method !== "GET") {
      writes.push({ path, method, body });
      if (config.lost) throw Error("Lost reply");
      return { ...pull, state: "closed" };
    }
    if (path.startsWith("pulls?")) return [pull];
    if (path === "pulls/" + pr) return pull;
    if (path.includes("/reviews?")) return config.changes ? [{ state: "CHANGES_REQUESTED" }] : [];
    if (path.includes("/files?")) return files;
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path === "branches/develop") return { commit: { sha: base } };
    if (path.startsWith("compare/"))
      return { base_commit: { sha: base }, merge_base_commit: { sha: base }, files };
    if (path.startsWith("git/matching-refs/")) return [];
    throw Error("Unexpected " + path);
  };
  const request = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url === "https://api.openai.com/v1/responses") {
      tickets.push({ body, key: new Headers(init.headers).get("authorization") });
      if (config.astra === "timeout") throw Error("ambiguous");
      if (config.advance) pull.head.sha = "d".repeat(40);
      return Response.json({
        model: "gpt-6.3-astra",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  verdict: config.astra,
                  path: files[0].filename,
                  reason: "private proposal",
                }),
              },
            ],
          },
        ],
      });
    }
    calls.push({ url, ...JSON.parse(body.text) });
    return Response.json({ claude_code_session_id: "cse_mock" });
  }) as typeof fetch;
  const boot = () => new ApprovedWorker(q, () => api, request, env);
  const worker = boot();
  const panel = new Dashboard(
    worker,
    new Releases(q.db),
    [repo],
    [],
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
  );
  const id = "f".repeat(64);
  const session = { csrf: "csrf", expires: Date.now() + 60000 };
  panel.sessions.set(id, session);
  function sync() {
    q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      pr,
      JSON.stringify({
        repo,
        num: pr,
        sha: pull.head.sha,
        state: "OPEN",
        base: "develop",
        scope: sourceScope(files.length, pull.additions + pull.deletions, files),
        updated: "2026-12-18",
      }),
    ]);
  }
  sync();
  const parent: Batch = {
    repo,
    id: batch,
    state: "recovering",
    started: Date.now() - 60000,
    attempt: 1,
    base_sha: base,
    review: { model: "opus", reasons: ["large-diff"], files: 2, lines: 510 },
    items: [
      { pr: 285, head_sha: "b".repeat(40), paths: ["src/other.ts"] },
      { pr, head_sha: sha, paths: [files[0].filename], lines: 2 },
    ],
    recovery: [
      { pr: 285, status: "sent", next: "sibling", reason: "" },
      { pr, sha, status: "queued", reason: "" },
    ],
    recoveryChecked: Date.now(),
  };
  worker.save(parent, "recovering", blockedReview);
  const send = (action: string, extra = {}, from = origin) =>
    panel.handle(
      new Request(origin + "/dashboard/resolve", {
        method: "POST",
        headers: { cookie: "__Host-stitch=" + id, origin: from },
        body: new URLSearchParams({ csrf: session.csrf, ...target, action, ...extra }),
      }),
    );
  return {
    panel,
    worker,
    boot,
    parent,
    send,
    sync,
    pull,
    files,
    calls,
    tickets,
    writes,
    config,
    env,
    data: () => panel.snapshot(session.csrf),
    allPRs: () => panel.listPRs(new URLSearchParams()).items,
  };
}

function manualReview() {
  const s = setup();
  const { parent, worker } = s;
  parent.recovery![1].status = "waiting";
  parent.primaryReviews = [
    {
      pr,
      head_sha: sha,
      reviewer: "haiku",
      sha256: "previous",
      reasons: ["style"],
      primary: { model: "haiku", verdict: "uncertain", durationMs: 1, path: "", reason: "private" },
      validation: undefined,
      verdict: "manual",
    },
  ];
  worker.save(parent, "waiting", "Revisión pendiente de comprobación manual.");
  return s;
}

test("a manual vote can be reassessed once without authorizing dismissal, closing or ordinary retries", async () => {
  const s = manualReview();
  const consent = { metered: "yes" };
  const row = () => s.data().rows[0];
  expect(row().processing?.status).toBe("manual");
  expect(row().resolution).toMatchObject({ status: "manual", reassess: "manual", batch });
  expect(row().reviewAction).toBeUndefined();
  expect((await s.send("discard", { confirm: "close" })).status).toBe(409);
  expect((await s.send("observe")).status).toBe(409);
  expect((await s.send("reevaluate")).status).toBe(400);
  expect((await s.send("reevaluate", { ...consent, batch: "old" })).status).toBe(409);
  expect((await s.send("reevaluate", { ...consent, sha: base })).status).toBe(409);
  expect((await s.send("reevaluate", consent)).status).toBe(200);
  expect((await s.send("reevaluate", consent)).status).toBe(409);
  expect(row().processing?.reason).toContain("Reevaluación");
  await s.boot().tick([repo]);
  await s.boot().tick([repo]);
  expect(s.tickets).toHaveLength(1);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].url).toEndWith("/trig_opus/fire");
  expect(s.calls[0].items).toEqual([{ pr, head_sha: sha }]);
  const [next, prior] = s.worker.all();
  expect(next).toMatchObject({ manual: true, isolatedFrom: batch, astra: { reassess: "manual" } });
  expect(prior.recovery?.map((r) => r.next)).toEqual(["sibling", next.id]);
  expect(prior.primaryReviews![0].verdict).toBe("manual");
  expect(s.writes).toEqual([]);
});

test("never infer a manual vote from a sibling, old SHA, hold message or ambiguous dispatch", async () => {
  for (const change of [
    "sibling",
    "old",
    "message",
    "sending",
    "session",
    "active",
    "closed",
    "protected",
    "conflict",
  ]) {
    const s = manualReview();
    const vote = s.parent.primaryReviews![0];
    if (change === "sibling") vote.pr--;
    if (change === "old") vote.head_sha = base;
    if (change === "message") s.parent.primaryReviews = [];
    if (change === "sending") s.parent.cloud = { phase: "sending", jobs: [] };
    if (change === "session") s.parent.session = "cse_old";
    if (change === "closed") s.parent.recovery![1].status = "discarded";
    if (change === "protected") s.files[0].filename = "src/auth/secret.ts";
    s.sync();
    if (change === "conflict")
      s.worker.q.db.run("UPDATE metrics SET data=json_set(data, '$.conflict', json('true'))");
    s.worker.save(s.parent, change === "active" ? "awaiting" : "waiting", s.parent.message);
    expect(s.data().rows[0].resolution).toBeUndefined();
    if (change === "conflict") expect(s.data().rows[0].conflictFix?.result).toBe("ready");
    expect((await s.send("reevaluate", { metered: "yes" })).status).toBe(409);
    expect(s.worker.requests.pending(repo)).toEqual([]);
  }
});

test("manual reassessment rechecks scope and the selected revision before any metered call", async () => {
  for (const change of ["head", "review", "auth", "inspection", "conflict", "missing"]) {
    const s = manualReview();
    expect((await s.send("reevaluate", { metered: "yes" })).status).toBe(200);
    if (change === "head") s.pull.head.sha = "b".repeat(40);
    if (change === "review") s.config.changes = true;
    if (change === "auth") s.files[0].filename = "src/auth/credentials.ts";
    if (change === "inspection") {
      s.files[0].filename = "src/server/database.ts";
      s.pull.additions = 1251;
    }
    if (change === "conflict") Object.assign(s.pull, { mergeable: false });
    if (change === "missing") s.env.OPENAI_API_KEY = "";
    await s.boot().tick([repo]);
    expect(s.worker.requests.pending(repo)).toEqual([]);
    expect(s.tickets).toEqual([]);
    expect(s.calls).toEqual([]);
    expect(s.writes).toEqual([]);
  }
});

test("a first inspection cannot turn into an ordinary review when the live scope differs", async () => {
  const s = setup();
  s.worker.q.db.run("DELETE FROM batches");
  s.files[0].filename = "src/server/database.ts";
  s.pull.additions = 1251;
  s.sync();
  expect((await s.send("reevaluate", { metered: "yes", batch: "" })).status).toBe(200);
  s.files[0].filename = "src/select.ts";
  await s.boot().tick([repo]);
  expect(s.worker.requests.pending(repo)).toEqual([]);
  expect(s.worker.requests.get({ repo, num: pr, sha })?.error).toContain("alcance");
  expect(s.tickets).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("uncertainty requires explicit resume and keeps manual reassessment separate from discard", async () => {
  const s = manualReview();
  s.config.astra = "uncertain";
  await s.send("reevaluate", { metered: "yes" });
  await s.worker.tick([repo]);
  const current = s.data().rows[0].resolution!;
  expect(current.status).toBe("observing");
  expect((await s.send("resume", { batch: current.batch })).status).toBe(200);
  expect(s.data().rows[0].resolution?.status).toBe("manual");
  expect((await s.send("discard", { batch: current.batch, confirm: "close" })).status).toBe(409);
  await s.boot().tick([repo]);
  expect(s.tickets).toHaveLength(1);
  expect(s.calls).toEqual([]);
  expect(s.writes).toEqual([]);
});

test("an explicit backend inspection with or without a prior candidate always stops before integration", async () => {
  for (const previous of [false, true]) {
    const s = setup();
    const path = "src/server/database.ts";
    s.files[0].filename = path;
    s.pull.additions = 1251;
    s.files[0].additions = 1251;
    s.files[0].patch = "@@ -1 +1,1251 @@\n-old" + "\n+new".repeat(1251);
    s.sync();
    if (previous) {
      Object.assign(s.parent, {
        session: "cse_test",
        reviewVerdict: "ok",
        head: "f".repeat(40),
        items: [{ pr, head_sha: sha, paths: [path], lines: 1252 }],
        recovery: [{ pr, sha, status: "sensitive", reason: "Requiere inspección." }],
      });
      s.worker.save(s.parent, "hold", "Requiere inspección antes de integrar.");
    } else s.worker.q.db.run("DELETE FROM batches");
    const id = previous ? batch : "";
    expect(s.data().rows[0].resolution).toMatchObject({
      status: "manual",
      reassess: "inspection",
      batch: id,
    });
    expect((await s.send("reevaluate", { metered: "yes", batch: id })).status).toBe(200);
    const worker = s.boot();
    expect(worker.requests.pending(repo)[0].astraBatch).toBe(id);
    await worker.tick([repo]);
    expect(s.tickets).toHaveLength(1);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].url).toEndWith("/trig_opus/fire");
    const [b] = worker.all();
    const api = worker.client(repo);
    const head = "e".repeat(40);
    worker.client = () => async (route, method, body) => {
      if (route.startsWith("git/matching-refs/"))
        return [{ ref: "refs/heads/claude/stitch-" + b.id, object: { sha: head } }];
      if (route === "commits/" + head)
        return {
          sha: head,
          parents: [{ sha: base }],
          files: s.files,
          stats: { total: 2 },
          commit: {
            message:
              "Stitch-Result: " + b.id + " ok\nClaude-Session: https://claude.ai/code/session_mock",
          },
        };
      return api(route, method, body);
    };
    await worker.tick([repo]);
    expect(worker.all()[0]).toMatchObject({ state: "hold", head, reviewVerdict: "ok" });
    expect(s.data().rows[0].processing?.status).toBe("manual");
    expect(s.writes).toEqual([]);
  }
});

test("a mixed batch can hand only its remaining PR to Astra once, preserving Opus integration", async () => {
  const s = setup();
  expect(s.data().rows[0].resolution?.status).toBe("blocked");
  expect((await s.send("astra")).status).toBe(400);
  expect((await s.send("astra", { metered: "yes" })).status).toBe(200);
  expect((await s.send("astra", { metered: "yes" })).status).toBe(409);
  expect((await s.send("observe")).status).toBe(409);
  expect(s.data().rows[0].resolution?.status).toBe("queued");
  await s.boot().tick([repo]);
  await s.boot().tick([repo]);
  expect(s.tickets).toHaveLength(1);
  expect(s.tickets[0]).toMatchObject({
    key: "Bearer private-server",
    body: { model: "gpt-6.3-astra", store: false, tools: [] },
  });
  expect(JSON.parse(s.tickets[0].body.input)).toMatchObject({ pr, head_sha: sha, base_sha: base });
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]).toMatchObject({
    items: [{ pr, head_sha: sha }],
    astra_resolution: { proposal: "private proposal" },
  });
  expect(s.calls[0].url).toEndWith("/trig_opus/fire");
  expect(s.worker.requests.pending(repo)).toEqual([]);
  expect(s.worker.selectors.read(repo).revision).toBe(0);
  const [retry, old] = s.panel.listBatches(new URLSearchParams()).items;
  expect(retry).toMatchObject({ manual: true, astra: "ok", isolatedFrom: batch });
  expect(old.recovery?.map((x) => x.next)).toEqual(["sibling", retry.id]);
  expect(JSON.stringify(s.data())).not.toMatch(/private|src\/select/);
  expect(s.writes).toEqual([]);
});

test("no Astra fallback on missing server key, ambiguous call, uncertainty or changed PR", async () => {
  for (const problem of ["missing", "timeout", "uncertain", "advance", "stale"]) {
    const s = setup();
    if (problem === "missing") {
      s.env.OPENAI_API_KEY = "";
      expect(s.data().rows[0].resolution?.astra).toContain("OPENAI_API_KEY");
      expect((await s.send("astra", { metered: "yes" })).status).toBe(409);
      continue;
    }
    await s.send("astra", { metered: "yes" });
    if (problem === "advance") s.config.advance = true;
    else if (problem === "stale") s.pull.head.sha = "d".repeat(40);
    else s.config.astra = problem;
    await s.worker.tick([repo]);
    await s.boot().tick([repo]);
    expect(s.tickets).toHaveLength(problem === "stale" ? 0 : 1);
    expect(s.data().rows[0].resolution?.status).toBe("observing");
    expect(s.calls).toEqual([]);
    expect(s.writes).toEqual([]);
  }
});

test("observation survives restarts, new commits and automatic planning until manual resume", async () => {
  const s = setup();
  expect((await s.send("observe")).status).toBe(200);
  expect(s.panel.listBatches(new URLSearchParams({ latest: "1" })).items[0].state).toBe(
    "observing",
  );
  const oldPlan = { repo, items: [s.parent.items[1]], base_sha: base, isolatedFrom: batch };
  await expect(s.boot().launch(oldPlan)).rejects.toThrow("Recovery already claimed");
  s.pull.head.sha = "d".repeat(40);
  s.sync();
  await s.boot().tick([repo]);
  expect(s.data().rows[0].resolution?.status).toBe("observing");
  expect(s.data().rows[0].reviewAction).toBeUndefined();
  expect(s.calls).toEqual([]);
  expect((await s.send("resume")).status).toBe(409);
  expect((await s.send("resume", { sha: s.pull.head.sha })).status).toBe(200);
  await s.boot().tick([repo]);
  expect(s.calls[0].items).toEqual([{ pr, head_sha: s.pull.head.sha }]);
  expect(s.writes).toEqual([]);
});

test("discard requires owner origin, CSRF, confirmation, current attempt and exact head", async () => {
  const s = setup();
  const close = { confirm: "close" };
  expect((await s.send("discard", close, "https://other.invalid")).status).toBe(403);
  expect((await s.send("discard", { ...close, csrf: "bad" })).status).toBe(403);
  expect((await s.send("discard")).status).toBe(400);
  expect((await s.send("discard", { ...close, batch: "old" })).status).toBe(409);
  expect(s.writes).toEqual([]);
  const [first, duplicate] = await Promise.all([
    s.send("discard", close),
    s.send("discard", close),
  ]);
  expect([first.status, duplicate.status].sort()).toEqual([200, 409]);
  expect(s.writes).toEqual([{ path: "pulls/286", method: "PATCH", body: { state: "closed" } }]);
  expect(s.data().rows).toHaveLength(0);
  expect(s.allPRs()[0]).toMatchObject({ state: "CLOSED", integrated: false });
  expect(
    s.panel.listBatches(new URLSearchParams()).items[0].recovery?.map((x) => x.status),
  ).toEqual(["sent", "discarded"]);
  expect(s.calls).toEqual([]);
});

test("an unconfirmed discard leaves the PR paused without automatic writes", async () => {
  for (const problem of ["sha", "changes", "lost", "fork"]) {
    const s = setup();
    if (problem === "lost") s.config.lost = true;
    if (problem === "sha") s.pull.head.sha = "d".repeat(40);
    if (problem === "changes") s.config.changes = true;
    if (problem === "fork") s.pull.head.repo.full_name = "other/repo";
    const res = await s.send("discard", { confirm: "close" });
    expect((await res.json()).result).toBe("unconfirmed");
    expect(s.data().rows[0].resolution?.status).toBe("observing");
    await s.boot().tick([repo]);
    expect(s.writes).toHaveLength(problem === "lost" ? 1 : 0);
    expect(s.calls).toEqual([]);
  }
});

test("previously queued manual reviews survive the Astra migration without changing provider", () => {
  const q = new Queue();
  q.db.run(
    "CREATE TABLE review_requests(repo TEXT, num INTEGER, sha TEXT, error TEXT, PRIMARY KEY(repo,num,sha))",
  );
  q.db.run("INSERT INTO review_requests VALUES(?,?,?,NULL)", [repo, pr, sha]);
  const { requests } = new ApprovedWorker(q);
  const previous = { repo, num: pr, sha };
  expect(requests.pending(repo)).toEqual([previous]);
  requests.reject(previous, "failed");
  const next = { ...previous, astraBatch: batch };
  expect(requests.enqueue(next)).toBeTrue();
  expect(() => requests.claim(previous)).toThrow("already claimed");
  expect(new ApprovedWorker(q).requests.pending(repo)).toEqual([next]);
});

test("paused reviews, stale attempts and a missing server key cannot trigger a metered request", async () => {
  const s = setup();
  const set = (raw: string) => s.worker.controls.change(new URLSearchParams(raw), [repo]);
  const consent = { metered: "yes" };
  set("action=pause&revision=0");
  expect((await s.send("astra", consent)).status).toBe(409);
  set("action=resume&revision=1&limit=6&cap." + repo + "=");
  expect((await s.send("astra", { ...consent, batch: "old" })).status).toBe(409);
  expect((await s.send("astra", consent)).status).toBe(200);
  const oldPlan = { repo, items: [s.parent.items[1]], base_sha: base, isolatedFrom: batch };
  await expect(s.boot().launch(oldPlan)).rejects.toThrow("Manual review pending");
  s.env.OPENAI_API_KEY = "";
  await s.boot().tick([repo]);
  await s.boot().tick([repo]);
  expect(s.data().rows[0].resolution?.status).toBe("observing");
  expect(s.tickets).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("an interrupted Astra reservation cannot be sent a second time on restart", async () => {
  const s = setup();
  s.worker.save(
    { ...s.parent, items: s.parent.items.slice(1), recovery: undefined, astra: {} },
    "awaiting",
  );
  await s.boot().tick([repo]);
  expect(s.data().rows[0].resolution?.status).toBe("observing");
  expect(s.tickets).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("only a linked Loop with an inconclusive vote gets one automatic Astra and Opus reassessment", async () => {
  for (const mode of [
    "auto",
    "disabled",
    "wrong",
    "ambiguous",
    "protected",
    "conflict",
    "error",
    "observing",
  ]) {
    const s = manualReview();
    const db = s.worker.q.db;
    db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
    const task = {
      id: "t",
      title: "Select",
      goals: ["goal"],
      insights: ["idea"],
      updated: 1,
      state: "COMPLETED",
      pr: mode === "wrong" ? 222 : pr,
      ambiguousPR: mode === "ambiguous",
    };
    const loops = new Loops(
      db,
      [repo],
      {
        read: async () => ({ workspace: "w", goals: [], solutions: [], tasks: [task] }),
        check: async () => false,
        start: async () => {
          throw Error();
        },
      },
      () => false,
      s.panel.metrics,
      undefined,
      undefined,
      { repos: [repo], ready: () => mode !== "disabled" },
    );
    s.panel.loops = loops;
    if (mode === "protected") {
      s.files[0].filename = "src/auth/secret.ts";
      s.sync();
    }
    if (mode === "conflict")
      db.run("UPDATE metrics SET data=json_set(data,'$.conflict',json('true'))");
    if (mode === "error") s.panel.metrics.recordSync(repo, "error");
    if (mode === "observing")
      s.worker.setResolution(s.parent, { pr, sha, status: "observing", reason: "Pause" });
    await loops.tick();
    if (mode === "auto") expect(s.data().rows[0].processing?.reason).toContain("Astra");
    if (mode === "conflict") {
      expect(s.worker.loopTargets?.(repo)).toEqual([]);
      expect(s.worker.loopTargets?.(repo, { num: pr, sha: base })).toEqual([]);
      expect(s.worker.loopTargets?.(repo, { num: pr + 1, sha })).toEqual([]);
      expect(s.worker.loopTargets?.(repo, { num: pr, sha })).toMatchObject([
        { repo, num: pr, sha },
      ]);
      db.run("UPDATE metrics SET data=json_set(data,'$.reviewDecision','CHANGES_REQUESTED')");
      expect(s.worker.loopTargets?.(repo, { num: pr, sha })).toEqual([]);
      db.run("UPDATE metrics SET data=json_remove(data,'$.reviewDecision')");
    }
    await s.worker.tick([repo]);
    await s.worker.tick([repo]);
    expect(s.tickets).toHaveLength(mode === "auto" ? 1 : 0);
    if (mode === "auto") {
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0].url).toEndWith("/trig_opus/fire");
      expect(s.worker.all()[0]).toMatchObject({
        manual: false,
        isolatedFrom: batch,
        astra: { reassess: "manual" },
      });
    }
    expect(s.worker.requests.pending(repo)).toEqual([]);
    expect(s.writes).toEqual([]);
  }
});

test("discard returns rate_limited without trapping the PR in observing during active lockout or pre-PATCH 429", async () => {
  const previousToken = process.env.GITHUB_TOKEN;
  try {
    // 1. Active lockout before discard leaves resolution as blocked and skips REST calls.
    process.env.GITHUB_TOKEN = "discard-rate-limit-active-" + Date.now();
    const resetSec = Math.floor(Date.now() / 1000) + 600;
    const limitedApi = orchestratorReviewAPI(
      1,
      (async () =>
        new Response(null, {
          status: 429,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSec) },
        })) as unknown as typeof fetch,
    );
    await limitedApi("pulls/1").catch(() => {});
    const expectedRetryAt = githubRetryAt();
    expect(expectedRetryAt).toBeGreaterThan(Date.now());

    const s1 = setup();
    let apiCalls = 0;
    const origClient = s1.worker.client;
    s1.worker.client = (r) => {
      const baseApi = origClient.call(s1.worker, r);
      return async (path, method, body) => {
        apiCalls++;
        return baseApi(path, method, body);
      };
    };
    const res1 = await s1.send("discard", { confirm: "close" });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({
      result: "rate_limited",
      retryAt: expectedRetryAt,
    });
    expect(apiCalls).toBe(0);
    expect(s1.writes).toEqual([]);
    expect(s1.data().rows[0].resolution?.status).toBe("blocked");

    // 2. Fresh pre-PATCH 429 during GET pulls/:pr leaves resolution as blocked (not observing).
    process.env.GITHUB_TOKEN = "discard-rate-limit-fresh-" + Date.now();
    expect(githubRetryAt()).toBe(0);

    const s2 = setup();
    const baseClient2 = s2.worker.client(repo);
    s2.worker.client =
      () =>
      async (path, method = "GET", body) => {
        if (path === "pulls/" + pr && method === "GET") throw new GitHubError(429, "GET", path);
        return baseClient2(path, method, body);
      };
    const res2 = await s2.send("discard", { confirm: "close" });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({
      result: "rate_limited",
      retryAt: 0,
    });
    expect(s2.writes).toEqual([]);
    expect(s2.data().rows[0].resolution?.status).toBe("blocked");
  } finally {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
  }
});
