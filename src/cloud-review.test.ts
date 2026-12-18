import { test, expect } from "bun:test";
import { Worker } from "./worker";
import { Queue, fullName } from "./queue";
import type { API } from "./github";
import { batchSummaries, summarize, classify } from "./metrics";
import { previewCloud } from "../tools/review-cloud";

const repo = "nihongo-renshuu",
  base_sha = "b".repeat(40);
const bot = { login: "chatgpt-codex-connector[bot]", type: "Bot" };
const css = {
  pr: 1,
  paths: ["app/style.css"],
  head_sha: "a".repeat(40),
  lines: 2,
};
const code = {
  pr: 2,
  paths: ["src/game.ts"],
  head_sha: "c".repeat(40),
  lines: 2,
};

function sandbox(items = [code]) {
  const env: Record<string, string> = { NIHONGO_RENSHUU_REVIEW_MODE: "github" };
  for (const role of ["", "HAIKU_REVIEW_", "OPUS_VALIDATION_", "OPUS_"]) {
    const prefix = "NIHONGO_RENSHUU_" + role + "ROUTINE_";
    env[prefix + "ID"] = "trig_" + role + "test";
    env[prefix + "TOKEN"] = "private";
  }
  const signals = { stale: false, failure: false };
  const reviews: any[] = [],
    comments: any[] = [],
    posts: any[] = [],
    calls: any[] = [];
  const results = new Map<string, any>();
  const api: API = async (p, m = "GET", body) => {
    if (m !== "GET") {
      posts.push({ p, m, body });
      if (signals.failure) throw Error("unknown");
      return { id: 123, ...body };
    }
    if (p === "branches/develop")
      return { commit: { sha: signals.stale ? "7".repeat(40) : base_sha } };
    if (p.startsWith("git/matching-refs/heads/")) {
      const ref = p.slice("git/matching-refs/".length);
      return results.has(ref)
        ? [
            {
              ref: "refs/" + ref,
              object: { type: "commit", sha: results.get(ref).sha },
            },
          ]
        : [];
    }
    if (p.startsWith("commits/"))
      return [...results.values()].find((c) => p === "commits/" + c.sha);
    const i = items.find(
      (i) => p.includes(i.head_sha) || p.startsWith("pulls/" + i.pr),
    )!;
    const files = [
      {
        filename: i.paths[0],
        patch: "@@ -1 +1 @@\n-x\n+y",
        status: "modified",
        additions: 1,
        deletions: 1,
      },
    ];
    if (p.startsWith("compare/"))
      return {
        base_commit: { sha: base_sha },
        merge_base_commit: { sha: base_sha },
        files,
      };
    if (p.includes("/files?")) return files;
    if (p.includes("/reviews?")) return reviews;
    if (p.includes("/comments?")) return comments;
    if (p === "pulls/" + i.pr)
      return {
        number: i.pr,
        state: "open",
        head: {
          sha: i.head_sha,
          ref: "stitch/test",
          repo: { full_name: fullName(repo) },
        },
        base: { ref: "develop" },
        additions: 1,
        deletions: 1,
        changed_files: 1,
      };
    throw Error("Unexpected read " + p);
  };
  const request = (async (url: string, args: RequestInit) => {
    const text = JSON.parse(JSON.parse(String(args.body)).text);
    const session = "session_r" + calls.length;
    calls.push({ ...text, url, session });
    return Response.json({ claude_code_session_id: session });
  }) as unknown as typeof fetch;
  const q = new Queue();
  const boot = () =>
    new Worker(
      q,
      () => api,
      request,
      env,
      async () => {
        throw Error("CLI must never run");
      },
    );
  const worker = boot(),
    current = () => worker.all()[0];
  function answer(verdict: string, invalid = "") {
    const last = calls.at(-1);
    const item = items.find((i) => i.pr === last.pr)!;
    const decision = JSON.stringify({
      verdict,
      path: item.paths[0],
      reason: "private output",
    });
    results.set("heads/" + last.branch, {
      sha: String(calls.length).repeat(40),
      parents: [{ sha: invalid === "base" ? "7".repeat(40) : base_sha }],
      stats: { total: 0 },
      files: invalid === "file" ? [{}] : [],
      commit: {
        message:
          "Stitch-Review: " +
          last.id +
          " " +
          last.pr +
          " " +
          (invalid === "sha" ? base_sha : last.head_sha) +
          "\n" +
          decision +
          "\n\nClaude-Session: https://claude.ai/code/" +
          (invalid === "session" ? "session_wrong" : last.session),
      },
    });
  }
  function submit(state = "APPROVED", item = items[0]) {
    reviews.push({
      id: reviews.length + 1,
      commit_id: item.head_sha,
      user: bot,
      state,
    });
    if (state === "COMMENTED")
      comments.push({
        id: 33,
        user: bot,
        commit_id: item.head_sha,
        pull_request_review_id: reviews.length,
        path: item.paths[0],
        body: "P1 · private finding",
      });
  }
  return {
    worker,
    boot,
    api,
    env,
    signals,
    reviews,
    comments,
    posts,
    calls,
    answer,
    submit,
    current,
    start: () => worker.launch({ repo, base_sha, items }),
    poll: () => boot().tick([repo]),
  };
}

