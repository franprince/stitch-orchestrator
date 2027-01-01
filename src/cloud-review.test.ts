import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { previewCloud } from "../tools/review-cloud";
import { inspectConcurrency } from "./batch-limits";
import { Dashboard } from "./dashboard";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { type API, GitHubError } from "./github";
import { batchSummaries, classify, Metrics, summarize } from "./metrics";
import { GitHubLogin } from "./oauth";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import {
  classifyRoutineRejection,
  MAX_ROUTINE_DISPATCH_RETRIES,
  routineDispatchRetryAt,
} from "./review/cloud-review";
import { githubFeedback } from "./review/github-review";
import { loopBudget } from "./review/loop-budget";
import { defaults } from "./review/review-model";
import { remoteReviewTimeout } from "./review/review-report";
import { reviewTarget } from "./review/review-requests";
import { fireRoutine } from "./review/routine";

const repo = "nihongo-renshuu",
  base_sha = "b".repeat(40);
const bot = { id: 42, login: "chatgpt-codex-connector[bot]", type: "Bot" };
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
  const signals = {
    ciError: undefined as Error | undefined,
    stale: false,
    failure: false,
    red: false,
    rejected: 0,
  };
  const reviews: any[] = [],
    comments: any[] = [],
    issues: any[] = [],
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
    if (p.startsWith("actions/runs?") && signals.ciError) throw signals.ciError;
    if (p.startsWith("actions/runs?"))
      return {
        workflow_runs: signals.red
          ? [
              {
                id: 1234,
                head_sha: code.head_sha,
                head_branch: "stitch/test",
                path: ".github/workflows/ci.yml",
                event: "pull_request",
                status: "completed",
                conclusion: "failure",
              },
            ]
          : [],
      };
    if (p.startsWith("pulls?state=all")) return [];
    if (p.startsWith("pulls?state=open"))
      return Promise.all(items.map((i) => api("pulls/" + i.pr)));
    if (p.startsWith("contents/.github/workflows/"))
      return { encoding: "base64", content: btoa("on: pull_request") };
    if (/^issues\/\d+\/comments\?per_page=100$/.test(p)) return issues;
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
    const i = items.find((i) => p.includes(i.head_sha) || p.startsWith("pulls/" + i.pr))!;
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
        title: "Test PR",
        draft: false,
        created_at: "2026-01-01T00:00:00Z",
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
  const astra: { requests: any[]; verdict: string } = {
    requests: [],
    verdict: "ok",
  };
  const request = (async (url: string, args: RequestInit) => {
    if (url === "https://api.openai.com/v1/responses") {
      astra.requests.push(JSON.parse(String(args.body)));
      expect(new Headers(args.headers).get("Authorization")).toBe("Bearer private-astra");
      expect(args.redirect).toBe("error");
      if (astra.verdict === "timeout") throw Error("timeout");
      if (astra.verdict === "limited") return new Response(null, { status: 429 });
      const text = JSON.stringify({
        verdict: astra.verdict,
        path: code.paths[0],
        reason: "private finding",
      });
      return Response.json({
        status: "completed",
        model: "gpt-6.3-astra",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text }],
          },
        ],
      });
    }
    if (signals.rejected) return Response.json({}, { status: signals.rejected });
    const text = JSON.parse(JSON.parse(String(args.body)).text);
    const session = "session_r" + calls.length;
    calls.push({ ...text, url, session });
    return Response.json({ claude_code_session_id: session });
  }) as unknown as typeof fetch;
  const q = new Queue();
  const boot = () =>
    new ApprovedWorker(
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
      author_association: "NONE",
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
    astra,
    worker,
    boot,
    api,
    env,
    signals,
    reviews,
    comments,
    issues,
    posts,
    calls,
    results,
    answer,
    submit,
    current,
    start: () => worker.launch({ repo, base_sha, items }),
    poll: () => boot().tick([repo]),
  };
}

test("a failed run interrupts even a pending cloud review", async () => {
  const s = sandbox();
  await s.start();
  expect(s.posts).toHaveLength(1);
  s.signals.red = true;
  await s.poll();
  expect(s.current().state).toBe("retryQueued");
  expect(s.current().reviewVerdict).toBeUndefined();
  expect(s.calls).toHaveLength(0);
  expect(s.posts).toHaveLength(1);
});

test("cloud mode sends red CI straight to Opus and still gates the repair on GitHub review", async () => {
  const s = sandbox();
  s.signals.red = true;
  const failure = {
    pr: code.pr,
    head_sha: code.head_sha,
    run_id: 1234,
    run_attempt: 1,
  };
  await s.worker.launch({
    repo,
    base_sha,
    items: [code],
    sourceFailures: [failure],
  });
  expect(s.posts).toHaveLength(0);
  expect(s.calls[0].url).toContain("trig_OPUS_test");
  expect(s.calls[0].ci_fix.source_failures[0]).toMatchObject(failure);
  expect(s.calls[0].primary_review).toBeUndefined();
  const { id, session } = s.current();
  s.results.set("heads/claude/stitch-" + id, {
    sha: "d".repeat(40),
    parents: [{ sha: base_sha }],
    stats: { total: 2 },
    files: [{ filename: code.paths[0], patch: "@@ -1 +1 @@\n-x\n+fixed" }],
    commit: {
      message: "Stitch-Result: " + id + " ok\nClaude-Session: https://claude.ai/code/" + session,
    },
  });
  await s.poll();
  expect(s.current().reviewVerdict).toBeUndefined();
  expect(s.posts.map((p) => p.p)).toEqual(["issues/2/comments"]);
  s.submit();
  await s.poll();
  expect(s.current().state).toBe("checking");
  expect(s.posts.map((p) => p.p)).toEqual(["issues/2/comments", "pulls"]);
  expect(s.calls).toHaveLength(1);
  s.submit("CHANGES_REQUESTED");
  expect(await s.worker.fresh(s.current(), s.api)).toBeFalse();
});

