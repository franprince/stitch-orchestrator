import { expect, test } from "bun:test";
import {
  type API,
  GitHubError,
  github,
  githubRetryAt,
  mergeOrchestratorPR,
  orchestratorReviewAPI,
} from "./github";
import { ownRepo } from "./loop-api";
import type { Row } from "./metrics";
import { orchestratorCI } from "./orchestrator-ci";
import { Queue } from "./queue";
import { ReviewControls } from "./quota";
import { OrchestratorReviews } from "./review/orchestrator-reviews";
import { claimCodex, completeCodex } from "./review/workstation";

const num = 32;
const sha = "a".repeat(40);
const other = "b".repeat(40);
const row = { num, repo: ownRepo, sha } as Row;
const pr = {
  number: num,
  state: "open",
  draft: false,
  labels: [],
  head: {
    ref: "stitch/filters",
    repo: { full_name: "franprince/" + ownRepo },
    sha,
  },
  base: { ref: "develop" },
};
const authorized = () => true;

function setup(onPost: () => unknown = () => ({ id: 45, body: "@codex review" })) {
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  const state = {
    pull: { ...pr } as Record<string, unknown>,
    reviews: [] as unknown[],
    comments: [] as unknown[],
    writes: [] as unknown[],
  };
  const api: API = async (path, method = "GET", body) => {
    if (method !== "GET") {
      state.writes.push([method, path, body]);
      return onPost();
    }
    if (path === "pulls/32") return state.pull;
    if (path === "issues/32/comments?per_page=100") return state.comments;
    if (path === "pulls/32/reviews?per_page=100") return state.reviews;
    if (path === "pulls/32/comments?per_page=100") return [];
    throw Error("Unexpected GitHub operation");
  };
  const restart = () => new OrchestratorReviews(db, controls, () => api);
  return { state, controls, restart, manual: restart() };
}

function readyToMerge() {
  const { manual, state, controls } = setup();
  const user = { login: "chatgpt-codex-connector[bot]", type: "Bot" };
  const ok = { id: 1, user, state: "APPROVED", commit_id: sha };
  state.reviews = [ok];
  const clean = {
    ...pr,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
  };
  state.pull = clean;
  manual.mergePull = async (n, head) => {
    state.writes.push([n, head]);
    return { merged: true, sha: other };
  };
  return { manual, controls, state, clean, ok };
}

test("manual merge only accepts live Codex approval of the actual head and a clean GitHub check", async () => {
  const { manual, state, clean, ok } = readyToMerge();
  const merge = () => manual.merge(num, sha, authorized);
  for (const reviews of [
    [],
    [{ ...ok, commit_id: other }],
    [{ ...ok, user: { ...ok.user, type: "User" } }],
    [{ ...ok, state: "COMMENTED" }],
    [ok, { id: 2, user: { login: "owner" }, state: "CHANGES_REQUESTED" }],
  ]) {
    state.reviews = reviews;
    expect((await merge()).result).toBe("stale");
  }
  state.reviews = [ok];
  for (const change of [
    { number: 3 },
    { base: { ref: "main" } },
    { state: "closed" },
    { draft: true },
    { merged: true },
    { auto_merge: {} },
    { labels: [{ name: "rejected" }] },
    { head: { ...clean.head, ref: "topic" } },
    { head: { ...clean.head, sha: other } },
    { head: { ...clean.head, repo: { full_name: "fork/" + ownRepo } } },
  ]) {
    state.pull = { ...clean, ...change };
    expect((await merge()).result).toBe("stale");
  }
  for (const change of [
    { mergeable: false },
    { mergeable: null },
    { mergeable_state: "unstable" },
    { mergeable_state: "blocked" },
    { mergeable_state: "unknown" },
  ]) {
    state.pull = { ...clean, ...change };
    expect((await merge()).result).toBe("blocked");
  }
  expect(state.writes).toEqual([]);
  state.pull = clean;
  const concurrent = await Promise.all([merge(), merge()]);
  expect(concurrent).toEqual([{ result: "merged", commit: other }, { result: "stale" }]);
  expect(state.writes).toEqual([[num, sha]]);
});

test("a session change or pause during verification prevents the merge", async () => {
  const { manual, state, controls } = readyToMerge();
  let live = true;
  const pending = manual.merge(num, sha, () => live);
  live = false;
  expect((await pending).result).toBe("stale");
  const second = manual.merge(num, sha, authorized);
  controls.change(new URLSearchParams("action=pause&revision=0"), []);
  expect((await second).result).toBe("stale");
  expect(state.writes).toEqual([]);
});

test("GitHub refusals and uncertain merge responses never cause an automatic retry", async () => {
  for (const [status, result] of [
    [403, "refused"],
    [405, "blocked"],
    [409, "stale"],
    [500, "unknown"],
    [0, "unknown"],
  ] as const) {
    const { manual } = readyToMerge();
    let attempts = 0;
    manual.mergePull = async () => {
      attempts++;
      if (status) throw new GitHubError(status, "PUT", "pulls/32/merge");
      return { merged: true };
    };
    expect((await manual.merge(num, sha, authorized)).result).toBe(result);
    expect(attempts).toBe(1);
  }
});

test("the explicit merge client can only PUT the pinned revision on the orchestrator", async () => {
  const old = process.env.GITHUB_TOKEN;
  const calls: unknown[] = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push([url, init.method, JSON.parse(String(init.body))]);
    return Response.json({ merged: true, sha: other });
  }) as unknown as typeof fetch;
  try {
    process.env.GITHUB_TOKEN = "fixture";
    await expect(mergeOrchestratorPR(0, sha, request)).rejects.toThrow();
    await expect(mergeOrchestratorPR(num, "abc", request)).rejects.toThrow();
    await mergeOrchestratorPR(num, sha, request);
    expect(calls).toEqual([
      [
        "https://api.github.com/repos/franprince/stitch-orchestrator/pulls/32/merge",
        "PUT",
        { sha, merge_method: "merge" },
      ],
    ]);
  } finally {
    if (old === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = old;
  }
});

test("even concurrent requests and restarts deliver only one command per SHA", async () => {
  const { manual, restart, state } = setup();
  const race = await Promise.all([
    manual.send(num, sha, authorized),
    restart().send(num, sha, authorized),
  ]);
  expect(race.map((r) => r.result).sort()).toEqual(["sent", "stale"]);
  expect(restart().action(row)).toMatchObject({
    status: "sent",
    commentId: 45,
  });
  expect(restart().action({ ...row, codexReview: "CLEAN" })).toBeUndefined();
  expect((await restart().send(num, sha, authorized)).result).toBe("stale");
  expect(state.writes).toEqual([["POST", "issues/32/comments", { body: "@codex review" }]]);
  state.pull.head = { ...pr.head, sha: other };
  expect(restart().action({ ...row, sha: other })).toMatchObject({
    status: "ready",
    previous: { sha, commentId: 45 },
  });
  expect(state.writes).toHaveLength(1);
  expect((await restart().send(num, other, authorized)).result).toBe("sent");
  expect(state.writes).toHaveLength(2);
  expect(restart().action(row)?.status).toBe("sent");
});