test("only the classifier can request Codex, even across restarts in a mixed batch", async () => {
  const s = sandbox([css, code]);
  expect(await previewCloud(s.api, repo, 1)).toMatchObject({ action: "haiku" });
  expect(await previewCloud(s.api, repo, 2)).toMatchObject({
    action: "request-codex",
  });
  expect(s.posts).toHaveLength(0);
  await s.start();
  await s.poll();
  expect(s.posts).toEqual([
    { p: "issues/2/comments", m: "POST", body: { body: "@codex review" } },
  ]);
  expect(s.calls.map((x) => x.mode)).toEqual(["haiku-review"]);
  expect(s.calls[0].url).toContain("trig_HAIKU_REVIEW_test/fire");
  const [batch] = batchSummaries([s.current()]);
  expect(batch.cloud).toBeTrue();
  expect(batch.items.map((i) => i.primary?.model)).toEqual(["haiku", "codex"]);
  s.submit("APPROVED", code);
  s.answer("ok");
  await s.poll();
  expect(s.calls.map((x) => x.mode)).toEqual(["haiku-review", "batch"]);
  expect(s.current().session).toBe("session_r1");
  expect(s.calls[1].primary_review.map((r: any) => r.reviewer)).toEqual([
    "haiku",
    "codex",
  ]);
  expect(JSON.stringify(batchSummaries([s.current()]))).not.toMatch(
    /private|session_r|claude\/review/,
  );
});
test("current Codex findings go to Opus without another mention and a confirmation blocks", async () => {
  const s = sandbox();
  s.submit("COMMENTED");
  expect(await previewCloud(s.api, repo, 2)).toMatchObject({
    action: "reuse-codex",
  });
  await s.start();
  await s.poll();
  expect(s.posts).toEqual([]);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]).toMatchObject({
    mode: "opus-validation",
    codex_reviews: [1],
    codex_comments: [33],
  });
  expect(s.calls[0].url).toContain("trig_OPUS_VALIDATION_test/fire");
  s.answer("confirm");
  await s.poll();
  expect(s.current()).toMatchObject({
    state: "waiting",
    reviewVerdict: "blocked",
  });
  expect(s.calls).toHaveLength(1);
  expect(
    classify(
      [{ repo, num: 2, sha: code.head_sha, reviewed: false } as any],
      [s.current()],
    )[0].reviewed,
  ).toBeTrue();
});
test("a preexisting Codex finding on CSS matters even though only Haiku was requested", async () => {
  const s = sandbox([css]);
  s.submit("COMMENTED");
  await s.start();
  s.answer("ok");
  await s.poll();
  expect(s.calls.map((x) => x.mode)).toEqual([
    "haiku-review",
    "opus-validation",
  ]);
  s.answer("dismiss");
  await s.poll();
  expect(s.current().primaryReviews![0]).toMatchObject({
    reviewer: "haiku",
    verdict: "ok",
    validation: { verdict: "dismiss" },
  });
  expect(s.posts).toEqual([]);
  expect(s.calls.at(-1).mode).toBe("batch");
});
test("Haiku proposed blockers also require Opus and uncertainty never releases them", async () => {
  const s = sandbox([css]);
  await s.start();
  s.answer("block");
  await s.poll();
  expect(s.calls[1].haiku.path).toBe(css.paths[0]);
  s.answer("uncertain");
  await s.poll();
  expect(s.current().state).toBe("waiting");
  expect(s.current().primaryReviews![0].verdict).toBe("manual");
  expect(s.posts).toEqual([]);
});
test("ignore spoofed, dismissed and unrelated reviews and never interpret silence as approval", async () => {
  const s = sandbox();
  s.reviews.push(
    {
      id: 1,
      user: { ...bot, type: "User" },
      commit_id: code.head_sha,
      state: "APPROVED",
    },
    { id: 2, user: bot, commit_id: css.head_sha, state: "APPROVED" },
    { id: 3, user: bot, commit_id: code.head_sha, state: "DISMISSED" },
  );
  await s.start();
  await s.poll();
  expect(s.posts).toHaveLength(1);
  expect(s.current().state).toBe("awaiting");
  s.submit("COMMENTED");
  s.comments.length = 0;
  await s.poll();
  expect(s.calls).toEqual([]);
  expect(s.current().state).toBe("waiting");
  expect(s.current().primaryReviews![0].verdict).toBe("manual");
});
test("a new finding or changed GitHub decision invalidates the integration", async () => {
  const s = sandbox();
  s.submit();
  await s.start();
  expect(s.posts).toEqual([]);
  expect(await s.worker.fresh(s.current(), s.api)).toBeTrue();
  s.submit("COMMENTED");
  expect(await s.worker.fresh(s.current(), s.api)).toBeFalse();
});
test("review-only routine results must be empty commits for this job, base, SHA and session", async () => {
  for (const invalid of ["base", "sha", "file", "session"]) {
    const s = sandbox([css]);
    await s.start();
    s.answer("ok", invalid);
    await s.poll();
    expect(s.calls).toHaveLength(1);
    expect(s.current().state).toBe("waiting");
  }
});
test("fail closed on ambiguous dispatch, missing configuration, pauses, stale base and incomplete reviews", async () => {
  for (const problem of [
    "fault",
    "config",
    "duplicate",
    "pause",
    "stale",
    "truncation",
    "request",
  ]) {
    const s = sandbox();
    if (problem === "fault") s.signals.failure = true;
    if (problem === "config")
      delete s.env.NIHONGO_RENSHUU_OPUS_VALIDATION_ROUTINE_TOKEN;
    if (problem === "duplicate")
      s.env.NIHONGO_RENSHUU_OPUS_VALIDATION_ROUTINE_ID = "trig_test";
    if (problem === "pause")
      s.worker.controls.change(new URLSearchParams("revision=0&action=pause"), [
        repo,
      ]);
    if (problem === "stale") s.signals.stale = true;
    if (problem === "truncation") for (let i = 0; i < 100; i++) s.submit();
    if (problem === "request") s.submit("CHANGES_REQUESTED");
    await s.start();
    expect(s.posts.length).toBe(problem === "fault" ? 1 : 0);
    expect(s.calls).toEqual([]);
    expect(s.current().state).toBe(problem === "pause" ? "awaiting" : "hold");
  }
});
test("dashboard attributes reviews only to the Codex bot on the current SHA", () => {
  const review = {
    author: { login: "chatgpt-codex-connector", __typename: "Bot" },
    state: "COMMENTED",
    commit: { oid: code.head_sha },
  };
  const row = (r: any) =>
    summarize(
      {
        headRefOid: code.head_sha,
        commits: { totalCount: 1 },
        labels: { nodes: [] },
        reviews: { totalCount: 1, nodes: [r] },
      },
      repo,
    );
  expect(row(review).codexReview).toBe("COMMENTED");
  expect(
    row({ ...review, commit: { oid: base_sha } }).codexReview,
  ).toBeUndefined();
  expect(
    row({ ...review, author: { ...review.author, __typename: "User" } })
      .codexReview,
  ).toBeUndefined();
});
test("a dashboard request cannot make a simple PR trigger Codex", async () => {
  const s = sandbox([css]);
  s.worker.requests.enqueue({ repo, num: css.pr, sha: css.head_sha });
  await s.worker.launch({ repo, base_sha, items: [css], manual: true });
  expect(s.current().manual).toBeTrue();
  expect(s.posts).toHaveLength(0);
  expect(s.calls.map((x) => x.mode)).toEqual(["haiku-review"]);
});
test("a late blocker invalidates an earlier Opus dismissal", async () => {
  const s = sandbox();
  s.submit("COMMENTED");
  await s.start();
  s.comments[0].body = "Completely different finding";
  s.answer("dismiss");
  await s.poll();
  expect(s.calls.map((x) => x.mode)).toEqual(["opus-validation"]);
  expect(s.current().session).toBeUndefined();
});
test("a stale poll cannot repeat a dispatch or overwrite a newer verdict", async () => {
  const s = sandbox();
  await s.start();
  const copy = s.current();
  s.submit("COMMENTED");
  await s.poll();
  await s.boot().step(copy);
  expect(s.calls.map((c) => c.mode)).toEqual(["opus-validation"]);
  s.answer("dismiss");
  await s.poll();
  await s.boot().step(copy);
  expect(s.calls.map((c) => c.mode)).toEqual(["opus-validation", "batch"]);
  expect(s.current().session).toBe("session_r1");
});
test("a missing or unconfirmed GitHub response never becomes an approval", async () => {
  for (const phase of ["sending", "review"] as const) {
    const s = sandbox();
    await s.start();
    const b = s.current();
    b.started -= 3700000;
    b.cloud!.phase = phase;
    s.worker.save(b, "awaiting");
    await s.poll();
    expect(s.current().session).toBeUndefined();
    expect(s.current().state).toBe("waiting");
    expect(s.posts).toHaveLength(1);
    expect(s.calls).toEqual([]);
  }
});