// The v1 summary is edited in place. The separate receipt and reactions
// are intentionally absent from the clean fixture.
function summary(item = code, fields: Record<string, unknown> = {}) {
  const payload = {
    code_review: {
      commit_sha: item.head_sha,
      has_any_findings: false,
      has_unresolved_findings: false,
      status: "completed",
      ...fields,
    },
    security_review: {
      commit_sha: null,
      has_any_findings: null,
      has_unresolved_findings: null,
      status: null,
    },
  };
  return {
    id: 100,
    user: bot,
    body:
      "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
      JSON.stringify(payload) +
      " -->\n\n<details>…</details>",
  };
}
test("a clean v1 summary completes the exact SHA without a formal approval or second mention", async () => {
  const s = sandbox();
  await s.start();
  s.issues.push(
    summary(code, {
      status: "running",
      has_any_findings: null,
      has_unresolved_findings: null,
    }),
  );
  await s.poll();
  expect(s.calls).toHaveLength(0);
  s.issues[0] = summary();
  await s.poll();
  expect(s.posts).toHaveLength(1);
  expect(s.reviews).toHaveLength(0);
  expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
  expect(s.current().primaryReviews![0].verdict).toBe("ok");
  s.issues[0] = summary(code, { status: "running" });
  expect(await s.worker.fresh(s.current(), s.api)).toBeFalse();
});
test("reuse a running or clean cloud review even if the worker never requested it", async () => {
  for (const item of [code, css]) {
    const s = sandbox([item]);
    s.issues.push(summary(item, { status: "running" }));
    await s.start();
    if (item === css) s.answer("ok");
    await s.poll();
    expect(s.calls.some((c) => c.mode === "batch")).toBeFalse();
    s.issues[0] = summary(item);
    await s.poll();
    expect(s.posts).toHaveLength(0);
    expect(s.calls.map((c) => c.mode)).toEqual(
      item === code ? ["batch"] : ["haiku-review", "batch"],
    );
    expect(await previewCloud(s.api, repo, item.pr)).toMatchObject({
      action: item === code ? "reuse-codex" : "haiku",
      codexVerdict: "ok",
    });
  }
});
test("no approval from receipts, reactions, another commit, spoofing, malformed data or a new schema", async () => {
  const s = sandbox();
  for (const comment of [
    summary(css),
    { ...summary(), user: { ...bot, type: "User" } },
    { ...summary(), user: { login: "other[bot]", type: "Bot" } },
    {
      ...summary(),
      body: "<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues. :+1:",
    },
    { ...summary(), body: summary().body.replace(":v1", ":v2") },
    {
      ...summary(),
      body: summary().body.replace("code_review", "other_review"),
    },
    { ...summary(), body: summary().body.replace("false", "oops") },
    summary(code, { status: "failed" }),
    summary(code, { has_unresolved_findings: true }),
    summary(code, { has_any_findings: null }),
    summary(code, { has_any_findings: "false" }),
  ]) {
    s.issues[0] = comment;
    expect((await githubFeedback(s.api, code)).verdict).not.toBe("ok");
  }
  s.issues.splice(0, 1, summary(), { ...summary(), id: 200 });
  await expect(githubFeedback(s.api, code)).rejects.toThrow();
});
test("wait for the findings and prefer real inline evidence even over a clean marker", async () => {
  const s = sandbox();
  s.issues.push(summary(code, { has_any_findings: true, has_unresolved_findings: true }));
  await s.start();
  expect(s.calls).toHaveLength(0);
  s.submit("COMMENTED");
  s.issues[0] = summary();
  await s.poll();
  expect(s.calls.map((c) => c.mode)).toEqual(["opus-validation"]);
  expect(s.posts).toHaveLength(0);
});
test("the panel counts clean Codex results separately from required GitHub approvals", () => {
  const pr = {
    number: code.pr,
    headRefOid: code.head_sha,
    labels: { nodes: [] },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0 },
    reviewDecision: "REVIEW_REQUIRED",
  };
  const row = (comment: any) =>
    classify(
      [
        summarize(
          {
            ...pr,
            comments: {
              nodes: [
                {
                  author: {
                    __typename: "Bot",
                    login: "chatgpt-codex-connector",
                  },
                  body: comment.body,
                },
              ],
            },
          },
          repo,
        ),
      ],
      [],
    )[0];
  expect(row(summary())).toMatchObject({
    codexReview: "CLEAN",
    reviewed: true,
    githubReviewed: false,
    reviewDecision: "REVIEW_REQUIRED",
  });
  expect(row(summary(code, { status: "running" }))).toMatchObject({
    codexReview: "RUNNING",
    reviewed: false,
  });
  expect(row(summary(css)).reviewed).toBeFalse();
  expect(JSON.stringify(row(summary()))).not.toContain("codex-review-state");
});
test("only the classifier can request Codex, even across restarts in a mixed batch", async () => {
  const s = sandbox([css, code]);
  expect(await previewCloud(s.api, repo, 1)).toMatchObject({ action: "haiku" });
  expect(await previewCloud(s.api, repo, 2)).toMatchObject({
    action: "request-codex",
  });
  expect(s.posts).toHaveLength(0);
  await s.start();
  await s.poll();
  expect(s.posts).toEqual([{ p: "issues/2/comments", m: "POST", body: { body: "@codex review" } }]);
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
  expect(s.calls[1].primary_review.map((r: any) => r.reviewer)).toEqual(["haiku", "codex"]);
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
    classify([{ repo, num: 2, sha: code.head_sha, reviewed: false } as any], [s.current()])[0]
      .reviewed,
  ).toBeTrue();
});
test("a one-off Astra retry requires consent and still validates existing Codex findings", async () => {
  const s = sandbox();
  s.env.OPENAI_API_KEY = "private-astra";
  s.submit("COMMENTED");
  await s.start();
  s.answer("confirm");
  await s.poll();
  const parent = s.current();
  const { db } = s.worker.q;
  const panel = new Dashboard(
    s.worker,
    new Releases(db),
    [repo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
  );
  const row = {
    repo,
    num: code.pr,
    sha: code.head_sha,
    state: "OPEN",
    base: "develop",
  };
  db.run("INSERT INTO metrics VALUES(?,?,?)", [repo, row.num, JSON.stringify(row)]);
  const form = new URLSearchParams({
    repo,
    pr: String(row.num),
    sha: row.sha,
    batch: parent.id,
  });
  expect(panel.requestReview(form)).toBe("stale");
  form.set("action", "astra");
  expect(await panel.resolveBlock(form, () => true)).toBe("invalid");
  form.set("metered", "yes");
  expect(await panel.resolveBlock(form, () => true)).toBe("queued");
  const worker = s.boot();
  worker.client = () => async (path, method, body) =>
    path.startsWith("pulls?state=open")
      ? [await s.api("pulls/" + code.pr)]
      : s.api(path, method, body);
  await worker.tick([repo]);
  expect(s.astra.requests).toHaveLength(1);
  expect(s.calls.map((c) => c.mode)).toEqual(["opus-validation", "opus-validation"]);
  expect(s.current().cloud?.jobs[0].reviewer).toBe("astra");
  expect(s.current().session).toBeUndefined();
  expect(s.posts).toEqual([]);
  expect(worker.selectors.read(repo).settings).toEqual(defaults);
});
test("a preexisting Codex finding on CSS matters even though only Haiku was requested", async () => {
  const s = sandbox([css]);
  s.submit("COMMENTED");
  await s.start();
  s.answer("ok");
  await s.poll();
  expect(s.calls.map((x) => x.mode)).toEqual(["haiku-review", "opus-validation"]);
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
test("Astra reassessment of an inconclusive Codex comment requires a fresh Opus decision", async () => {
  for (const verdict of ["dismiss", "confirm", "uncertain"]) {
    const s = sandbox();
    s.env.OPENAI_API_KEY = "private-astra";
    s.submit("COMMENTED");
    s.comments.length = 0;
    await s.start();
    const first = s.current();
    expect(first.primaryReviews![0].verdict).toBe("manual");
    const panel = new Dashboard(
      s.worker,
      new Releases(s.worker.q.db),
      [repo],
      [],
      new GitHubLogin({ client: "", key: "", owner: "" }),
    );
    s.worker.q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
      repo,
      code.pr,
      JSON.stringify({
        repo,
        num: code.pr,
        sha: code.head_sha,
        state: "OPEN",
        base: "develop",
        updated: "2026-12-18",
        scope: { status: "ok" },
      }),
    ]);
    const row = () => panel.snapshot("").rows[0];
    expect(row().processing?.status).toBe("manual");
    expect(row().resolution?.status).toBe("manual");
    const form = new URLSearchParams({
      repo,
      pr: String(code.pr),
      sha: code.head_sha,
      batch: first.id,
      action: "reevaluate",
      metered: "yes",
    });
    expect(await panel.resolveBlock(form, () => true)).toBe("queued");
    expect(row().resolution?.status).toBe("queued");
    await s.poll();
    expect(s.current()).toMatchObject({
      isolatedFrom: first.id,
      review: { model: "opus" },
      primaryReviews: [],
      astra: { reassess: "manual" },
    });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({
      mode: "opus-validation",
      codex_reviews: [1],
      primary_model: "gpt-6.3-astra",
    });
    s.answer(verdict);
    await s.poll();
    expect(s.posts).toEqual([]);
    expect(s.astra.requests).toHaveLength(1);
    expect(s.calls.filter((c) => c.mode === "batch")).toHaveLength(verdict === "dismiss" ? 1 : 0);
    expect(s.current().primaryReviews![0]).toMatchObject({
      reviewer: "astra",
      verdict: verdict === "dismiss" ? "ok" : verdict === "confirm" ? "blocked" : "manual",
    });
    expect(s.worker.selectors.read(repo).settings).toEqual(defaults);
    expect(s.worker.findById(first.id)?.recovery?.[0].next).toBe(s.current().id);
    expect(JSON.stringify(panel.snapshot(""))).not.toContain("private");
  }
});

test("only a confirmed unanswered Codex mention can switch to Astra after timeout", async () => {
  const s = sandbox();
  s.env.OPENAI_API_KEY = "private-astra";
  await s.start();
  const pending = s.current();
  pending.started -= 3_600_001;
  s.worker.save(pending, "awaiting");
  await s.poll();
  const parent = s.current();
  const request = {
    repo,
    num: code.pr,
    sha: code.head_sha,
    astraBatch: parent.id,
  };
  expect(reviewTarget([parent], request)?.reassess).toBe("manual");
  const job = parent.cloud!.jobs[0];
  delete job.commentId;
  expect(reviewTarget([parent], request)).toBeUndefined();
  s.worker.requests.enqueue(request);
  await s.poll();
  expect(s.posts).toHaveLength(1);
  expect(s.astra.requests).toHaveLength(1);
  expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
  expect(s.current().review?.model).toBe("opus");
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
    if (problem === "config") delete s.env.NIHONGO_RENSHUU_OPUS_VALIDATION_ROUTINE_TOKEN;
    if (problem === "duplicate") s.env.NIHONGO_RENSHUU_OPUS_VALIDATION_ROUTINE_ID = "trig_test";
    if (problem === "pause")
      s.worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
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
  expect(row({ ...review, commit: { oid: base_sha } }).codexReview).toBeUndefined();
  expect(
    row({ ...review, author: { ...review.author, __typename: "User" } }).codexReview,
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

function selectModels(s: ReturnType<typeof sandbox>, options: Record<string, string>) {
  const form = new URLSearchParams({
    repo,
    mode: "github",
    action: "save",
    revision: String(s.worker.selectors.read(repo).revision),
    ...defaults,
    lines: "400",
    files: "8",
    ...options,
  });
  expect(s.worker.selectors.change(form, [repo]).result).toBe("saved");
}

test("routing is fixed for an active job even across a settings change and restart", async () => {
  const s = sandbox();
  selectModels(s, { standard: "haiku", standardBatch: "opus" });
  await s.start();
  expect(s.calls[0].mode).toBe("haiku-review");
  selectModels(s, { standard: "codex" });
  s.answer("ok");
  await s.poll();
  expect(s.calls[1].url).toContain("/trig_OPUS_test/");
  expect(s.current().primaryReviews?.[0].reviewer).toBe("haiku");
  expect(s.posts).toHaveLength(0);
});
test("custom complex threshold selects Astra without a Codex mention and passes a finding to Opus", async () => {
  const s = sandbox();
  s.env.NIHONGO_RENSHUU_ASTRA_API_KEY = "private-astra";
  s.astra.verdict = "block";
  selectModels(s, { lines: "2", complex: "astra", metered: "yes" });
  await s.start();
  expect(s.astra.requests[0]).toMatchObject({
    model: "gpt-6.3-astra",
    store: false,
    tools: [],
  });
  expect(JSON.parse(s.astra.requests[0].input)).toMatchObject({
    repo,
    head_sha: code.head_sha,
    base_sha,
  });
  expect(s.calls[0].mode).toBe("opus-validation");
  expect(s.calls[0].haiku.reason).toContain("gpt-6.3-astra");
  expect(s.posts).toHaveLength(0);
  s.answer("confirm");
  await s.poll();
  expect(s.current().reviewVerdict).toBe("blocked");
  expect(s.astra.requests).toHaveLength(1);
  const summary = batchSummaries([s.current()]);
  expect(summary[0].items[0].primary).toMatchObject({
    model: "astra",
    tier: "complex",
    validation: "confirm",
  });
  expect(JSON.stringify(summary)).not.toContain("private");
  expect(JSON.stringify(s.current())).not.toContain("private-astra");
});
test("a primary Astra 429 waits across restarts and rechecks live inputs before resending", async () => {
  for (const stale of [true, false]) {
    const s = sandbox();
    s.env.OPENAI_API_KEY = "private-astra";
    selectModels(s, { standard: "astra", metered: "yes" });
    s.astra.verdict = "limited";
    await s.start();
    const batch = s.current();
    expect(batch.cloud?.phase).toBe("review");
    expect(batch.cloud?.jobs[0].retryAt).toBeGreaterThan(Date.now());
    await s.poll();
    expect(s.astra.requests).toHaveLength(1);
    expect(s.calls).toHaveLength(0);
    const latest = s.current();
    latest.cloud!.jobs[0].retryAt = 1;
    s.worker.q.db.run("UPDATE loop_provider_cooldown SET until=0");
    s.worker.save(latest, "awaiting");
    s.astra.verdict = "ok";
    s.signals.stale = stale;
    await s.poll();
    expect(s.astra.requests).toHaveLength(stale ? 1 : 2);
    expect(s.calls.map((c) => c.mode)).toEqual(stale ? [] : ["batch"]);
  }
});
test("Astra preflight and ambiguous submission never fall back or double charge", async () => {
  for (const missing of [true, false]) {
    const s = sandbox();
    s.env.NIHONGO_RENSHUU_ASTRA_API_KEY = "private-astra";
    selectModels(s, { standard: "astra", metered: "yes" });
    if (missing) delete s.env.NIHONGO_RENSHUU_ASTRA_API_KEY;
    s.astra.verdict = "timeout";
    await s.start();
    expect(s.current().state).toBe("hold");
    await s.poll();
    expect(s.current().state).toBe("waiting");
    expect(s.astra.requests).toHaveLength(missing ? 0 : 1);
    expect(s.posts).toHaveLength(0);
    expect(s.calls).toHaveLength(0);
  }
});
test("explicit Sonnet review uses its own routine and existing Codex findings still go to Opus", async () => {
  const s = sandbox();
  s.env.NIHONGO_RENSHUU_SONNET_REVIEW_ROUTINE_ID = "trig_sonnetreview";
  s.env.NIHONGO_RENSHUU_SONNET_REVIEW_ROUTINE_TOKEN = "private-sonnet";
  selectModels(s, { standard: "sonnet" });
  await s.start();
  expect(s.calls[0].mode).toBe("sonnet-review");
  s.answer("ok");
  s.submit("COMMENTED", code);
  await s.poll();
  expect(s.calls[1].mode).toBe("opus-validation");
  expect(s.calls[1].codex_comments).toHaveLength(1);
  expect(s.posts).toHaveLength(0);
});

test("a changes request during the Astra call prevents integration", async () => {
  const s = sandbox();
  s.env.NIHONGO_RENSHUU_ASTRA_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  const request = s.worker.request;
  s.worker.request = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const response = await request(...args);
      if (String(args[0]).includes("api.openai.com")) s.submit("CHANGES_REQUESTED");
      return response;
    },
    { preconnect: fetch.preconnect },
  );
  await s.start();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.calls).toHaveLength(0);
  expect(s.current().state).toBe("hold");
});

test("a Codex review starting during a fresh Astra call waits instead of holding the batch", async () => {
  const s = sandbox();
  s.env.NIHONGO_RENSHUU_ASTRA_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  const request = s.worker.request;
  s.worker.request = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const response = await request(...args);
      if (String(args[0]).includes("api.openai.com")) {
        s.issues.push(summary(code, { status: "running" }));
      }
      return response;
    },
    { preconnect: fetch.preconnect },
  );
  await s.start();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.current().state).toBe("awaiting");
  expect(s.current().cloud?.jobs[0].primary?.verdict).toBe("ok");
  expect(s.current().primaryReviews).toHaveLength(0);
  expect(s.calls).toHaveLength(0);

  await s.poll();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.current().state).toBe("awaiting");
  expect(s.current().primaryReviews).toHaveLength(0);
  expect(s.calls).toHaveLength(0);

  s.issues[0] = summary(code);
  await s.poll();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.current().state).toBe("awaiting");
  expect(s.calls.map((call) => call.mode)).toEqual(["batch"]);
});