test("live eligibility, pauses and owner authorization are checked again before posting", async () => {
  const { manual, controls, state } = setup();
  for (const change of [
    { number: 1 },
    { state: "closed" },
    { merged: true },
    { auto_merge: {} },
    { draft: true },
    { labels: [{ name: "rejected" }] },
    { base: { ref: "main" } },
    { head: { ...pr.head, ref: "feature/x" } },
    { head: { ...pr.head, sha: other } },
    { head: { ...pr.head, repo: { full_name: "someone/" + ownRepo } } },
  ]) {
    state.pull = { ...pr, ...change };
    expect((await manual.send(num, sha, authorized)).result).toBe("stale");
  }
  state.pull = pr;
  expect((await manual.send(num, sha, () => false)).result).toBe("stale");
  const pause = () => {
    controls.change(new URLSearchParams("action=stop&scope=*&revision=0"), []);
    return true;
  };
  expect((await manual.send(num, sha, pause)).result).toBe("stale");
  expect(manual.action(row)?.status).toBe("paused");
  expect(state.writes).toHaveLength(0);
});

test("an existing review, active summary or a change request never causes another mention", async () => {
  const { manual, state } = setup();
  const user = { login: "chatgpt-codex-connector[bot]", type: "Bot" };
  for (const status of ["running", "completed"]) {
    const code_review = {
      status,
      commit_sha: sha,
      has_any_findings: false,
      has_unresolved_findings: false,
    };
    state.comments = [
      {
        id: 10,
        user,
        body:
          "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
          JSON.stringify({ code_review }) +
          " -->",
      },
    ];
    expect((await manual.send(num, sha, authorized)).result).toBe("stale");
  }
  state.comments = [];
  for (const verdict of ["APPROVED", "COMMENTED", "CHANGES_REQUESTED"]) {
    state.reviews = [{ user, id: 15, state: verdict, commit_id: sha }];
    expect((await manual.send(num, sha, authorized)).result).toBe("stale");
  }
  expect(state.writes).toEqual([]);
});

test("a missing receipt blocks duplicates while an explicit refusal allows a manual retry", async () => {
  for (const fail of [
    () => {
      throw Error("timeout");
    },
    () => ({ id: 11, body: "different" }),
    () => {
      throw new GitHubError(502, "POST", "issues/32/comments");
    },
  ]) {
    const { manual, restart, state } = setup(fail);
    expect((await manual.send(num, sha, authorized)).result).toBe("unknown");
    expect(restart().action(row)?.status).toBe("unknown");
    expect((await restart().send(num, sha, authorized)).result).toBe("stale");
    expect(state.writes).toHaveLength(1);
  }
  const { manual, restart } = setup(() => {
    throw new GitHubError(403, "POST", "issues/32/comments");
  });
  expect((await manual.send(num, sha, authorized)).result).toBe("refused");
  expect(restart().action(row)?.status).toBe("ready");
});

test("the orchestrator never gets a general GitHub client, even for an authorized PR", async () => {
  expect(() => github(ownRepo)).toThrow("Unknown repo");
  const request = (async () => {
    throw Error("Unexpected network access");
  }) as unknown as typeof fetch;
  const api = orchestratorReviewAPI(num, request);
  for (const [path, verb, body] of [
    ["pulls/32/merge", "PUT", { sha }],
    ["pulls/32", "PATCH", { state: "closed" }],
    ["pulls", "POST", {}],
    ["git/refs", "POST", {}],
    ["issues/32/comments", "POST", { body: "@codex fix" }],
    ["issues/33/comments", "POST", { body: "@codex review" }],
    ["pulls/33", "GET", {}],
  ] as const)
    await expect(api(path, verb, body)).rejects.toThrow("Invalid orchestrator review operation");
});

const allowScope = () => "allow" as const;
const linked: Row = {
  ...row,
  state: "OPEN",
  base: "develop",
  scope: { status: "ok" },
  codexReview: "CLEAN",
};
function automatic() {
  const { manual, controls, state, clean, ok } = readyToMerge();
  const base = "c".repeat(40);
  const file = {
    filename: "src/ui/loops.js",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: "@@ -1 +1 @@\n-old\n+new",
  };
  state.pull = {
    ...clean,
    base: { ref: "develop", sha: base },
    changed_files: 1,
    additions: 1,
    deletions: 1,
  };
  const runs = ["ci.yml", "container-release.yml"].map((name, i) => ({
    id: i + 1,
    head_sha: sha,
    head_branch: pr.head.ref,
    head_repository: pr.head.repo,
    event: "pull_request",
    path: ".github/workflows/" + name,
    status: "completed",
    conclusion: "success",
    pull_requests: [{ number: num, base: { ref: "develop", sha: base }, head: { sha } }],
  }));
  const jobs = ["Verify", "Build and smoke test container"].map((name, i) => ({
    name,
    run_id: i + 1,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
  }));
  const api = manual.client(num);
  const hooks = { afterCI: () => {}, base };
  manual.client = () => async (path, method, body) => {
    if (path === "branches/develop") return { commit: { sha: hooks.base } };
    if (path === "pulls/32/files?per_page=100") return [file];
    if (path === "compare/" + base + "..." + sha + "?per_page=1")
      return { base_commit: { sha: base }, merge_base_commit: { sha: base }, files: [file] };
    if (path === "actions/runs?event=pull_request&head_sha=" + sha + "&per_page=100")
      return { total_count: runs.length, workflow_runs: runs };
    const match = /^actions\/runs\/(\d+)\/jobs/.exec(path);
    if (match) {
      if (match[1] === "2") hooks.afterCI();
      return { total_count: 1, jobs: [jobs[Number(match[1]) - 1]] };
    }
    return api(path, method, body);
  };
  return { manual, controls, state, runs, jobs, file, hooks, ok };
}

test("automatic orchestrator merges require both successful PR jobs and revalidate feedback and pointers after CI", async () => {
  const cases = [
    "missing",
    "wrong PR",
    "wrong base",
    "wrong branch",
    "skipped",
    "other head",
    "new run",
    "renamed job",
    "declined",
    "base moved",
    "develop moved",
    "head moved",
    "changes",
    "pause",
    "protected",
    "ok",
  ];
  for (const variant of cases) {
    const { manual, controls, state, runs, jobs, file, hooks } = automatic();
    if (variant === "missing") runs.pop();
    if (variant === "wrong PR") runs[0].pull_requests[0].number++;
    if (variant === "wrong base") runs[0].pull_requests[0].base.sha = other;
    if (variant === "wrong branch") runs[0].head_branch = "stitch/other";
    if (variant === "skipped") jobs[1].conclusion = "skipped";
    if (variant === "other head") jobs[0].head_sha = other;
    if (variant === "new run") runs.push({ ...runs[0], id: 3, status: "in_progress" });
    if (variant === "renamed job") jobs[0].name = "Not Verify";
    if (variant === "protected") file.filename = ".github/workflows/ci.yml";
    let live = true;
    hooks.afterCI = () => {
      if (variant === "declined") live = false;
      if (variant === "base moved") state.pull.base = { ref: "develop", sha: other };
      if (variant === "develop moved") hooks.base = other;
      if (variant === "head moved") state.pull.head = { ...pr.head, sha: other };
      if (variant === "changes")
        state.reviews.push({ id: 4, state: "CHANGES_REQUESTED", user: { login: "owner" } });
      if (variant === "pause") controls.change(new URLSearchParams("action=pause&revision=0"), []);
    };
    const result = await manual.advance(linked, () => live, allowScope);
    if (variant === "new run") expect(result).toBe("checking");
    if (["missing", "skipped", "wrong PR", "wrong base", "other head"].includes(variant))
      expect(result).toBe("ci_failed");
    expect({ variant, writes: state.writes }).toEqual({
      variant,
      writes: variant === "ok" ? [[num, sha]] : [],
    });
  }
});

