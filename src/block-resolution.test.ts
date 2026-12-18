import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import type { API } from "./github";
import { GitHubLogin } from "./oauth";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { blockedReview } from "./review-report";
import { type Batch, Worker } from "./worker";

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
  const boot = () => new Worker(q, () => api, request, env);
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
    calls,
    tickets,
    writes,
    config,
    env,
    data: () => panel.snapshot(session.csrf),
  };
}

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
  const [retry, old] = s.data().batches;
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
  expect(s.data().batches[0].state).toBe("observing");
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
  expect(s.data().rows[0]).toMatchObject({ state: "CLOSED", integrated: false });
  expect(s.data().batches[0].recovery?.map((x) => x.status)).toEqual(["sent", "discarded"]);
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
  q.db.exec(
    "CREATE TABLE review_requests(repo TEXT, num INTEGER, sha TEXT, error TEXT, PRIMARY KEY(repo,num,sha))",
  );
  q.db.run("INSERT INTO review_requests VALUES(?,?,?,NULL)", [repo, pr, sha]);
  const { requests } = new Worker(q);
  const previous = { repo, num: pr, sha };
  expect(requests.pending(repo)).toEqual([previous]);
  requests.reject(previous, "failed");
  const next = { ...previous, astraBatch: batch };
  expect(requests.enqueue(next)).toBeTrue();
  expect(() => requests.claim(previous)).toThrow("already claimed");
  expect(new Worker(q).requests.pending(repo)).toEqual([next]);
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