test("a Codex finding posted during a fresh Astra call requests Opus validation instead of holding the batch", async () => {
  const s = sandbox();
  s.env.NIHONGO_RENSHUU_ASTRA_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  const request = s.worker.request;
  s.worker.request = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const response = await request(...args);
      if (String(args[0]).includes("api.openai.com")) {
        s.submit("COMMENTED", code);
      }
      return response;
    },
    { preconnect: fetch.preconnect },
  );
  await s.start();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.current().state).toBe("awaiting");
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].mode).toBe("opus-validation");
  expect(s.calls[0].codex_comments).toHaveLength(1);

  s.answer("dismiss");
  await s.poll();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.current().state).toBe("awaiting");
  expect(s.calls.map((call) => call.mode)).toEqual(["opus-validation", "batch"]);
});

test("a clean Astra response enters ordinary integration without a second review", async () => {
  const s = sandbox();
  s.env.NIHONGO_RENSHUU_ASTRA_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  await s.start();
  expect(s.astra.requests).toHaveLength(1);
  expect(s.posts).toHaveLength(0);
  expect(s.calls.map((call) => call.mode)).toEqual(["batch"]);
  expect(s.calls[0].primary_review[0]).toMatchObject({
    reviewer: "astra",
    verdict: "ok",
    validated_by_opus: false,
  });
  expect(await s.worker.fresh(s.current(), s.api)).toBeTrue();
  s.submit("COMMENTED");
  expect(await s.worker.fresh(s.current(), s.api)).toBeFalse();
});