test("a stale base refreshes only a scoped Loop head once and waits for a fresh review", async () => {
  for (const variant of ["allow", "pending", "manual", "changes", "unconfirmed"] as const) {
    const { manual, state, hooks } = automatic();
    state.pull.base = { ref: "develop", sha: other };
    if (variant === "changes")
      state.reviews.push({ id: 3, state: "CHANGES_REQUESTED", user: { login: "owner" } });
    let calls = 0;
    manual.refreshPull = async (n, head) => {
      expect([n, head]).toEqual([num, sha]);
      calls++;
      if (variant === "unconfirmed") throw Error("lost");
      return {};
    };
    for (let i = 0; i < 2; i++)
      await manual.advance(linked, authorized, (_api, _repo, _item, base) => {
        expect(base).toBe(hooks.base);
        return variant === "pending" || variant === "manual" ? variant : "allow";
      });
    expect(state.writes).toEqual([]);
    expect(calls).toBe(variant === "allow" || variant === "unconfirmed" ? 1 : 0);
  }
});

test("an ambiguous merge is reserved across restarts", async () => {
  const { manual, state, controls } = automatic();
  const db = new Queue().db;
  let calls = 0;
  const boot = () =>
    new OrchestratorReviews(db, controls, manual.client, async () => {
      calls++;
      throw Error("lost response");
    });
  expect(await boot().advance(linked, authorized, allowScope)).toBe("unknown");
  await boot().advance(linked, authorized, allowScope);
  expect(state.writes).toEqual([]);
  expect(calls).toBe(1);
});

test("only a confirmed unanswered mention can escalate after one hour of active time", async () => {
  const { manual, state, controls } = automatic();
  state.reviews = [];
  const db = new Queue().db;
  let calls = 0;
  const boot = () =>
    new OrchestratorReviews(
      db,
      controls,
      manual.client,
      manual.mergePull,
      { ANTHROPIC_API_KEY: "fixture" },
      (async (_url: string, init: RequestInit) => {
        calls++;
        const body = JSON.parse(String(init.body));
        expect(body.model).toBe("claude-fable-5-2");
        expect(JSON.parse(body.messages[0].content).head_sha).toBe(sha);
        return Response.json({
          model: body.model,
          role: "assistant",
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: JSON.stringify({ verdict: "ok", path: "src/ui/loops.js", reason: "Revisado." }),
            },
          ],
        });
      }) as typeof fetch,
    );
  const candidate = { ...linked, codexReview: undefined };
  expect(await boot().advance(candidate, authorized, allowScope)).toBe("sent");
  expect(await boot().advance(candidate, authorized, allowScope)).toBe("waiting");
  db.run("UPDATE orchestrator_reviews SET requested=?,comment_id=NULL", [Date.now() - 3600001]);
  expect(await boot().advance(candidate, authorized, allowScope)).toBe("waiting");
  expect(calls).toBe(0);
  db.run("UPDATE orchestrator_reviews SET comment_id=45");
  // The sender may be the repository owner. Its own confirmed command
  // still follows the one-hour second opinion policy after a sync.
  state.comments = [
    summaryFor(reviewed),
    {
      id: 45,
      user: { login: "franprince", type: "User" },
      author_association: "OWNER",
      body: "@codex review",
      created_at: new Date(Date.now() - 3600001).toISOString(),
    },
  ];
  expect(await boot().advance(candidate, authorized, allowScope)).toBe("evaluated");
  expect(await boot().advance(candidate, authorized, allowScope)).toBe("merged");
  expect(calls).toBe(1);
  expect(state.writes).toEqual([
    ["POST", "issues/32/comments", { body: "@codex review" }],
    [num, sha],
  ]);
});

test("a comment without findings can escalate once, never overriding a negative or uncertain opinion", async () => {
  for (const verdict of ["ok", "block", "uncertain", "lost", "changes", "limited"]) {
    const { manual, state, controls, ok } = automatic();
    state.reviews = [{ ...ok, state: "COMMENTED" }];
    const db = new Queue().db;
    let calls = 0;
    const boot = () =>
      new OrchestratorReviews(
        db,
        controls,
        manual.client,
        manual.mergePull,
        { OPENAI_API_KEY: "fixture" },
        (async (_url: string, init: RequestInit) => {
          calls++;
          if (verdict === "lost") throw Error("lost");
          if (verdict === "limited" && calls === 1) return new Response(null, { status: 429 });
          const body = JSON.parse(String(init.body));
          expect(body.reasoning.effort).toBe("high");
          expect(JSON.parse(body.input).head_sha).toBe(sha);
          return Response.json({
            model: body.model,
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
                      verdict: verdict === "changes" || verdict === "limited" ? "ok" : verdict,
                      path: "src/ui/loops.js",
                      reason: "Reviewed.",
                    }),
                  },
                ],
              },
            ],
          });
        }) as typeof fetch,
      );
    const candidate = { ...linked, codexReview: "COMMENTED" as const };
    if (verdict === "lost")
      await expect(boot().advance(candidate, authorized, allowScope)).rejects.toThrow();
    else if (verdict === "limited")
      expect(await boot().advance(candidate, authorized, allowScope)).toBe("backoff");
    else await boot().advance(candidate, authorized, allowScope);
    expect(state.writes).toEqual([]);
    if (verdict === "changes")
      state.reviews.push({ id: 5, user: { login: "owner" }, state: "CHANGES_REQUESTED" });
    if (verdict === "limited") {
      expect(await boot().advance(candidate, authorized, allowScope)).toBe("backoff");
      expect(calls).toBe(1);
      db.run("UPDATE loop_provider_cooldown SET until=0");
    }
    await boot().advance(candidate, authorized, allowScope);
    await boot().advance(candidate, authorized, allowScope);
    expect(calls).toBe(verdict === "limited" ? 2 : 1);
    expect(state.writes).toEqual(verdict === "ok" || verdict === "limited" ? [[num, sha]] : []);
  }
});

test("only globals changes for browser scripts are automatic in biome.json", async () => {
  for (const change of ["globals", "review-ui", "linter", "files", "other"]) {
    const { manual, state, file } = automatic();
    file.filename = "biome.json";
    const api = manual.client(num);
    manual.client = () => async (path, method, body) => {
      if (!path.startsWith("contents/biome.json?ref=")) return api(path, method, body);
      const head = path.endsWith(sha);
      const config = {
        linter: { enabled: !(head && change === "linter") },
        overrides: [
          {
            includes: [
              change === "review-ui"
                ? "src/review/ui/actions.js"
                : change === "other"
                  ? "src/worker.ts"
                  : head && change === "files"
                    ? "src/ui/selector.js"
                    : "src/ui/loops.js",
            ],
            javascript: { globals: head ? ["newHelper"] : ["oldHelper"] },
          },
        ],
      };
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(JSON.stringify(config)).toString("base64"),
      };
    };
    await manual.advance(linked, authorized, allowScope);
    expect(state.writes).toEqual(
      change === "globals" || change === "review-ui" ? [[num, sha]] : [],
    );
  }
});

