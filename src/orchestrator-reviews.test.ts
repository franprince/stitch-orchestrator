import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { ReviewControls } from "./quota";
import {
  github,
  GitHubError,
  mergeOrchestratorPR,
  orchestratorReviewAPI,
  type API,
} from "./github";
import { ownRepo } from "./loop-api";
import { OrchestratorReviews } from "./orchestrator-reviews";
import type { Row } from "./metrics";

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

function setup(
  onPost: () => unknown = () => ({ id: 45, body: "@codex review" }),
) {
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
  expect(concurrent).toEqual([
    { result: "merged", commit: other },
    { result: "stale" },
  ]);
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
  const { manual } = readyToMerge();
  for (const [status, result] of [
    [403, "refused"],
    [405, "blocked"],
    [409, "stale"],
    [500, "unknown"],
    [0, "unknown"],
  ] as const) {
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
  expect(state.writes).toEqual([
    ["POST", "issues/32/comments", { body: "@codex review" }],
  ]);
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
    await expect(api(path, verb, body)).rejects.toThrow(
      "Invalid orchestrator review operation",
    );
});