test("multi-PR cloud-review launch scales linearly O(N) and reduces sequential network waves", async () => {
  const N = 15;
  const items = Array.from({ length: N }, (_, idx) => {
    const pr = idx + 1;
    const hex = pr.toString(16).padStart(2, "0");
    return {
      pr,
      paths: [`src/mod${pr}.ts`],
      head_sha: hex.repeat(20),
      lines: 2,
    };
  });
  const env: Record<string, string> = { NIHONGO_RENSHUU_REVIEW_MODE: "github" };
  for (const role of ["", "HAIKU_REVIEW_", "OPUS_VALIDATION_", "OPUS_"]) {
    const prefix = "NIHONGO_RENSHUU_" + role + "ROUTINE_";
    env[prefix + "ID"] = "trig_" + role + "test";
    env[prefix + "TOKEN"] = "private";
  }
  let stage: "launch" | "poll" | "complete" = "launch";
  let calls = 0;
  let inputsReads = 0;
  let inFlight = 0;
  let maxPostInFlight = 0;
  let postInFlight = 0;
  let waves = 0;
  let activeWave = false;
  const posts: string[] = [];
  const routineCalls: any[] = [];
  const reset = () => {
    calls = 0;
    inputsReads = 0;
    inFlight = 0;
    maxPostInFlight = 0;
    postInFlight = 0;
    waves = 0;
    activeWave = false;
  };
  const api: API = async (p, m = "GET", body) => {
    calls++;
    if (p === "branches/develop") inputsReads++;
    inFlight++;
    if (m !== "GET") {
      postInFlight++;
      if (postInFlight > maxPostInFlight) maxPostInFlight = postInFlight;
    }
    if (!activeWave) {
      activeWave = true;
      waves++;
    }
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    if (m !== "GET") postInFlight--;
    if (inFlight === 0) activeWave = false;

    if (m !== "GET") {
      posts.push(p);
      return { id: 100 + posts.length, ...body };
    }
    if (p === "branches/develop") return { commit: { sha: base_sha } };
    if (p.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (p.startsWith("pulls?state=all")) return [];
    if (p.startsWith("pulls?state=open")) return [];
    if (p.startsWith("contents/.github/workflows/"))
      return { encoding: "base64", content: btoa("on: pull_request") };
    const issueMatch = /^issues\/(\d+)\/comments\?per_page=100$/.exec(p);
    if (issueMatch) {
      const item = items.find((i) => i.pr === Number(issueMatch[1]))!;
      if (stage === "launch") return [];
      if (stage === "poll")
        return [
          summary(item, {
            status: "running",
            has_any_findings: null,
            has_unresolved_findings: null,
          }),
        ];
      return [summary(item)];
    }
    const prMatch = /^pulls\/(\d+)(?:\/|$)/.exec(p);
    const item = prMatch
      ? items.find((i) => i.pr === Number(prMatch[1]))!
      : items.find((i) => p.includes(i.head_sha))!;
    const files = [
      {
        filename: item.paths[0],
        patch: "@@ -1 +1 @@\n-x\n+y",
        status: "modified",
        additions: 1,
        deletions: 1,
      },
    ];
    if (p.startsWith("compare/"))
      return { base_commit: { sha: base_sha }, merge_base_commit: { sha: base_sha }, files };
    if (p.includes("/reviews?")) return [];
    if (p.includes("/comments?")) return [];
    if (p === "pulls/" + item.pr)
      return {
        number: item.pr,
        title: "Test PR #" + item.pr,
        draft: false,
        created_at: "2026-01-01T00:00:00Z",
        state: "open",
        head: {
          sha: item.head_sha,
          ref: "stitch/test-" + item.pr,
          repo: { full_name: fullName(repo) },
        },
        base: { ref: "develop" },
        additions: 1,
        deletions: 1,
        changed_files: 1,
      };
    throw Error("Unexpected read " + p);
  };
  const request = (async (_url: string, args: RequestInit) => {
    const text = JSON.parse(JSON.parse(String(args.body)).text);
    const session = "session_r" + routineCalls.length;
    routineCalls.push({ ...text, session });
    return Response.json({ claude_code_session_id: session });
  }) as unknown as typeof fetch;

  const worker = new ApprovedWorker(
    new Queue(),
    () => api,
    request,
    env,
    async () => {
      throw Error("CLI must never run");
    },
  );

  // Launch tick: revalidate each target before concurrent dispatch without chunk barriers.
  stage = "launch";
  reset();
  await worker.launch({ repo, base_sha, items });
  expect(inputsReads).toBe(N + 1);
  expect(calls).toBe(11 * N + 1);
  expect(posts).toHaveLength(N);
  expect(maxPostInFlight).toBeGreaterThan(1);
  expect(maxPostInFlight).toBeLessThanOrEqual(5);
  expect(waves).toBeLessThanOrEqual(35);
  expect(worker.all()[0].state).toBe("awaiting");

  // Poll tick: 61 calls in bounded parallel waves (>= 75% wave reduction vs 61).
  stage = "poll";
  reset();
  await worker.step(worker.all()[0]);
  expect(inputsReads).toBe(1);
  expect(calls).toBe(4 * N + 1);
  expect(waves).toBeLessThanOrEqual(22);
  expect(worker.all()[0].state).toBe("awaiting");

  // Completion must validate the full batch again after collecting remote results.
  stage = "complete";
  reset();
  await worker.step(worker.all()[0]);
  expect(inputsReads).toBe(2);
  expect(calls).toBe(8 * N + 2);
  expect(waves).toBeLessThanOrEqual(45);
  expect(worker.all()[0].primaryReviews).toHaveLength(N);
  expect(routineCalls.map((c) => c.mode)).toEqual(["batch"]);
});

test("beforeSend aborts remaining outbound sends immediately on mid-tick pause, mode, base or head change", async () => {
  const batchItems = Array.from({ length: 7 }, (_, idx) => {
    const pr = 11 + idx;
    return {
      pr,
      paths: [`src/f${pr}.ts`],
      head_sha: (idx + 1).toString(16).padStart(2, "0").repeat(20),
      lines: 2,
    };
  });
  for (const trigger of ["pause", "mode", "stale", "head"] as const) {
    const s = sandbox(batchItems);
    let inputsReads = 0;
    let headChanged = false;
    let interrupted = false;
    const startedBefore: string[] = [];
    const startedAfter: string[] = [];
    let onSecondPostStarted!: () => void;
    const secondPostStarted = new Promise<void>((resolve) => {
      onSecondPostStarted = resolve;
    });
    let onInterrupted!: () => void;
    const interruptionApplied = new Promise<void>((resolve) => {
      onInterrupted = resolve;
    });
    const baseApi = s.api;
    s.worker.client =
      () =>
      async (p, m = "GET", body) => {
        if (p === "branches/develop") {
          inputsReads++;
          // Call 1 is batch-level beforeSend; calls 2-3 are PRs 11-12; hold PRs 13+ before their per-PR beforeSend.
          if (inputsReads >= 4) await interruptionApplied;
        }
        if (m === "POST") {
          if (interrupted) startedAfter.push(p);
          else startedBefore.push(p);
          if (p === "issues/12/comments") {
            // Keep PR #12's already-started send in-flight across the interruption so it can finish.
            onSecondPostStarted();
            await interruptionApplied;
          } else if (p === "issues/11/comments") {
            await secondPostStarted;
            interrupted = true;
            if (trigger === "pause") {
              s.worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
            } else if (trigger === "stale") {
              s.signals.stale = true;
            } else if (trigger === "head") {
              headChanged = true;
            } else {
              s.env.NIHONGO_RENSHUU_REVIEW_MODE = "cli";
            }
            onInterrupted();
          }
        }
        const res = await baseApi(p, m, body);
        if (trigger === "head" && headChanged && m === "GET" && /^pulls\/\d+$/.test(p)) {
          return { ...res, head: { ...res.head, sha: "f".repeat(40) } };
        }
        return res;
      };
    await s.start();
    expect(inputsReads).toBeGreaterThan(1);
    expect([...startedBefore].sort()).toEqual(["issues/11/comments", "issues/12/comments"]);
    expect(startedAfter).toEqual([]);
    expect(s.posts.map((p) => p.p).sort()).toEqual([...startedBefore].sort());
    expect(s.current().state).toBe("hold");
    if (trigger === "pause") {
      expect(s.current().message).toBe("Revisión interrumpida por una pausa.");
    }
  }
});

test("in-flight concurrent send finishing after queuing a CI fix does not overwrite retryQueued with awaiting", async () => {
  const item1 = {
    pr: 11,
    paths: ["src/f11.ts"],
    head_sha: "11".repeat(20),
    lines: 2,
  };
  const item2 = {
    pr: 12,
    paths: ["src/f12.ts"],
    head_sha: "12".repeat(20),
    lines: 2,
  };
  const s = sandbox([item1, item2]);
  const baseApi = s.api;
  let firstSendStarted = false;
  let onFirstSendStarted!: () => void;
  const firstSendStartedGate = new Promise<void>((resolve) => {
    onFirstSendStarted = resolve;
  });
  let releaseFirstSend!: () => void;
  const firstSendGate = new Promise<void>((resolve) => {
    releaseFirstSend = resolve;
  });
  let item2ActionsCalls = 0;
  let secondBeforeSendQueuedFix = false;

  const origSave = s.worker.save.bind(s.worker);
  s.worker.save = ((...args: Parameters<typeof origSave>) => {
    origSave(...args);
    if (args[1] === "retryQueued") releaseFirstSend();
  }) as typeof s.worker.save;

  s.worker.client =
    () =>
    async (p, m = "GET", body) => {
      if (m === "POST" && p === "issues/11/comments") {
        firstSendStarted = true;
        onFirstSendStarted();
        // Hold PR #11's outbound send open until PR #12's concurrent beforeSend queues the CI fix.
        await firstSendGate;
        return baseApi(p, m, body);
      }
      if (p.startsWith("actions/runs?") && p.includes(item2.head_sha)) {
        item2ActionsCalls++;
        // Call 1 is the batch-level beforeSend(); call 2 is item2's concurrent per-PR beforeSend().
        if (item2ActionsCalls === 2) {
          await firstSendStartedGate;
          secondBeforeSendQueuedFix = true;
          return {
            workflow_runs: [
              {
                id: 4321,
                head_sha: item2.head_sha,
                head_branch: "stitch/test",
                path: ".github/workflows/ci.yml",
                event: "pull_request",
                status: "completed",
                conclusion: "failure",
              },
            ],
          };
        }
      }
      return baseApi(p, m, body);
    };

  await s.start();
  expect(firstSendStarted).toBeTrue();
  expect(secondBeforeSendQueuedFix).toBeTrue();
  expect(s.posts.map((p) => p.p)).toEqual(["issues/11/comments"]);
  const reloaded = s.boot();
  const persisted = reloaded.all()[0];
  expect(persisted.state).toBe("retryQueued");
  expect(persisted.message).toBe("Falló el CI de origen. Corrección con Opus en cola.");
  expect(persisted.cloud?.phase).toBe("review");
  expect(persisted.cloud?.jobs.find((j) => j.pr === 11)?.commentId).toBe(123);
  expect(persisted.cloud?.jobs.find((j) => j.pr === 12)?.commentId).toBeUndefined();

  // Resuming from the reloaded batch must keep PR #11's receipt and avoid repeating its mention.
  reloaded.save(persisted, "awaiting");
  await reloaded.step(reloaded.all()[0]);
  expect(s.posts.map((p) => p.p)).toEqual(["issues/11/comments", "issues/12/comments"]);
  expect(reloaded.all()[0].state).toBe("awaiting");
  expect(reloaded.all()[0].cloud?.phase).toBe("review");
  expect(reloaded.all()[0].cloud?.jobs.find((j) => j.pr === 11)?.commentId).toBe(123);
  expect(reloaded.all()[0].cloud?.jobs.find((j) => j.pr === 12)?.commentId).toBe(123);
});

test("ambiguous outbound send failure aborts sibling job waiting in beforeSend revalidation", async () => {
  const item1 = {
    pr: 11,
    paths: ["src/f11.ts"],
    head_sha: "11".repeat(20),
    lines: 2,
  };
  const item2 = {
    pr: 12,
    paths: ["src/f12.ts"],
    head_sha: "12".repeat(20),
    lines: 2,
  };
  const s = sandbox([item1, item2]);
  const baseApi = s.api;
  let onFirstSendFailed!: () => void;
  const firstSendFailed = new Promise<void>((resolve) => {
    onFirstSendFailed = resolve;
  });
  let item2ActionsCalls = 0;
  let item2BeforeSendResumedAfterFailure = false;

  s.worker.client =
    () =>
    async (p, m = "GET", body) => {
      if (m === "POST" && p === "issues/11/comments") {
        // Trigger an ambiguous failure (not a documented rejection) on item1's outbound send.
        queueMicrotask(() => onFirstSendFailed());
        throw Error("GitHub 500: ambiguous upstream failure");
      }
      if (p.startsWith("actions/runs?") && p.includes(item2.head_sha)) {
        item2ActionsCalls++;
        // Call 1 is batch-level beforeSend(); call 2 is item2's per-PR beforeSend().
        if (item2ActionsCalls === 2) {
          await firstSendFailed;
          // Yield a turn so item1's catch block has run before item2 finishes beforeSend().
          await new Promise((r) => setTimeout(r, 10));
          item2BeforeSendResumedAfterFailure = true;
        }
      }
      return baseApi(p, m, body);
    };

  await s.start();
  expect(item2BeforeSendResumedAfterFailure).toBeTrue();
  // item2 was waiting in beforeSend when item1 failed ambiguously, so item2 must never send.
  expect(s.posts).toHaveLength(0);
  expect(s.current().state).toBe("hold");
  expect(s.current().cloud?.phase).toBe("sending");
});

test("polling review read failure aborts sibling job waiting in beforeSend revalidation", async () => {
  const item1 = {
    pr: 11,
    paths: ["src/f11.ts"],
    head_sha: "11".repeat(20),
    lines: 2,
  };
  const item2 = {
    pr: 12,
    paths: ["src/f12.ts"],
    head_sha: "12".repeat(20),
    lines: 2,
  };
  const s = sandbox([item1, item2]);
  await s.start();
  expect(s.posts.map((p) => p.p).sort()).toEqual(["issues/11/comments", "issues/12/comments"]);
  expect(s.calls).toHaveLength(0);

  // item2 now has a Codex finding that requires Opus validation during the poll tick.
  s.submit("COMMENTED", item2);

  const baseApi = s.api;
  let onItem2Revalidating!: () => void;
  const item2Revalidating = new Promise<void>((resolve) => {
    onItem2Revalidating = resolve;
  });
  let onItem1ReadFailed!: () => void;
  const item1ReadFailed = new Promise<void>((resolve) => {
    onItem1ReadFailed = resolve;
  });
  let item2PollActionsCalls = 0;
  let item2ResumedAfterReadFailure = false;

  s.worker.client =
    () =>
    async (p, m = "GET", body) => {
      if (m === "GET" && p === "pulls/11/reviews?per_page=100") {
        // Wait until item2 is actively revalidating in beforeSend(), then fail item1's poll read.
        await item2Revalidating;
        queueMicrotask(() => onItem1ReadFailed());
        throw new GitHubError(500, "GET", p);
      }
      if (m === "GET" && p.startsWith("actions/runs?") && p.includes(item2.head_sha)) {
        item2PollActionsCalls++;
        // Call 1 is the batch-level beforeSend(); call 2 is item2's per-PR beforeSend().
        if (item2PollActionsCalls === 2) {
          onItem2Revalidating();
          await item1ReadFailed;
          // Yield a turn so item1's read error propagates before item2 finishes beforeSend().
          await new Promise((r) => setTimeout(r, 10));
          item2ResumedAfterReadFailure = true;
        }
      }
      return baseApi(p, m, body);
    };

  await s.worker.step(s.current());
  expect(item2ResumedAfterReadFailure).toBeTrue();
  // item2 was waiting in beforeSend when item1's review read failed, so Opus validation must not fire.
  expect(s.calls).toHaveLength(0);
  expect(s.current().cloud?.jobs.find((j) => j.pr === item2.pr)?.validating).toBeUndefined();
  expect(s.current().cloud?.phase).toBe("review");
  expect(s.current().state).toBe("hold");
});

test("queued publish waiting in a saturated limiter does not start after pause, sibling failure, base or head change", async () => {
  const batchItems = Array.from({ length: 5 }, (_, idx) => {
    const pr = 11 + idx;
    return {
      pr,
      paths: [`src/f${pr}.ts`],
      head_sha: (idx + 1).toString(16).padStart(2, "0").repeat(20),
      lines: 2,
    };
  });
  for (const trigger of ["pause", "failure", "base", "head"] as const) {
    const s = sandbox(batchItems);
    const initialJobs = await Promise.all(
      batchItems.map(async (item) => ({
        pr: item.pr,
        head_sha: item.head_sha,
        reviewer: "codex" as const,
        reasons: [],
        sha256: "a".repeat(64),
        feedback: await githubFeedback(s.api, item),
        requestCodex: true,
      })),
    );
    s.worker.save(
      {
        id: `lim-${trigger}`.padEnd(32, "0"),
        repo,
        base_sha,
        items: batchItems,
        attempt: 1,
        started: Date.now(),
        state: "awaiting" as const,
        cloud: { phase: "review" as const, jobs: initialJobs },
        primaryReviews: [],
        selector: s.worker.selectors.read(repo).settings,
      },
      "awaiting",
    );
    const baseApi = s.api;
    const heldPaths = new Set([
      "issues/12/comments?per_page=100",
      "pulls/12/reviews?per_page=100",
      "issues/13/comments?per_page=100",
      "pulls/13/reviews?per_page=100",
      "issues/14/comments?per_page=100",
    ]);
    let heldCount = 0;
    let onSaturated!: () => void;
    const saturated = new Promise<void>((resolve) => {
      onSaturated = resolve;
    });
    let releaseHeld!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let pr11FeedbackReads = 0;
    let onPr11Ready!: () => void;
    const pr11Ready = new Promise<void>((resolve) => {
      onPr11Ready = resolve;
    });
    let mutated = false;
    const postsAfterMutation: string[] = [];

    const mutationPromise = Promise.all([saturated, pr11Ready]).then(async () => {
      // Flush microtasks so PR #11's publish is enqueued in the saturated limiter.
      await new Promise((resolve) => setTimeout(resolve, 0));
      mutated = true;
      if (trigger === "pause") {
        s.worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
      } else if (trigger === "base") {
        s.signals.stale = true;
      }
      releaseHeld();
    });

    s.worker.client =
      () =>
      async (p, m = "GET", body) => {
        if (m === "POST") {
          if (mutated) postsAfterMutation.push(p);
          return baseApi(p, m, body);
        }
        if (m === "GET" && heldPaths.has(p)) {
          heldPaths.delete(p);
          heldCount++;
          if (heldCount === 5) onSaturated();
          await holdGate;
          if (trigger === "failure" && p === "issues/12/comments?per_page=100") {
            throw new GitHubError(500, "GET", p);
          }
        }
        const res = await baseApi(p, m, body);
        if (
          m === "GET" &&
          (p === "issues/11/comments?per_page=100" || p === "pulls/11/reviews?per_page=100")
        ) {
          pr11FeedbackReads++;
          // Both prefetchJob feedback reads completed; PR #11 now queues in sendJob's limiter.
          if (pr11FeedbackReads === 2) onPr11Ready();
        }
        if (trigger === "head" && mutated && m === "GET" && p === "pulls/11") {
          return { ...res, head: { ...res.head, sha: "f".repeat(40) } };
        }
        return res;
      };

    await s.worker.step(s.current());
    await mutationPromise;
    expect(heldCount).toBe(5);
    expect(mutated).toBeTrue();
    expect(postsAfterMutation).toEqual([]);
    expect(s.posts).toHaveLength(0);
    expect(s.current().state).toBe("hold");
    expect(s.current().cloud?.phase).toBe("review");
    if (trigger === "pause") {
      expect(s.current().message).toBe("Revisión interrumpida por una pausa.");
    }
  }
});

test("rechecks Codex feedback before posting a mention when Codex starts or completes during prefetch", async () => {
  const item1 = {
    pr: 11,
    paths: ["src/f11.ts"],
    head_sha: "11".repeat(20),
    lines: 2,
  };
  const item2 = {
    pr: 12,
    paths: ["src/f12.ts"],
    head_sha: "12".repeat(20),
    lines: 2,
  };
  for (const transition of ["started", "completed"] as const) {
    const s = sandbox([item1, item2]);
    const baseApi = s.api;
    let item1CommentReads = 0;
    s.worker.client =
      () =>
      async (p, m = "GET", body) => {
        if (m === "GET" && p === "issues/11/comments?per_page=100") {
          item1CommentReads++;
          if (item1CommentReads === 1) {
            // Simulate Codex starting or completing PR #11's review while other PRs are prefetched.
            s.issues.push(
              transition === "started"
                ? summary(item1, {
                    status: "running",
                    has_any_findings: null,
                    has_unresolved_findings: null,
                  })
                : summary(item1),
            );
            return [];
          }
        }
        return baseApi(p, m, body);
      };

    await s.start();
    expect(item1CommentReads).toBe(2);
    expect(s.posts.map((p) => p.p)).toEqual(["issues/12/comments"]);
    const batch = s.current();
    const job1 = batch.cloud?.jobs.find((j) => j.pr === item1.pr);
    const job2 = batch.cloud?.jobs.find((j) => j.pr === item2.pr);
    expect(batch.state).toBe("awaiting");
    expect(job1?.commentId).toBeUndefined();
    expect(job2?.commentId).toBeNumber();
    if (transition === "started") {
      expect(job1?.feedback.verdict).toBe("pending");
      expect(batch.primaryReviews).toHaveLength(0);
    } else {
      expect(job1?.feedback.verdict).toBe("ok");
      expect(batch.primaryReviews).toHaveLength(1);
      expect(batch.primaryReviews?.[0]).toMatchObject({
        pr: item1.pr,
        reviewer: "codex",
        verdict: "ok",
      });
    }
  }
});

test("batch initialization rechecks Codex state before posting so started, clean, and finding transitions never send duplicate mentions", async () => {
  for (const transition of ["started", "completed-clean", "completed-findings"] as const) {
    const s = sandbox([code]);
    const baseApi = s.api;
    let reviewReads = 0;
    let commentReads = 0;
    s.worker.client =
      () =>
      async (p, m = "GET", body) => {
        if (m === "GET" && p === `issues/${code.pr}/comments?per_page=100`) {
          commentReads++;
          if (commentReads === 1) return [];
        }
        if (m === "GET" && p === `pulls/${code.pr}/reviews?per_page=100`) {
          reviewReads++;
          if (reviewReads === 1) {
            if (transition === "started") {
              s.issues.push(
                summary(code, {
                  status: "running",
                  has_any_findings: null,
                  has_unresolved_findings: null,
                }),
              );
            } else if (transition === "completed-clean") {
              s.issues.push(summary(code));
            } else {
              s.submit("COMMENTED", code);
            }
            return [];
          }
        }
        return baseApi(p, m, body);
      };

    await s.start();
    expect(reviewReads).toBe(transition === "completed-clean" ? 3 : 2);
    expect(s.posts).toEqual([]);
    const launched = s.current();
    const launchedJob = launched.cloud?.jobs[0];
    expect(launchedJob?.commentId).toBeUndefined();

    if (transition === "started") {
      expect(launched.state).toBe("awaiting");
      expect(launchedJob?.feedback.verdict).toBe("pending");
      expect(launched.primaryReviews).toEqual([]);
      expect(s.calls).toEqual([]);

      // Subsequent poll while still running must not post a duplicate mention.
      await s.poll();
      expect(s.posts).toEqual([]);
      expect(s.current().cloud?.jobs[0].commentId).toBeUndefined();
      expect(s.calls).toEqual([]);

      // Completing Codex later advances straight to integration without posting any mention.
      s.issues[0] = summary(code);
      await s.poll();
      expect(s.posts).toEqual([]);
      expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
      expect(s.current().primaryReviews?.[0]).toMatchObject({
        pr: code.pr,
        reviewer: "codex",
        verdict: "ok",
      });
    } else if (transition === "completed-clean") {
      expect(launchedJob?.feedback.verdict).toBe("ok");
      expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
      expect(launched.cloud?.phase).toBe("integration");
      expect(launched.primaryReviews?.[0]).toMatchObject({
        pr: code.pr,
        reviewer: "codex",
        verdict: "ok",
      });
    } else {
      expect(launchedJob?.feedback.verdict).toBe("block");
      expect(launchedJob?.primary?.verdict).toBe("block");
      expect(s.calls.map((c) => c.mode)).toEqual(["opus-validation"]);
      expect(s.calls[0].codex_comments).toEqual([33]);
    }
  }
});

test("saturated limiter rechecks Codex state inside the send turn after PR revalidation so started and completed transitions never post mentions", async () => {
  const batchItems = Array.from({ length: 5 }, (_, idx) => {
    const pr = 11 + idx;
    return {
      pr,
      paths: [`src/f${pr}.ts`],
      head_sha: (idx + 1).toString(16).padStart(2, "0").repeat(20),
      lines: 2,
    };
  });
  const target = batchItems[0];
  for (const phase of ["limiter-wait", "before-send"] as const) {
    for (const transition of ["started", "completed-clean", "completed-findings"] as const) {
      const s = sandbox(batchItems);
      // Start from a saved post-init batch (jobs persisted before any mention) so polling
      // prefetchJob holds all 5 limiter slots across siblings while PR #11 queues for its turn.
      const initialJobs = await Promise.all(
        batchItems.map(async (item) => ({
          pr: item.pr,
          head_sha: item.head_sha,
          reviewer: "codex" as const,
          reasons: [],
          sha256: "a".repeat(64),
          feedback: await githubFeedback(s.api, item),
          requestCodex: true,
        })),
      );
      const batch = {
        id: `sat-${phase[0]}-${transition}`.padEnd(32, "0"),
        repo,
        base_sha,
        items: batchItems,
        attempt: 1,
        started: Date.now(),
        state: "awaiting" as const,
        cloud: { phase: "review" as const, jobs: initialJobs },
        primaryReviews: [],
        selector: s.worker.selectors.read(repo).settings,
      };
      s.worker.save(batch, "awaiting");

      const baseApi = s.api;
      const heldPaths = new Set([
        "issues/12/comments?per_page=100",
        "pulls/12/reviews?per_page=100",
        "issues/13/comments?per_page=100",
        "pulls/13/reviews?per_page=100",
        "issues/14/comments?per_page=100",
      ]);
      let heldCount = 0;
      let onSaturated!: () => void;
      const saturated = new Promise<void>((resolve) => {
        onSaturated = resolve;
      });
      let releaseHeld!: () => void;
      const holdGate = new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
      let targetPrefetchReads = 0;
      let onTargetQueued!: () => void;
      const targetQueued = new Promise<void>((resolve) => {
        onTargetQueued = resolve;
      });
      let targetPullReads = 0;
      let transitioned = false;

      const applyTransition = () => {
        if (transitioned) return;
        transitioned = true;
        if (transition === "started") {
          s.issues.push(
            summary(target, {
              status: "running",
              has_any_findings: null,
              has_unresolved_findings: null,
            }),
          );
        } else if (transition === "completed-clean") {
          s.issues.push(summary(target));
        } else {
          s.submit("COMMENTED", target);
        }
      };

      const releasePromise = Promise.all([saturated, targetQueued]).then(async () => {
        // Flush microtasks so PR #11 is queued in the saturated limiter waiting for its send turn.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (phase === "limiter-wait") applyTransition();
        releaseHeld();
      });

      s.worker.client =
        () =>
        async (p, m = "GET", body) => {
          if (m === "GET" && heldPaths.has(p)) {
            heldPaths.delete(p);
            heldCount++;
            if (heldCount === 5) onSaturated();
            await holdGate;
          }
          // When testing before-send timing, trigger the Codex transition during PR #11's
          // per-PR beforeSend revalidation (after acquiring the turn, right before publishing).
          if (phase === "before-send" && m === "GET" && p === `pulls/${target.pr}`) {
            targetPullReads++;
            if (targetPullReads === 2) applyTransition();
          }
          const res = await baseApi(p, m, body);
          if (
            m === "GET" &&
            (p === `issues/${target.pr}/comments?per_page=100` ||
              p === `pulls/${target.pr}/reviews?per_page=100`)
          ) {
            targetPrefetchReads++;
            if (targetPrefetchReads === 2) onTargetQueued();
          }
          return res;
        };

      await s.worker.step(s.current());
      await releasePromise;

      expect(heldCount).toBe(5);
      expect(transitioned).toBeTrue();
      expect(s.posts.filter((p) => p.p === `issues/${target.pr}/comments`)).toEqual([]);
      expect(s.posts.map((p) => p.p).sort()).toEqual([
        "issues/12/comments",
        "issues/13/comments",
        "issues/14/comments",
        "issues/15/comments",
      ]);

      const after = s.current();
      const targetJob = after.cloud?.jobs.find((j) => j.pr === target.pr);
      expect(after.state).toBe("awaiting");
      expect(after.cloud?.phase).toBe("review");
      expect(targetJob?.commentId).toBeUndefined();
      if (transition === "started") {
        expect(targetJob?.feedback.verdict).toBe("pending");
        expect(after.primaryReviews).toEqual([]);
        expect(s.calls).toEqual([]);
      } else if (transition === "completed-clean") {
        expect(targetJob?.feedback.verdict).toBe("ok");
        expect(after.primaryReviews).toHaveLength(1);
        expect(after.primaryReviews?.[0]).toMatchObject({
          pr: target.pr,
          reviewer: "codex",
          verdict: "ok",
        });
        expect(s.calls).toEqual([]);
      } else {
        expect(targetJob?.feedback.verdict).toBe("block");
        expect(targetJob?.primary?.verdict).toBe("block");
        expect(s.calls.map((c) => ({ mode: c.mode, pr: c.pr }))).toEqual([
          { mode: "opus-validation", pr: target.pr },
        ]);
      }
    }
  }
});

test("in-turn Codex revalidation serializes reads per turn so concurrent requests never exceed inspectConcurrency", async () => {
  const batchItems = Array.from({ length: inspectConcurrency + 2 }, (_, idx) => {
    const pr = 11 + idx;
    return {
      pr,
      paths: [`src/f${pr}.ts`],
      head_sha: (idx + 1).toString(16).padStart(2, "0").repeat(20),
      lines: 2,
    };
  });
  const s = sandbox(batchItems);
  const baseApi = s.api;
  const commentReads = new Map<number, number>();
  const reviewReads = new Map<number, number>();
  const revalidatingPrs = new Set<number>();
  let inFlight = 0;
  let maxInFlight = 0;
  let revalidationInFlight = 0;
  let maxRevalidationInFlight = 0;
  let releaseRevalidation!: () => void;
  const revalidationGate = new Promise<void>((resolve) => {
    releaseRevalidation = resolve;
  });
  let gateReleased = false;

  s.worker.client =
    () =>
    async (p, m = "GET", body) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      let isRevalidationRead = false;
      try {
        if (m === "GET") {
          const commentMatch = /^issues\/(\d+)\/comments\?per_page=100$/.exec(p);
          const reviewMatch = /^pulls\/(\d+)\/reviews\?per_page=100$/.exec(p);
          if (commentMatch) {
            const pr = Number(commentMatch[1]);
            const count = (commentReads.get(pr) ?? 0) + 1;
            commentReads.set(pr, count);
            if (count === 2) {
              isRevalidationRead = true;
              revalidatingPrs.add(pr);
            }
          } else if (reviewMatch) {
            const pr = Number(reviewMatch[1]);
            const count = (reviewReads.get(pr) ?? 0) + 1;
            reviewReads.set(pr, count);
            if (count === 2) {
              isRevalidationRead = true;
              revalidatingPrs.add(pr);
            }
          }
        }
        if (isRevalidationRead) {
          revalidationInFlight++;
          if (revalidationInFlight > maxRevalidationInFlight) {
            maxRevalidationInFlight = revalidationInFlight;
          }
          if (!gateReleased && revalidatingPrs.size === inspectConcurrency) {
            gateReleased = true;
            setTimeout(releaseRevalidation, 0);
          }
          await revalidationGate;
        }
        return await baseApi(p, m, body);
      } finally {
        if (isRevalidationRead) revalidationInFlight--;
        inFlight--;
      }
    };

  await s.start();
  expect(revalidatingPrs.size).toBe(batchItems.length);
  expect(maxRevalidationInFlight).toBe(inspectConcurrency);
  expect(maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
  expect(s.posts).toHaveLength(batchItems.length);
  expect(s.current().state).toBe("awaiting");
  expect(s.current().cloud?.phase).toBe("review");
});

test("chunked cloud reads halt remaining chunks on pause and propagate first error in batch order", async () => {
  const batchItems = Array.from({ length: 7 }, (_, idx) => {
    const pr = idx + 1;
    return {
      pr,
      paths: [`src/f${pr}.ts`],
      head_sha: pr.toString(16).padStart(2, "0").repeat(20),
      lines: 2,
    };
  });
  const s = sandbox(batchItems);
  const seenPrs = new Set<number>();
  const baseApi = s.api;
  s.worker.client =
    () =>
    async (p, m = "GET", body) => {
      const match = /^(?:pulls|issues)\/(\d+)(?:\/|$)/.exec(p);
      if (match) {
        const pr = Number(match[1]);
        seenPrs.add(pr);
        if (pr === 2 && p === "pulls/2") {
          s.worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
        }
      }
      return baseApi(p, m, body);
    };
  await s.start();
  expect(s.current().state).toBe("hold");
  // Chunk 2 (PRs 6 and 7) must never be read after pause triggers during chunk 1.
  expect(seenPrs.has(6)).toBeFalse();
  expect(seenPrs.has(7)).toBeFalse();
  expect(s.posts).toHaveLength(0);
});

test("successful Loop reassessments promote only the inconclusive tier of future linked reviews", async () => {
  for (const variant of [
    "learned",
    "not linked",
    "unresolved",
    "different tier",
    "expired",
    "manual",
  ]) {
    const s = sandbox();
    s.env.OPENAI_API_KEY = "private-astra";
    const original = { ...code, pr: 20, head_sha: "e".repeat(40) };
    const started = Date.now() - (variant === "expired" ? 31 * 86400000 : 10000);
    const batch = { repo, base_sha, items: [original], started, attempt: 1, state: "superseded" };
    s.worker.save(
      {
        ...batch,
        id: "prior",
        primaryReviews: [
          {
            pr: original.pr,
            head_sha: original.head_sha,
            sha256: "digest",
            reviewer: "codex",
            reasons: variant === "different tier" ? ["large-diff"] : ["code"],
            primary: {
              model: "codex",
              durationMs: 10,
              verdict: "uncertain",
              path: "",
              reason: "unclear",
            },
            validation: undefined,
            verdict: "manual",
          },
        ],
      },
      "superseded",
    );
    s.worker.save(
      {
        ...batch,
        id: "resolved",
        isolatedFrom: "prior",
        manual: variant === "manual",
        astra: {
          reassess: "manual",
          proposal: {
            model: "gpt-6.3-astra",
            durationMs: 20,
            verdict: "ok",
            path: "",
            reason: "verified",
          },
        },
      },
      variant === "unresolved" ? "waiting" : "done",
    );
    s.worker.loopTargets = () =>
      variant === "not linked" ? [] : [{ repo, num: code.pr, sha: code.head_sha }];
    await s.start();
    expect(s.astra.requests).toHaveLength(variant === "learned" ? 1 : 0);
    expect(s.posts).toHaveLength(variant === "learned" ? 0 : 1);
    expect(s.current().selector?.simple).toBe("haiku");
    expect(s.current().selector?.complex).toBe(variant === "different tier" ? "astra" : "codex");
    expect(s.worker.selectors.read(repo).settings).toEqual(defaults);
  }
});

test("rate-limited cloud reviews wait across restarts and permanent 4xx holds immediately", async () => {
  const s = sandbox([css]);
  s.signals.rejected = 429;
  await s.start();
  expect(s.current()).toMatchObject({ state: "awaiting", cloud: { phase: "review" } });
  expect(s.current().cloud?.jobs[0].failures).toBe(1);
  expect(s.current().cloud?.jobs[0].retryAt).toBeGreaterThan(Date.now());
  expect(s.worker.delayMs([repo])).toBe(120000);
  expect(s.calls).toHaveLength(0);
  s.signals.rejected = 0;
  await s.poll();
  expect(s.calls).toHaveLength(0);
  const clock = spyOn(Date, "now").mockReturnValue(s.current().routineWait!.until);
  try {
    await s.poll();
    expect(s.calls).toHaveLength(1);
    expect(s.current().cloud?.jobs[0].retryAt).toBeUndefined();
    expect(s.current().cloud?.jobs[0].failures).toBeUndefined();
    s.answer("ok");
    s.signals.rejected = 401;
    await s.worker.step(s.current());
    expect(s.current()).toMatchObject({
      state: "hold",
      cloud: { phase: "review" },
      reason: { code: "routine_dispatch_rejected", params: { detail: "Routine HTTP 401" } },
    });
    expect(s.current().session).toBeUndefined();
    expect(s.worker.findActive()).toHaveLength(0);
    s.signals.rejected = 0;
    await s.poll();
    expect(s.calls.map((c) => c.mode)).toEqual(["haiku-review"]);
  } finally {
    clock.mockRestore();
  }
});

test("permanent HTTP 400, 401, 403, and 404 rejections in cloud-review send() hold immediately", async () => {
  for (const status of [400, 401, 403, 404]) {
    const s = sandbox([css]);
    s.signals.rejected = status;
    await s.start();
    expect(s.current()).toMatchObject({
      state: "hold",
      cloud: { phase: "review" },
      reason: { code: "routine_dispatch_rejected", params: { detail: `Routine HTTP ${status}` } },
    });
    expect(s.current().message).toContain(`Routine HTTP ${status}`);
    expect(s.worker.findActive()).toHaveLength(0);
    expect(s.worker.budget([repo]).activeRepos).toEqual([]);
    expect(s.calls).toHaveLength(0);
    s.signals.rejected = 0;
    await s.poll();
    expect(s.calls).toHaveLength(0);
  }
});

test("cloud-review HTTP 429 backs off and holds once the 5-retry cap is exceeded", async () => {
  const s = sandbox([css]);
  let now = Date.parse("2026-12-25T12:00:00Z");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  s.signals.rejected = 429;
  try {
    await s.start();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const job = s.current().cloud!.jobs[0];
      expect(s.current().state).toBe("awaiting");
      expect(job.failures).toBe(attempt);
      expect(job.retryAt).toBeGreaterThan(now);
      expect(s.worker.delayMs([repo])).toBe(120000);
      now = job.retryAt! - 1;
      await s.poll();
      expect(s.current().cloud!.jobs[0].failures).toBe(attempt);
      now = job.retryAt!;
      await s.worker.step(s.current());
    }
    expect(s.current()).toMatchObject({
      state: "hold",
      cloud: { phase: "review" },
      reason: { code: "routine_retry_exhausted", params: { detail: "Routine HTTP 429" } },
    });
    expect(s.current().cloud!.jobs[0].failures).toBe(6);
    expect(s.current().cloud!.jobs[0].retryAt).toBeUndefined();
    expect(s.worker.findActive()).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

test("a two-review cloud batch processes an available sibling without resending a 429-deferred review early", async () => {
  const s = sandbox([css, code]);
  let now = Date.parse("2026-12-25T12:00:00Z");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  s.signals.rejected = 429;
  try {
    await s.start();
    const initial = s.current();
    const deferred = initial.cloud!.jobs.find((j) => j.pr === css.pr)!;
    const sibling = initial.cloud!.jobs.find((j) => j.pr === code.pr)!;
    expect(initial.state).toBe("awaiting");
    expect(initial.cloud?.phase).toBe("review");
    expect(deferred.failures).toBe(1);
    expect(deferred.retryAt).toBeGreaterThan(now);
    expect(deferred.task).toBeUndefined();
    expect(sibling.commentId).toBeDefined();
    expect(sibling.retryAt).toBeUndefined();
    expect(initial.primaryReviews).toEqual([]);
    expect(s.calls).toHaveLength(0);
    expect(s.worker.delayMs([repo])).toBe(30000);

    // The sibling receives its review result while the 429-deferred job is still waiting.
    s.signals.rejected = 0;
    s.submit("APPROVED", code);
    await s.poll();
    const afterSibling = s.current();
    const deferredAfterSibling = afterSibling.cloud!.jobs.find((j) => j.pr === css.pr)!;
    expect(afterSibling.state).toBe("awaiting");
    expect(afterSibling.primaryReviews?.map((r) => ({ pr: r.pr, verdict: r.verdict }))).toEqual([
      { pr: code.pr, verdict: "ok" },
    ]);
    expect(s.calls).toHaveLength(0);
    expect(deferredAfterSibling.failures).toBe(1);
    expect(deferredAfterSibling.retryAt).toBe(deferred.retryAt);
    expect(deferredAfterSibling.task).toBeUndefined();
    expect(s.worker.delayMs([repo])).toBe(120000);

    // Still before retryAt expires: neither job should trigger a routine dispatch.
    now = deferred.retryAt! - 1;
    await s.poll();
    expect(s.calls).toHaveLength(0);
    expect(s.current().cloud!.jobs.find((j) => j.pr === css.pr)?.failures).toBe(1);

    // Once retryAt expires, the deferred review dispatches and the batch completes.
    now = deferred.retryAt!;
    await s.poll();
    expect(s.calls.map((c) => ({ mode: c.mode, pr: c.pr }))).toEqual([
      { mode: "haiku-review", pr: css.pr },
    ]);
    expect(s.current().cloud!.jobs.find((j) => j.pr === css.pr)?.retryAt).toBeUndefined();
    expect(s.current().cloud!.jobs.find((j) => j.pr === css.pr)?.failures).toBeUndefined();

    s.answer("ok");
    await s.poll();
    const integration = s.current();
    expect(integration.primaryReviews?.map((r) => r.pr)).toEqual([css.pr, code.pr]);
    expect(s.calls.map((c) => c.mode)).toEqual(["haiku-review", "batch"]);
    expect(integration).toMatchObject({ state: "awaiting", cloud: { phase: "integration" } });
    expect(integration.session).toBe("session_r1");
    expect(integration.dispatchRejected).toBeUndefined();
    expect(integration.dispatchRetryAt).toBeUndefined();
    expect(integration.dispatchFailures).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

test("a rejected cloud repair stops when the original CI failure clears", async () => {
  const s = sandbox();
  await s.start();
  s.signals.red = true;
  await s.poll();
  s.signals.rejected = 429;
  await s.poll();
  const repair = s.worker.all().find((b) => b.reviewFix)!;
  expect(repair.dispatchRejected).toBe(true);
  s.signals.red = false;
  s.signals.rejected = 0;
  const clock = spyOn(Date, "now").mockReturnValue(repair.dispatchRetryAt!);
  try {
    await s.poll();
  } finally {
    clock.mockRestore();
  }
  expect(s.calls).toHaveLength(0);
  expect(s.worker.all().find((b) => b.reviewFix)).toMatchObject({
    state: "waiting",
    message: "Cambió el CI de origen. Revisar antes de repetir la corrección.",
  });
});

test("a rejected cloud repair is sent again after backoff expires", async () => {
  const s = sandbox();
  await s.start();
  s.signals.red = true;
  await s.poll();
  expect(s.current().state).toBe("retryQueued");
  s.signals.rejected = 429;
  await s.poll();
  expect(s.calls).toHaveLength(0);
  const repair = () => s.worker.all().find((b) => b.reviewFix)!;
  expect(repair()).toMatchObject({
    state: "awaiting",
    dispatchRejected: true,
    dispatchFailures: 1,
  });
  s.signals.rejected = 0;
  const clock = spyOn(Date, "now").mockReturnValue(repair().dispatchRetryAt!);
  try {
    await s.poll();
  } finally {
    clock.mockRestore();
  }
  expect(s.calls).toHaveLength(1);
  expect(repair()).toMatchObject({ state: "awaiting", session: "session_r0" });
  expect(repair().dispatchRejected).toBeUndefined();
  expect(repair().dispatchRetryAt).toBeUndefined();
  expect(repair().dispatchFailures).toBeUndefined();
});

test("confirmed Astra throttling frees the project and lets reviewed siblings advance", async () => {
  const s = sandbox([css, code]);
  s.env.OPENAI_API_KEY = "private-astra";
  selectModels(s, { simple: "astra", metered: "yes" });
  s.astra.verdict = "limited";
  s.submit("APPROVED", code);
  await s.start();
  const prior = s.current();
  expect(prior.primaryReviews?.map((r) => r.pr)).toEqual([code.pr]);
  expect(s.worker.findActive()).toHaveLength(0);
  await s.poll();
  expect(s.current().items.map((i) => i.pr)).toEqual([code.pr]);
  expect(s.worker.findById(prior.id)?.state).toBe("superseded");
  expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
  expect(s.posts).toHaveLength(0);
  expect(s.astra.requests).toHaveLength(1);
});

test("a timed out mixed batch from an older worker releases only safe siblings after restart", async () => {
  const s = sandbox([css, code]);
  s.env.OPENAI_API_KEY = "private-astra";
  selectModels(s, { simple: "astra", metered: "yes" });
  s.astra.verdict = "limited";
  await s.start();
  expect(s.posts).toHaveLength(1);
  expect(s.worker.findActive()).toHaveLength(1);
  s.submit("APPROVED", code);
  await s.poll();
  const b = s.current();
  b.started -= 3700000;
  delete b.recovery;
  delete b.recoveryChecked;
  s.worker.save(b, "waiting", remoteReviewTimeout);
  await s.poll();
  expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
  expect(s.current().items.map((i) => i.pr)).toEqual([code.pr]);
  expect(s.posts).toHaveLength(1);
  expect(s.astra.requests).toHaveLength(1);
});

test("a refused review returns to planning only with credit, provider capacity and fresh admission", async () => {
  const s = sandbox();
  s.env.OPENAI_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  s.astra.verdict = "limited";
  const plan = await s.worker.plan(repo);
  expect(plan?.items.map((i) => i.pr)).toEqual([code.pr]);
  await s.worker.launch(plan!);
  const batch = s.current();
  const db = s.worker.q.db;
  await s.poll();
  expect(s.worker.q.list()[0].state).toBe("queued");
  expect(s.current().state).toBe("superseded");
  db.run("UPDATE batches SET data=json_set(data,'$.cloud.jobs[0].retryAt',1) WHERE id=?", [
    batch.id,
  ]);
  await s.poll();
  expect(s.current().id).toBe(batch.id);
  db.run("UPDATE loop_provider_cooldown SET until=0");
  db.run("UPDATE loop_credit SET maximum=0");
  await s.poll();
  expect(s.current().id).toBe(batch.id);
  db.run("UPDATE loop_credit SET maximum=48");
  const worker = s.boot();
  worker.loopAdmission = () => false;
  await worker.tick([repo]);
  expect(s.astra.requests).toHaveLength(1);
  expect(s.current().id).toBe(batch.id);
  worker.loopAdmission = (_repo, num, sha, base) =>
    num === code.pr && sha === code.head_sha && base === base_sha;
  s.astra.verdict = "ok";
  await worker.tick([repo]);
  expect(s.astra.requests).toHaveLength(2);
  expect(s.current().id).not.toBe(batch.id);
  expect(s.calls.map((c) => c.mode)).toEqual(["batch"]);
});

test("a rate-limited explicit review keeps its manual reservation", async () => {
  const s = sandbox();
  s.env.OPENAI_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  s.astra.verdict = "limited";
  s.worker.requests.enqueue({ repo, num: code.pr, sha: code.head_sha });
  await s.worker.launch({ repo, base_sha, items: [code], manual: true });
  const b = s.current();
  expect(b.state).toBe("awaiting");
  await s.poll();
  expect(s.current().id).toBe(b.id);
  expect(s.astra.requests).toHaveLength(1);
});

test("a failed refresh after a 429 can recover only when there was no uncertain send", async () => {
  for (const phase of ["sending", "review"] as const) {
    const s = sandbox();
    s.env.OPENAI_API_KEY = "private-astra";
    selectModels(s, { standard: "astra", metered: "yes" });
    s.astra.verdict = "limited";
    await s.worker.plan(repo);
    await s.start();
    const batch = s.current();
    batch.cloud!.phase = phase;
    batch.recovery = [{ pr: code.pr, sha: code.head_sha, status: "waiting", reason: "pending" }];
    s.worker.save(
      batch,
      "waiting",
      "No se pudo verificar la revisión remota. Revisar manualmente.",
    );
    await s.poll();
    expect(s.current().state).toBe(phase === "review" ? "superseded" : "waiting");
    expect(s.worker.q.list()[0].state).toBe(phase === "review" ? "queued" : "waiting");
    expect(s.astra.requests).toHaveLength(1);
    expect(s.calls).toHaveLength(0);
  }
});

test("a queued recovery keeps its project until Loop admission", async () => {
  const s = sandbox([css, code]);
  const id = "9".repeat(32);
  s.worker.save(
    {
      id,
      repo,
      base_sha,
      items: [{ ...css, head_sha: "8".repeat(40) }],
      attempt: 1,
      started: Date.now() - 3700000,
      state: "recovering",
      recoveryChecked: Date.now(),
      recovery: [{ pr: css.pr, sha: css.head_sha, status: "queued", reason: "new head" }],
    },
    "recovering",
    remoteReviewTimeout,
  );
  s.worker.loopAdmission = (_repo, num) => num === code.pr;
  s.submit("APPROVED", code);
  await s.worker.tick([repo]);
  expect(s.current().id).toBe(id);
  expect(s.calls).toEqual([]);
  expect(s.worker.findById(id)?.recovery?.[0].status).toBe("queued");
});

test("a recovery tied to an earlier integration keeps its original review slot", async () => {
  const s = sandbox();
  s.env.OPENAI_API_KEY = "private-astra";
  selectModels(s, { standard: "astra", metered: "yes" });
  s.astra.verdict = "limited";
  const parent = "7".repeat(32);
  s.worker.save(
    {
      id: parent,
      repo,
      base_sha,
      items: [code],
      attempt: 1,
      previous_pr: code.pr,
      started: Date.now() - 3600000,
      state: "superseded",
    },
    "superseded",
  );
  const items = [{ ...code, queuedReview: { manual: false, parent } }];
  const b = {
    id: "6".repeat(32),
    repo,
    base_sha,
    items,
    attempt: 1,
    started: Date.now(),
    state: "awaiting",
    cloud: { phase: "review" as const, jobs: [] },
    primaryReviews: [],
    selector: s.worker.selectors.read(repo).settings,
  };
  s.worker.save(b, "awaiting");
  await s.poll();
  expect(s.current().state).toBe("awaiting");
  expect(s.astra.requests).toHaveLength(1);
});

test("a temporary Actions outage preserves the confirmed review across restart", async () => {
  for (const error of [
    new GitHubError(503, "GET", "actions/runs"),
    new GitHubError(429, "GET", "actions/runs"),
    new DOMException("timeout", "TimeoutError"),
  ]) {
    const s = sandbox();
    await s.start();
    const { id, started, cloud } = s.current();
    s.submit();
    s.signals.ciError = error;
    await s.poll();
    expect(s.current()).toMatchObject({ id, started, cloud, state: "awaiting" });
    expect(s.calls).toHaveLength(0);
    s.signals.ciError = undefined;
    await s.poll();
    expect(s.posts).toHaveLength(1);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].id).toBe(id);
  }
});

test("a permanent Actions permission error still stops review", async () => {
  const s = sandbox();
  await s.start();
  s.signals.ciError = new GitHubError(403, "GET", "actions/runs");
  await s.poll();
  expect(s.current().state).toBe("waiting");
  expect(s.calls).toHaveLength(0);
});

test("a Claude review result survives an Actions outage and is consumed once", async () => {
  const s = sandbox([css]);
  await s.start();
  s.answer("ok");
  const task = s.current().cloud!.jobs[0].task;
  s.signals.ciError = new GitHubError(502, "GET", "actions/runs");
  await s.poll();
  await s.poll();
  expect(s.current().cloud!.jobs[0].task).toEqual(task);
  expect(s.calls.map((call) => call.mode)).toEqual(["haiku-review"]);
  s.signals.ciError = undefined;
  await s.poll();
  expect(s.calls.map((call) => call.mode)).toEqual(["haiku-review", "batch"]);
  expect(s.current().primaryReviews![0].verdict).toBe("ok");
});

test("a confirmed timeout after GitHub reviews rechecks original feedback before a new session", async () => {
  for (const changed of [false, true]) {
    const s = sandbox();
    s.submit();
    await s.start();
    const b = s.current();
    expect(b.cloud?.phase).toBe("integration");
    expect(s.calls).toHaveLength(1);
    const clock = spyOn(Date, "now").mockReturnValue(b.started + 3600001);
    try {
      await s.poll();
      expect(s.current().state).toBe("waiting");
      clock.mockReturnValue(b.started + 4200000);
      if (changed) s.submit("COMMENTED");
      await s.poll();
      expect(s.calls).toHaveLength(changed ? 1 : 2);
      if (changed) expect(s.current().state).toBe("waiting");
      else
        expect(s.current()).toMatchObject({
          attempt: 2,
          recoveredFrom: b.id,
          cloud: { phase: "integration" },
        });
    } finally {
      clock.mockRestore();
    }
  }
});

test("an edited summary near the beginning of a long discussion resumes review for its exact head", async () => {
  const sha = code.head_sha;
  const comments = Array.from({ length: 58 }, (_, i) => ({
    id: 200 + i,
    user: { login: "reader", type: "User" },
    body: "note",
  }));
  const nodes = [summary(), ...comments].map((c) => ({
    author: { login: c.user.login, __typename: c.user.type },
    body: c.body,
  }));
  const db = new Queue().db;
  const metrics = new Metrics(db);
  let mode = "short";
  const request = (async (_url: unknown, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    if (query.includes("query Discussion")) {
      expect(variables).toMatchObject({ num: 156, cursor: "next" });
      const pullRequest = {
        headRefOid: mode === "changed" ? css.head_sha : sha,
        comments: { nodes: [nodes[0]], pageInfo: { hasNextPage: false } },
      };
      return Response.json({ data: { repository: { pullRequest } } });
    }
    const pr = {
      number: 156,
      state: "OPEN",
      title: "Old PR",
      updatedAt: new Date().toISOString(),
      headRefOid: sha,
      headRefName: "stitch/old",
      baseRefName: "develop",
      isDraft: false,
      files: { totalCount: 1, nodes: [{ path: "src/test.ts", changeType: "MODIFIED" }] },
      commits: { totalCount: 1 },
      additions: 3,
      deletions: 1,
      labels: { nodes: [] },
      reviews: { totalCount: 0, nodes: [] },
      comments: {
        nodes:
          mode === "short"
            ? query.includes("comments(first:100)")
              ? nodes
              : nodes.slice(-10)
            : Array(100).fill(nodes[1]),
        pageInfo: { hasNextPage: mode !== "short", endCursor: "next" },
      },
    };
    return Response.json({
      data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [pr] } } },
    });
  }) as typeof fetch;
  await metrics.sync(repo, request);
  expect(metrics.rows()[0]?.codexReview).toBe("CLEAN");
  mode = "paged";
  await metrics.sync(repo, request);
  expect(metrics.rows()[0]?.codexReview).toBe("CLEAN");
  mode = "changed";
  await metrics.sync(repo, request);
  expect(metrics.rows()[0]?.codexReview).toBeUndefined();
});

test("long discussions require complete, distinct issue comment pages before approval", async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 200, user: bot, body: "note" }));
  const feedback = (tail: unknown[], last?: unknown[]) =>
    githubFeedback(async (path) => {
      if (path === "issues/" + code.pr + "/comments?per_page=100") return first;
      if (path === "issues/" + code.pr + "/comments?per_page=100&page=2") return tail;
      if (last && path === "issues/" + code.pr + "/comments?per_page=100&page=3") return last;
      if (path === "pulls/" + code.pr + "/reviews?per_page=100") return [];
      throw Error("unexpected page");
    }, code);
  expect((await feedback([summary()])).verdict).toBe("ok");
  expect((await feedback([summary(css)])).verdict).toBeUndefined();
  await expect(feedback([first[0], summary()])).rejects.toThrow();
  await expect(feedback([summary(), { ...summary(), id: 101 }])).rejects.toThrow();
  const second = first.map((c) => ({ ...c, id: c.id + 100 }));
  expect((await feedback(second, [summary()])).verdict).toBe("ok");
  const third = first.map((c) => ({ ...c, id: c.id + 200 }));
  await expect(feedback(second, third)).rejects.toThrow("Listado de reviews incompleto");
});