test("merge and send return rate_limited with retryAt on active lockout or 429 without leaving SQLite reservations", async () => {
  const previousToken = process.env.GITHUB_TOKEN;
  try {
    // 1. Active lockout before merge/send prevents API calls and SQLite reservations.
    process.env.GITHUB_TOKEN = "orch-rate-limit-active-" + Date.now();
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

    const q1 = new Queue();
    let clientCalls = 0;
    let mergeCalls = 0;
    const reviews1 = new OrchestratorReviews(q1.db, new ReviewControls(q1.db));
    reviews1.client = () => async () => {
      clientCalls++;
      return pr;
    };
    reviews1.mergePull = async () => {
      mergeCalls++;
      return { merged: true, sha: other };
    };
    expect(await reviews1.merge(num, sha, () => true)).toEqual({
      result: "rate_limited",
      retryAt: expectedRetryAt,
    });
    expect(await reviews1.send(num, sha, () => true)).toEqual({
      result: "rate_limited",
      retryAt: expectedRetryAt,
    });
    expect(clientCalls).toBe(0);
    expect(mergeCalls).toBe(0);
    expect(q1.db.query("SELECT * FROM orchestrator_merges").all()).toEqual([]);
    expect(q1.db.query("SELECT * FROM orchestrator_reviews").all()).toEqual([]);

    // 2. Fresh 429 during pre-flight check or write clears reservations and returns rate_limited.
    process.env.GITHUB_TOKEN = "orch-rate-limit-fresh-" + Date.now();
    expect(githubRetryAt()).toBe(0);

    const q2 = new Queue();
    const reviews2 = new OrchestratorReviews(q2.db, new ReviewControls(q2.db));
    reviews2.client = () => async (path) => {
      throw new GitHubError(429, "GET", path);
    };
    expect(await reviews2.merge(num, sha, () => true)).toEqual({
      result: "rate_limited",
      retryAt: 0,
    });
    expect(await reviews2.send(num, sha, () => true)).toEqual({
      result: "rate_limited",
      retryAt: 0,
    });
    expect(q2.db.query("SELECT * FROM orchestrator_merges").all()).toEqual([]);
    expect(q2.db.query("SELECT * FROM orchestrator_reviews").all()).toEqual([]);

    // 3. Fresh 429 on PUT merge or POST comment deletes the SQLite reservation row.
    const q3 = new Queue();
    const reviews3 = new OrchestratorReviews(q3.db, new ReviewControls(q3.db));
    reviews3.client =
      () =>
      async (path, method = "GET") => {
        if (method === "POST") throw new GitHubError(429, method, path);
        if (path === "pulls/" + num) return { ...pr, mergeable: true, mergeable_state: "clean" };
        if (path.includes("/reviews?"))
          return [
            {
              id: 1,
              user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
              state: "APPROVED",
              commit_id: sha,
            },
          ];
        return [];
      };
    reviews3.mergePull = async () => {
      throw new GitHubError(429, "PUT", "pulls/" + num + "/merge");
    };
    expect(await reviews3.merge(num, sha, () => true)).toEqual({
      result: "rate_limited",
      retryAt: 0,
    });
    expect(q3.db.query("SELECT * FROM orchestrator_merges").all()).toEqual([]);

    reviews3.client =
      () =>
      async (path, method = "GET") => {
        if (method === "POST") throw new GitHubError(429, method, path);
        if (path === "pulls/" + num) return pr;
        return [];
      };
    expect(await reviews3.send(num, sha, () => true)).toEqual({
      result: "rate_limited",
      retryAt: 0,
    });
    expect(q3.db.query("SELECT * FROM orchestrator_reviews").all()).toEqual([]);
  } finally {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
  }
});

function scheduleAfterMicrotasks(hops: number, fn: () => void) {
  let remaining = hops;
  const tick = () => {
    if (--remaining <= 0) fn();
    else queueMicrotask(tick);
  };
  queueMicrotask(tick);
}

test("revoking authorization or pausing during the preflight await prevents DB reservation and execution", async () => {
  for (const mode of ["revoke", "pause"] as const) {
    // 1. merge(): revoke/pause in the microtask turn between preflight() returning and merge() resuming
    const qMerge = new Queue();
    const controlsMerge = new ReviewControls(qMerge.db);
    const mergeWrites: unknown[] = [];
    let mergeAuthorized = true;
    const reviewsMerge = new OrchestratorReviews(
      qMerge.db,
      controlsMerge,
      () => async (path) => {
        if (path === "pulls/" + num) {
          scheduleAfterMicrotasks(5, () => {
            if (mode === "revoke") mergeAuthorized = false;
            else controlsMerge.change(new URLSearchParams("action=pause&revision=0"), []);
          });
          return { ...pr, merged: false, mergeable: true, mergeable_state: "clean" };
        }
        if (path.includes("/reviews?"))
          return [
            {
              id: 1,
              user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
              state: "APPROVED",
              commit_id: sha,
            },
          ];
        return [];
      },
      async (n, head) => {
        mergeWrites.push([n, head]);
        return { merged: true, sha: other };
      },
    );
    expect(await reviewsMerge.merge(num, sha, () => mergeAuthorized)).toEqual({ result: "stale" });
    expect(mergeWrites).toEqual([]);
    expect(qMerge.db.query("SELECT * FROM orchestrator_merges").all()).toEqual([]);

    // 2. send(): revoke/pause in the microtask turn between preflight() returning and send() resuming
    const qSend = new Queue();
    const controlsSend = new ReviewControls(qSend.db);
    const sendWrites: unknown[] = [];
    let sendAuthorized = true;
    const reviewsSend = new OrchestratorReviews(
      qSend.db,
      controlsSend,
      () =>
        async (path, method = "GET", body) => {
          if (method !== "GET") {
            sendWrites.push([method, path, body]);
            return { id: 45, body: "@codex review" };
          }
          if (path === "pulls/" + num) {
            scheduleAfterMicrotasks(5, () => {
              if (mode === "revoke") sendAuthorized = false;
              else controlsSend.change(new URLSearchParams("action=pause&revision=0"), []);
            });
            return pr;
          }
          return [];
        },
    );
    expect(await reviewsSend.send(num, sha, () => sendAuthorized)).toEqual({ result: "stale" });
    expect(sendWrites).toEqual([]);
    expect(qSend.db.query("SELECT * FROM orchestrator_reviews").all()).toEqual([]);
  }
});

test("no microtask turn separates the final authorization check from the SQLite reservation", async () => {
  // 1. merge()
  const qMerge = new Queue();
  let mergePullsRead = false;
  let mergeRevokedBeforeReserve = false;
  let mergeMicrotaskRan = false;
  const origMergeRun = qMerge.db.run.bind(qMerge.db);
  qMerge.db.run = ((...args: Parameters<typeof origMergeRun>) => {
    if (String(args[0]).includes("INSERT OR IGNORE INTO orchestrator_merges"))
      mergeRevokedBeforeReserve = mergeMicrotaskRan;
    return origMergeRun(...args);
  }) as typeof qMerge.db.run;
  const reviewsMerge = new OrchestratorReviews(
    qMerge.db,
    new ReviewControls(qMerge.db),
    () => async (path) => {
      if (path === "pulls/" + num) {
        mergePullsRead = true;
        return { ...pr, merged: false, mergeable: true, mergeable_state: "clean" };
      }
      if (path.includes("/reviews?"))
        return [
          {
            id: 1,
            user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
            state: "APPROVED",
            commit_id: sha,
          },
        ];
      return [];
    },
    async () => ({ merged: true, sha: other }),
  );
  expect(
    await reviewsMerge.merge(num, sha, () => {
      if (mergePullsRead) {
        queueMicrotask(() => {
          mergeMicrotaskRan = true;
        });
      }
      return true;
    }),
  ).toEqual({ result: "merged", commit: other });
  expect(mergeRevokedBeforeReserve).toBe(false);

  // 2. send()
  const qSend = new Queue();
  let sendPullsRead = false;
  let sendRevokedBeforeReserve = false;
  let sendMicrotaskRan = false;
  const origSendRun = qSend.db.run.bind(qSend.db);
  qSend.db.run = ((...args: Parameters<typeof origSendRun>) => {
    if (String(args[0]).includes("INSERT OR IGNORE INTO orchestrator_reviews"))
      sendRevokedBeforeReserve = sendMicrotaskRan;
    return origSendRun(...args);
  }) as typeof qSend.db.run;
  const reviewsSend = new OrchestratorReviews(
    qSend.db,
    new ReviewControls(qSend.db),
    () =>
      async (path, method = "GET") => {
        if (method !== "GET") return { id: 45, body: "@codex review" };
        if (path === "pulls/" + num) {
          sendPullsRead = true;
          return pr;
        }
        return [];
      },
  );
  expect(
    await reviewsSend.send(num, sha, () => {
      if (sendPullsRead) {
        queueMicrotask(() => {
          sendMicrotaskRan = true;
        });
      }
      return true;
    }),
  ).toEqual({ result: "sent", commentId: 45 });
  expect(sendRevokedBeforeReserve).toBe(false);
});

test("concurrent merge requests under an active rate-limit lockout both return rate_limited with the same retryAt", async () => {
  const previousToken = process.env.GITHUB_TOKEN;
  try {
    process.env.GITHUB_TOKEN = "orch-rate-limit-concurrent-merge-" + Date.now();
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

    const q = new Queue();
    let clientCalls = 0;
    let mergeCalls = 0;
    const reviews = new OrchestratorReviews(q.db, new ReviewControls(q.db));
    reviews.client = () => async () => {
      clientCalls++;
      return pr;
    };
    reviews.mergePull = async () => {
      mergeCalls++;
      return { merged: true, sha: other };
    };

    const [first, second] = await Promise.all([
      reviews.merge(num, sha, () => true),
      reviews.merge(num, sha, () => true),
    ]);
    expect(first).toEqual({ result: "rate_limited", retryAt: expectedRetryAt });
    expect(second).toEqual({ result: "rate_limited", retryAt: expectedRetryAt });
    expect(second).toEqual(first);
    expect(clientCalls).toBe(0);
    expect(mergeCalls).toBe(0);
    expect(q.db.query("SELECT * FROM orchestrator_merges").all()).toEqual([]);
  } finally {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
  }
});

test("Codex second opinion uses a fresh claim and rejects stale feedback before pickup", async () => {
  const { manual, state, ok } = automatic();
  state.reviews = [{ ...ok, state: "COMMENTED" }];
  const { db } = new Queue();
  const controls = new ReviewControls(db);
  expect(
    controls.changeReviewers(
      new URLSearchParams({
        action: "reviewers",
        repo: "*",
        targets: ownRepo,
        revision: "0",
        opinion: "codex",
      }),
      [ownRepo],
    ),
  ).toBe("reviewers");
  const env = {};
  const candidate = { ...linked, codexReview: "COMMENTED" as const };
  let calls = 0;
  const boot = () =>
    new OrchestratorReviews(db, controls, manual.client, manual.mergePull, env, (async (
      _url: string,
      _init: RequestInit,
    ) => {
      calls++;
      return new Response(null, { status: 429 });
    }) as typeof fetch);
  const advance = () => boot().advance(candidate, authorized, allowScope);
  expect(await advance()).toBe("waiting");
  const take = () => claimCodex(db, env, () => manual.client(num));
  state.reviews = [];
  expect(await take()).toBeNull();
  state.reviews = [{ ...ok, state: "COMMENTED" }];
  const job = await take();
  expect(job?.purpose).toBe("opinion");
  expect(await take()).toBeNull();
  expect(
    completeCodex(db, {
      ...job!,
      review: JSON.stringify({ verdict: "approve", reason: "Cambio seguro.", path: "" }),
    }),
  ).toBeTrue();
  expect(await advance()).toBe("evaluated");
  expect(db.query("SELECT model,verdict FROM orchestrator_opinions").get()).toEqual({
    model: "Codex · PC",
    verdict: "ok",
  });
  expect(calls).toBe(0);
  expect(state.writes).toEqual([]);
});

test("advance reuses inspected PR data, revalidates feedback after CI, and parallelizes independent reads", async () => {
  const user = { login: "chatgpt-codex-connector[bot]", type: "Bot" };
  const cleanSummary = {
    id: 10,
    user,
    body:
      "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
      JSON.stringify({
        code_review: {
          status: "completed",
          commit_sha: sha,
          has_any_findings: false,
          has_unresolved_findings: false,
        },
      }) +
      " -->",
  };

  async function trace(kind: "send" | "refresh" | "clean" | "approved") {
    const { manual, state, hooks, ok } = automatic();
    const inner = manual.client(num);
    if (kind === "send" || kind === "refresh") {
      state.reviews = [];
      state.comments = [];
    } else if (kind === "clean") {
      state.reviews = [];
      state.comments = [cleanSummary];
    } else {
      state.reviews = [ok];
      state.comments = [];
    }
    if (kind === "refresh") {
      state.pull.base = { ref: "develop", sha: other };
      manual.refreshPull = async () => ({});
    }

    const calls: { method: string; path: string }[] = [];
    const inFlight = new Set<string>();
    const overlappingPairs: [string, string][] = [];
    manual.client =
      () =>
      async (path, method = "GET", body) => {
        calls.push({ method, path });
        for (const active of inFlight) overlappingPairs.push([active, path]);
        inFlight.add(path);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        try {
          return await inner(path, method, body);
        } finally {
          inFlight.delete(path);
        }
      };

    const candidate: Row = {
      ...linked,
      codexReview: kind === "clean" ? "CLEAN" : kind === "approved" ? "APPROVED" : undefined,
    };
    const result = await manual.advance(candidate, authorized, allowScope);
    const count = (path: string) =>
      calls.filter((c) => c.method === "GET" && c.path === path).length;
    const overlapCount = (a: string, b: string) =>
      overlappingPairs.filter(([x, y]) => (x === a && y === b) || (x === b && y === a)).length;
    return { result, calls, count, overlapCount, base: hooks.base };
  }

  const sendTrace = await trace("send");
  expect(sendTrace.result).toBe("sent");
  expect(sendTrace.count("pulls/32")).toBe(2);
  expect(sendTrace.count("branches/develop")).toBe(1);
  expect(sendTrace.overlapCount("pulls/32", "branches/develop")).toBe(1);

  const refreshTrace = await trace("refresh");
  expect(refreshTrace.result).toBe("updated");
  expect(refreshTrace.count("pulls/32")).toBe(2);
  expect(refreshTrace.count("branches/develop")).toBe(2);
  expect(refreshTrace.count("issues/32/comments?per_page=100")).toBe(1);
  expect(refreshTrace.count("pulls/32/reviews?per_page=100")).toBe(1);
  // Both initial inspectSource+develop and final pre-write pull+develop run concurrently.
  expect(refreshTrace.overlapCount("pulls/32", "branches/develop")).toBe(2);

  const cleanTrace = await trace("clean");
  expect(cleanTrace.result).toBe("merged");
  expect(cleanTrace.count("pulls/32")).toBe(2);
  expect(cleanTrace.count("branches/develop")).toBe(2);
  expect(cleanTrace.count("issues/32/comments?per_page=100")).toBe(2);
  expect(cleanTrace.count("pulls/32/reviews?per_page=100")).toBe(2);
  expect(cleanTrace.count("pulls/32/comments?per_page=100")).toBe(0);
  expect(cleanTrace.overlapCount("pulls/32", "branches/develop")).toBe(2);
  expect(
    cleanTrace.overlapCount("actions/runs/1/jobs?per_page=100", "actions/runs/2/jobs?per_page=100"),
  ).toBe(0);

  const approvedTrace = await trace("approved");
  expect(approvedTrace.result).toBe("merged");
  expect(approvedTrace.count("pulls/32")).toBe(2);
  expect(approvedTrace.count("branches/develop")).toBe(2);
  expect(approvedTrace.count("issues/32/comments?per_page=100")).toBe(2);
  expect(approvedTrace.count("pulls/32/reviews?per_page=100")).toBe(2);
  expect(approvedTrace.count("pulls/32/comments?per_page=100")).toBe(2);
  expect(approvedTrace.overlapCount("pulls/32", "branches/develop")).toBe(2);
  expect(
    approvedTrace.overlapCount(
      "actions/runs/1/jobs?per_page=100",
      "actions/runs/2/jobs?per_page=100",
    ),
  ).toBe(0);
});