test("classifyRoutineRejection handles non-rejections, permanent 4xx holds, backoff deferrals, and retry exhaustion", async () => {
  const routineError = async (status: number, headers?: Record<string, string>) => {
    const request = Object.assign(async () => new Response(null, { status, headers }), {
      preconnect: fetch.preconnect,
    });
    try {
      await fireRoutine(loopBudget(new Database()), "trig_test", "private", "{}", request);
    } catch (error) {
      return error;
    }
    throw Error("Expected fireRoutine to reject");
  };

  expect(classifyRoutineRejection(new Error("boom"))).toBeNull();
  expect(classifyRoutineRejection("boom")).toBeNull();
  expect(classifyRoutineRejection(null)).toBeNull();
  expect(classifyRoutineRejection(await routineError(500))).toBeNull();

  for (const status of [400, 401, 403, 404]) {
    const error = await routineError(status);
    const decision = classifyRoutineRejection(error, 3);
    expect(decision).toMatchObject({
      kind: "hold",
      clearFailures: true,
      reason: { code: "routine_dispatch_rejected", params: { detail: `Routine HTTP ${status}` } },
    });
    expect(decision?.kind === "hold" && decision.message).toContain(`Routine HTTP ${status}`);
  }

  const now = Date.parse("2026-12-25T12:00:00Z");
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const shortLimited = await routineError(429, { "retry-after": "1" });
    const expectedMinutes = [2, 4, 8, 16, 30];
    for (let current = 0; current < MAX_ROUTINE_DISPATCH_RETRIES; current++) {
      const decision = classifyRoutineRejection(shortLimited, current, now);
      expect(decision).toMatchObject({
        kind: "defer",
        failures: current + 1,
        retryAt: routineDispatchRetryAt(current + 1, now, now + 1000),
      });
      expect(decision?.kind === "defer" && decision.retryAt).toBe(
        now + expectedMinutes[current] * 60_000,
      );
    }

    const longLimited = await routineError(429, { "retry-after": "3600" });
    const longDecision = classifyRoutineRejection(longLimited, 0, now);
    expect(longDecision).toMatchObject({
      kind: "defer",
      failures: 1,
      retryAt: now + 3600 * 1000,
    });

    const exhausted = classifyRoutineRejection(shortLimited, MAX_ROUTINE_DISPATCH_RETRIES, now);
    expect(exhausted).toMatchObject({
      kind: "hold",
      clearFailures: false,
      failures: MAX_ROUTINE_DISPATCH_RETRIES + 1,
      reason: { code: "routine_retry_exhausted", params: { detail: "Routine HTTP 429" } },
    });
    expect(exhausted?.kind === "hold" && exhausted.message).toContain("Routine HTTP 429");
  } finally {
    clock.mockRestore();
  }
});