test("orchestratorCI detects a failed or skipped first workflow job before a pending second workflow", async () => {
  const base = "c".repeat(40);
  const makeRuns = (secondStatus: string) => [
    {
      id: 1,
      head_sha: sha,
      head_branch: pr.head.ref,
      head_repository: pr.head.repo,
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      status: "completed",
      conclusion: "success",
      pull_requests: [{ number: num, base: { ref: "develop", sha: base }, head: { sha } }],
    },
    {
      id: 2,
      head_sha: sha,
      head_branch: pr.head.ref,
      head_repository: pr.head.repo,
      event: "pull_request",
      path: ".github/workflows/container-release.yml",
      status: secondStatus,
      conclusion: null,
      pull_requests: [{ number: num, base: { ref: "develop", sha: base }, head: { sha } }],
    },
  ];

  for (const [label, secondStatus, jobConclusion, expected] of [
    ["skipped first job with in-progress second workflow", "in_progress", "skipped", "ci_failed"],
    ["failed first job with queued second workflow", "queued", "failure", "ci_failed"],
    ["passing first job with in-progress second workflow", "in_progress", "success", "checking"],
  ] as const) {
    const runs = makeRuns(secondStatus);
    const jobCalls: string[] = [];
    const api: API = async (path) => {
      if (path.startsWith("actions/runs?"))
        return { total_count: runs.length, workflow_runs: runs };
      jobCalls.push(path);
      return {
        total_count: 1,
        jobs: [
          {
            name: "Verify",
            run_id: 1,
            head_sha: sha,
            status: "completed",
            conclusion: jobConclusion,
          },
        ],
      };
    };
    const result = await orchestratorCI(api, num, sha, base, pr.head.ref);
    expect({ label, result, jobCalls }).toEqual({
      label,
      result: expected,
      jobCalls: ["actions/runs/1/jobs?per_page=100"],
    });
  }
});

test("automatic merge re-reads feedback after CI and aborts when an objection arrives during verification", async () => {
  for (const codexReview of ["COMMENTED", "CLEAN"] as const) {
    const { manual, state, hooks } = automatic();
    hooks.afterCI = () => {
      state.reviews.push({ id: 4, state: "CHANGES_REQUESTED", user: { login: "owner" } });
    };
    const candidate: Row = { ...linked, codexReview };
    const result = await manual.advance(candidate, authorized, allowScope);
    expect({ codexReview, result, writes: state.writes }).toEqual({
      codexReview,
      result: "stale",
      writes: [],
    });
  }
});

test("required review is a temporary wait until approval on the same SHA", async () => {
  const { manual, state } = automatic();
  expect(
    await manual.advance({ ...linked, reviewDecision: "REVIEW_REQUIRED" }, () => true, allowScope),
  ).toBe("review_pending");
  expect(state.writes).toEqual([]);
  await manual.advance({ ...linked, reviewDecision: "APPROVED" }, () => true, allowScope);
  expect(state.writes).toEqual([[num, sha]]);
});

test("a refresh slot occupied by another PR yields, while the same head waits for its write", async () => {
  const { manual, state, controls } = automatic();
  state.pull.base = { ref: "develop", sha: other };
  const db = new Queue().db;
  const boot = () => new OrchestratorReviews(db, controls, manual.client, manual.mergePull);
  const first = boot();
  const now = Date.now();
  db.run("INSERT INTO orchestrator_refreshes VALUES(?,?,?,?)", [num + 1, sha, other, now]);
  expect(first.nextRefreshAt()).toBe(now + 300000);
  expect(await first.advance(linked, authorized, allowScope)).toBe("refreshing");
  db.run("UPDATE orchestrator_refreshes SET num=?", [num]);
  expect(await boot().advance(linked, authorized, allowScope)).toBe("waiting");
  expect(state.writes).toEqual([]);
});

test("a live bot review retains the turn even before GraphQL reports it", async () => {
  for (const codexReview of ["CLEAN", "RUNNING"] as const) {
    const { manual, state, ok } = automatic();
    state.reviews = [];
    state.comments = [
      {
        id: 100,
        user: ok.user,
        body:
          "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
          JSON.stringify({ code_review: { commit_sha: sha, status: "running" } }) +
          " -->\n",
      },
    ];
    expect(await manual.advance({ ...linked, codexReview }, authorized, allowScope)).toBe(
      "waiting",
    );
    expect(state.writes).toEqual([]);
  }
});

const reviewed = "d".repeat(40);
const origin = "e".repeat(40);
const blob = (digit: string) => digit.repeat(40);
function summaryFor(commit: string, findings = false, status = "completed") {
  return {
    id: 10,
    user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
    body:
      "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
      JSON.stringify({
        code_review: {
          status,
          commit_sha: commit,
          has_any_findings: findings,
          has_unresolved_findings: findings,
        },
      }) +
      " -->",
  };
}

// The approved revision changed loops.js. Develop then changed another file
// and GitHub merged it into the PR without another edit.
function synchronized() {
  const ctx = automatic();
  const { manual, state, hooks } = ctx;
  state.reviews = [];
  state.comments = [summaryFor(reviewed)];
  const file = (path: string, digit: string, mode = "100644") => ({
    path,
    mode,
    type: "blob",
    sha: blob(digit),
  });
  const loops = "src/ui/loops.js";
  const trees: Record<string, { truncated: boolean; tree: ReturnType<typeof file>[] }> = {
    [origin]: { truncated: false, tree: [file(loops, "1"), file("src/a.ts", "2")] },
    [reviewed]: { truncated: false, tree: [file(loops, "3"), file("src/a.ts", "2")] },
    [hooks.base]: { truncated: false, tree: [file(loops, "1"), file("src/a.ts", "4")] },
    [sha]: { truncated: false, tree: [file(loops, "3"), file("src/a.ts", "4")] },
  };
  const proof = { headBase: hooks.base, trees, file, loops, reads: 0, error: 0 };
  const inner = manual.client(num);
  manual.client = () => async (path, method, body) => {
    if (
      path === "compare/" + hooks.base + "..." + sha + "?per_page=1" &&
      proof.headBase !== hooks.base
    )
      return { base_commit: { sha: hooks.base }, merge_base_commit: { sha: proof.headBase } };
    if (path === "compare/" + hooks.base + "..." + reviewed + "?per_page=1")
      return { base_commit: { sha: hooks.base }, merge_base_commit: { sha: origin } };
    const match = /^git\/trees\/([a-f0-9]{40})\?recursive=1$/.exec(path);
    if (match) {
      proof.reads++;
      if (proof.error) throw new GitHubError(proof.error, "GET", path);
      return trees[match[1]];
    }
    return inner(path, method, body);
  };
  const ready: Row = { ...linked, codexReview: undefined };
  return { ...ctx, proof, ready };
}
const request = [["POST", "issues/32/comments", { body: "@codex review" }]];

test("a clean review survives a develop sync that leaves the PR's change identical", async () => {
  const { manual, state, proof, ready } = synchronized();
  expect(await manual.advance(ready, authorized, allowScope)).toBe("merged");
  expect(state.writes).toEqual([[num, sha]]);
  // The comparison is immutable, so the check after CI reuses it.
  expect(proof.reads).toBe(4);
});

test("a carried review still needs both CI jobs on the new head", async () => {
  const { manual, state, runs, jobs, ready } = synchronized();
  runs[0].status = "in_progress";
  expect(await manual.advance(ready, authorized, allowScope)).toBe("checking");
  runs[0].status = "completed";
  jobs[1].conclusion = "failure";
  expect(await manual.advance(ready, authorized, allowScope)).toBe("ci_failed");
  expect(state.writes).toEqual([]);
});

test("any doubt about the synchronized change asks for a new review", async () => {
  const cases: Record<string, (ctx: ReturnType<typeof synchronized>) => void> = {
    "the PR changed": ({ proof }) => {
      proof.trees[sha].tree[0] = proof.file(proof.loops, "5");
    },
    "an extra file changed": ({ proof }) => {
      proof.trees[sha].tree.push(proof.file("src/extra.ts", "6"));
    },
    "the mode changed": ({ proof }) => {
      proof.trees[sha].tree[0] = proof.file(proof.loops, "3", "100755");
    },
    "a merge discarded develop": ({ proof }) => {
      proof.trees[sha].tree[1] = proof.file("src/a.ts", "2");
    },
    "develop touched the same file": ({ proof, hooks }) => {
      proof.trees[hooks.base].tree[0] = proof.file(proof.loops, "7");
      proof.trees[sha].tree[0] = proof.file(proof.loops, "8");
    },
    "the head lacks the live base": ({ proof }) => {
      proof.headBase = origin;
    },
    "a truncated tree": ({ proof }) => {
      proof.trees[origin].truncated = true;
    },
    "a refused tree": ({ proof }) => {
      proof.error = 404;
    },
    "earlier findings": ({ state }) => {
      state.comments = [summaryFor(reviewed, true)];
    },
    "an unfinished earlier review": ({ state }) => {
      state.comments = [summaryFor(reviewed, false, "running")];
    },
    "an untrusted summary": ({ state }) => {
      state.comments = [{ ...summaryFor(reviewed), user: { login: "someone", type: "User" } }];
    },
    "an earlier pending review": ({ state }) => {
      state.reviews = [
        { id: 8, user: summaryFor(reviewed).user, state: "PENDING", commit_id: reviewed },
      ];
    },
    "an earlier inconclusive review": ({ state }) => {
      state.reviews = [
        {
          id: 8,
          user: summaryFor(reviewed).user,
          state: "COMMENTED",
          commit_id: reviewed,
          body: "Look again",
        },
      ];
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const ctx = synchronized();
    change(ctx);
    const result = await ctx.manual.advance(ctx.ready, authorized, allowScope);
    expect({ name, result, writes: ctx.state.writes }).toEqual({
      name,
      result: "sent",
      writes: request,
    });
  }
});

test("feedback on the synchronized head always overrides the earlier review", async () => {
  // A review already requested for this head must finish.
  const asked = synchronized();
  expect((await asked.manual.send(num, sha, authorized)).result).toBe("sent");
  expect(await asked.manual.advance(asked.ready, authorized, allowScope)).toBe("waiting");
  expect(asked.state.writes).toEqual(request);

  // A newer GraphQL observation cannot be overruled by an older REST summary.
  const observed = synchronized();
  for (const codexReview of ["CLEAN", "COMMENTED"] as const)
    expect(
      await observed.manual.advance({ ...observed.ready, codexReview }, authorized, allowScope),
    ).toBe("waiting");
  expect(observed.state.writes).toEqual([]);

  // Objections arriving during CI stop the merge.
  for (const variant of [
    "findings",
    "running",
    "pending",
    "withdrawn",
    "request",
    "changes",
    "develop",
  ] as const) {
    const { manual, state, hooks, ready } = synchronized();
    hooks.afterCI = () => {
      if (variant === "findings") state.comments = [summaryFor(sha, true)];
      if (variant === "running") state.comments = [summaryFor(sha, false, "running")];
      if (variant === "pending")
        state.reviews = [{ id: 11, user: summaryFor(sha).user, state: "PENDING", commit_id: sha }];
      if (variant === "withdrawn") state.comments = [summaryFor(reviewed, true)];
      if (variant === "request") state.pull.requested_reviewers = [{ login: "maintainer" }];
      if (variant === "changes")
        state.reviews = [{ id: 9, state: "CHANGES_REQUESTED", user: { login: "owner" } }];
      if (variant === "develop") hooks.base = other;
    };
    const result = await manual.advance(ready, authorized, allowScope);
    expect({ variant, result, writes: state.writes }).toEqual({
      variant,
      result: "stale",
      writes: [],
    });
  }
});

test("a temporary failure neither requests a review nor records a comparison", async () => {
  const { manual, state, proof, ready } = synchronized();
  proof.error = 502;
  await expect(manual.advance(ready, authorized, allowScope)).rejects.toThrow("HTTP 502");
  expect(state.writes).toEqual([]);
  proof.error = 0;
  expect(await manual.advance(ready, authorized, allowScope)).toBe("merged");
});

test("the review client reads only complete trees of exact commits", async () => {
  const api = orchestratorReviewAPI(num);
  for (const path of ["git/trees/develop?recursive=1", "git/trees/" + sha, "git/commits/" + sha])
    await expect(api(path)).rejects.toThrow("Invalid orchestrator review operation");
});

test("a sync before the review never requests a review or merges", async () => {
  for (const stale of [true, false]) {
    const { manual, state, hooks } = automatic();
    if (stale) state.pull.base = { ref: "develop", sha: other };
    const updates: unknown[] = [];
    manual.refreshPull = async (n, head) => updates.push([n, head]);
    for (const codexReview of ["CLEAN", undefined] as const)
      await manual.advance({ ...linked, codexReview }, authorized);
    expect(updates).toEqual(stale ? [[num, sha]] : []);
    expect(state.writes).toEqual([]);
    expect(hooks.base).not.toBe(other);
  }
});

test("a pending Codex review of the live head prevents carrying an old approval", async () => {
  const { manual, state, ready } = synchronized();
  state.reviews = [{ id: 11, user: summaryFor(sha).user, state: "PENDING", commit_id: sha }];
  expect(await manual.advance(ready, authorized, allowScope)).toBe("waiting");
  expect(state.writes).toEqual([]);
});

test("current-head feedback in the last GitHub response stops an automatic merge", async () => {
  const { manual, state, ready, hooks } = synchronized();
  let afterCI = false;
  let reads = 0;
  hooks.afterCI = () => {
    afterCI = true;
  };
  const inner = manual.client(num);
  const user = summaryFor(sha).user;
  manual.client = () => async (path, method, body) => {
    // The old clean summary is still present while the current review arrives.
    if (afterCI && path === "pulls/32/reviews?per_page=100") {
      reads++;
      state.reviews = [
        { id: 11, user, state: "COMMENTED", commit_id: sha, body: "See inline finding." },
      ];
    }
    if (path === "pulls/32/comments?per_page=100")
      return [
        {
          id: 12,
          user,
          pull_request_review_id: 11,
          commit_id: sha,
          path: "src/ui/loops.js",
          body: "Incorrect filter.",
        },
      ];
    return inner(path, method, body);
  };
  expect(await manual.advance(ready, authorized, allowScope)).toBe("stale");
  expect(reads).toBe(1);
  expect(state.writes).toEqual([]);
});

test("an amend without a develop sync still requires review of the new head", async () => {
  const { manual, ready, hooks, proof, controls } = synchronized();
  // A worker with the older comparison could have cached this amend as identical.
  const db = new Queue().db;
  db.run(
    "CREATE TABLE orchestrator_carried(num INTEGER, sha TEXT, base TEXT, reviewed TEXT, same INTEGER)",
  );
  db.run("INSERT INTO orchestrator_carried VALUES(?,?,?,?,1)", [num, sha, hooks.base, reviewed]);
  proof.trees[reviewed] = proof.trees[sha];
  const inner = manual.client(num);
  manual.client = () => async (path, method, body) => {
    if (path === "compare/" + hooks.base + "..." + reviewed + "?per_page=1")
      return { base_commit: { sha: hooks.base }, merge_base_commit: { sha: hooks.base } };
    return inner(path, method, body);
  };
  const restarted = new OrchestratorReviews(db, controls, manual.client, manual.mergePull);
  expect(await restarted.advance(ready, authorized, allowScope)).toBe("sent");
  expect(proof.reads).toBe(0);
});

test("a sync request checks ancestry even when GitHub displays today's develop tip", async () => {
  const { manual, state, hooks } = automatic();
  const client = manual.client(num);
  manual.client = () => async (path, method, body) =>
    path === "compare/" + hooks.base + "..." + sha + "?per_page=1"
      ? { base_commit: { sha: hooks.base }, merge_base_commit: { sha: other }, behind_by: 1 }
      : client(path, method, body);
  const updated: unknown[] = [];
  manual.refreshPull = async (pr, revision) => updated.push([pr, revision]);
  expect(await manual.advance(linked, authorized)).toBe("updated");
  expect(updated).toEqual([[num, sha]]);
  expect(state.writes).toEqual([]);
});

test("PR435 a new owner request during CI supersedes the carried review", async () => {
  const { manual, state, ready, hooks } = synchronized();
  hooks.afterCI = () => {
    state.comments.push({
      id: 997,
      user: { login: "franprince", type: "User" },
      author_association: "OWNER",
      body: "@codex review",
      created_at: new Date().toISOString(),
    });
  };
  const result = await manual.advance(ready, authorized, allowScope);
  expect(state.comments.length).toBe(2);
  expect(state.writes, result).toEqual([]);
});

test("a command answered by the edited summary and ordinary discussion allow carryover", async () => {
  const { manual, state, ready } = synchronized();
  state.comments = [
    { ...summaryFor(reviewed), updated_at: "2026-12-19T12:00:00Z" },
    {
      id: 80,
      user: { login: "owner", type: "User" },
      author_association: "OWNER",
      body: "@codex review",
      created_at: "2026-12-19T11:00:00Z",
    },
    {
      id: 81,
      user: { login: "owner", type: "User" },
      author_association: "OWNER",
      body: "Thanks!",
      created_at: "2026-12-19T13:00:00Z",
    },
  ];
  expect(await manual.advance(ready, authorized, allowScope)).toBe("merged");
});

test("a direct request stops approval reuse without fabricating a running bot", async () => {
  const { manual, state, ready } = synchronized();
  state.comments.push({
    id: 1000,
    user: { login: "franprince", type: "User" },
    author_association: "OWNER",
    body: "@codex review",
    created_at: new Date().toISOString(),
  });
  expect(await manual.advance(ready, authorized, allowScope)).toBe("review_pending");
  expect(state.writes).toEqual([]);
  state.comments[0] = summaryFor(sha);
  expect(await manual.advance({ ...ready, codexReview: "CLEAN" }, authorized, allowScope)).toBe(
    "merged",
  );
});

test("an unanswered command expires without reviving the old approval or duplicating the request", async () => {
  for (const created_at of [new Date(Date.now() - 3600001).toISOString(), undefined]) {
    const { manual, state, ready } = synchronized();
    const command = {
      id: 80,
      user: { login: "owner", type: "User" },
      author_association: "OWNER",
      body: "@codex review",
      created_at,
    };
    state.comments.push(command, { ...command, id: 81, created_at: new Date().toISOString() });
    expect(await manual.advance(ready, authorized, allowScope)).toBe("review_pending");
    state.comments.pop();
    expect(await manual.advance(ready, authorized, allowScope)).toBe("sent");
    expect(await manual.advance(ready, authorized, allowScope)).toBe("waiting");
    expect(state.writes).toEqual(request);
  }
});

test("a local receipt arriving during the GitHub read prevents approval reuse", async () => {
  const { manual, state, controls, ready, proof } = synchronized();
  const db = new Queue().db;
  const inner = manual.client(num);
  const worker = new OrchestratorReviews(
    db,
    controls,
    () => async (path, method, body) => {
      if (path === "issues/32/comments?per_page=100")
        db.run("INSERT OR IGNORE INTO orchestrator_reviews VALUES(?,?,?,NULL)", [
          num,
          sha,
          Date.now(),
        ]);
      return inner(path, method, body);
    },
    manual.mergePull,
  );
  await worker.advance(ready, authorized, allowScope);
  expect(state.writes).toEqual([]);
  expect(proof.reads).toBe(0);
});

test("a direct command before the first summary also stops a concurrent automatic POST", async () => {
  for (const arrivesOn of [1, 2]) {
    const { manual, state, ready } = synchronized();
    state.comments = [];
    const inner = manual.client(num);
    let reads = 0;
    const command = {
      id: 89,
      user: { login: "owner", type: "User" },
      author_association: "OWNER",
      body: "@codex review",
      created_at: new Date().toISOString(),
    };
    manual.client = () => async (path, method, body) => {
      if (path === "issues/32/comments?per_page=100" && ++reads === arrivesOn)
        state.comments.push(command);
      return inner(path, method, body);
    };
    await manual.advance(ready, authorized, allowScope);
    expect(state.writes).toEqual([]);
    expect(await manual.advance(ready, authorized, allowScope)).toBe("review_pending");
    command.created_at = new Date(Date.now() - 3600001).toISOString();
    expect(await manual.advance(ready, authorized, allowScope)).toBe("sent");
    expect(state.writes).toEqual(request);
  }
});

test("the live summary answers a command even when an older summary remains", async () => {
  const { manual, state, ready } = synchronized();
  const now = Date.now();
  state.comments.push(
    {
      id: 80,
      user: { login: "owner", type: "User" },
      author_association: "OWNER",
      body: "@codex review",
      created_at: new Date(now - 600_000).toISOString(),
    },
    { ...summaryFor(sha), id: 81, updated_at: new Date(now - 120_000).toISOString() },
  );
  expect(await manual.advance({ ...ready, codexReview: "CLEAN" }, authorized, allowScope)).toBe(
    "merged",
  );
});
