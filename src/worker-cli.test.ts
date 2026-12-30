import { expect, spyOn, test } from "bun:test";
import { recoverable, resolveBatch } from "./auto-recovery";
import { ApprovedWorker } from "./fixtures/approved-worker";
import type { API } from "./github";
import { batchSummaries } from "./metrics";
import { fullName, Queue } from "./queue";
import type { PrimaryReview, ReviewCall } from "./review/primary-review";
import { reviewTarget } from "./review/review-requests";
import type { Worker } from "./worker";

const repo = "nihongo-renshuu";
const base_sha = "b".repeat(40);
const items = ["app/style.css", "src/game.ts"].map((path, i) => ({
  pr: 10 + i,
  head_sha: String(i + 1).repeat(40),
  paths: [path],
  lines: 2,
}));

function setup(votes: string[], count = 1, mode = "codex") {
  const calls: string[] = [];
  const inputs: string[] = [];
  const routines: any[] = [];
  const writes: string[] = [];
  const plan = { repo, base_sha, items: items.slice(0, count) };
  const changes = { base: base_sha, head: false, paused: false };
  const runs: any[] = [];
  const api: API = async (p, m) => {
    if (m && m !== "GET") {
      writes.push(p);
      throw Error("unexpected write");
    }
    if (p === "branches/develop") return { commit: { sha: changes.base } };
    if (p.startsWith("actions/runs?")) return { workflow_runs: runs };
    if (p.startsWith("pulls?")) return [await api("pulls/10")];
    const i = items.find((i) => p.includes(i.head_sha) || p.startsWith("pulls/" + i.pr))!;
    if (p.includes("/reviews?")) return [];
    const files = [
      {
        filename: i.paths[0],
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+new",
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
    if (p === "pulls/" + i.pr)
      return {
        number: i.pr,
        title: "Update styles",
        created_at: "2026-12-18T00:00:00Z",
        base: { ref: "develop" },
        head: {
          sha: changes.head ? "f".repeat(40) : i.head_sha,
          ref: "stitch/test",
          repo: { full_name: fullName(repo) },
        },
        state: "open",
        draft: false,
        additions: 1,
        deletions: 1,
        changed_files: 1,
      };
    throw Error("Unexpected API request");
  };
  const request = (async (_url: string, o: RequestInit) => {
    routines.push(JSON.parse(JSON.parse(String(o.body)).text));
    return Response.json({ claude_code_session_id: "cse_valid" });
  }) as unknown as typeof fetch;
  const cli: ReviewCall = async (model, input) => {
    calls.push(model);
    inputs.push(input);
    const verdict = votes.shift();
    if (verdict === "failure") throw Error("private CLI output");
    if (changes.paused)
      worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
    return {
      model,
      durationMs: 1,
      review: JSON.stringify({
        verdict,
        reason: "private CLI output",
        path: input.includes("app/style.css") ? "app/style.css" : "src/game.ts",
      }),
    };
  };
  const worker = new ApprovedWorker(
    new Queue(),
    () => api,
    request,
    {
      NIHONGO_RENSHUU_REVIEW_MODE: mode,
      NIHONGO_RENSHUU_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_ROUTINE_TOKEN: "fake",
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_opus",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "fake",
    },
    cli,
  );
  return { worker, calls, writes, routines, plan, changes, api, runs, inputs };
}

test("failed CI routes to a fix before the CLI gate reviews the corrected commit", async () => {
  const { worker, plan, calls, writes, routines, runs, api, inputs } = setup(["block", "confirm"]);
  const item = plan.items[0];
  runs.push({
    id: 42,
    head_sha: item.head_sha,
    head_branch: "stitch/test",
    event: "pull_request",
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "failure",
  });
  worker.requests.enqueue({ repo, num: item.pr, sha: item.head_sha });
  await worker.tick([repo]);
  expect(calls).toEqual([]);
  expect(routines[0].ci_fix.source_failures[0].run_id).toBe(42);
  expect(routines[0].primary_review).toBeUndefined();
  const [b] = worker.all();
  const fixed = "c".repeat(40);
  worker.client = () => async (p, method, body) => {
    if (p.startsWith("git/matching-refs/"))
      return [{ ref: "refs/heads/claude/stitch-" + b.id, object: { sha: fixed } }];
    if (p === "commits/" + fixed)
      return {
        sha: fixed,
        parents: [{ sha: base_sha }],
        commit: {
          message:
            "Stitch-Result: " + b.id + " ok\nClaude-Session: https://claude.ai/code/session_valid",
        },
        stats: { total: 2 },
        files: [
          {
            filename: item.paths[0],
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-old\n+corrected",
          },
        ],
      };
    return api(p, method, body);
  };
  await worker.tick([repo]);
  await worker.waitForLocalReviews();
  await worker.tick([repo]);
  expect(calls).toEqual(["codex", "opus"]);
  expect(inputs[0]).toContain(fixed);
  expect(inputs[0]).toContain("+corrected");
  expect(worker.all()[0].reviewVerdict).toBe("blocked");
  expect(writes).toEqual([]);
});

test("a dashboard request uses the same CLI gate and cannot bypass Opus", async () => {
  const { worker, calls, routines, writes, plan } = setup(["block", "confirm"]);
  const request = { repo, num: 10, sha: plan.items[0].head_sha };
  expect(worker.requests.enqueue(request)).toBeTrue();
  await worker.tick([repo]);
  await worker.waitForLocalReviews();
  await worker.step(worker.all()[0]);
  expect(calls).toEqual(["haiku", "opus"]);
  expect(routines).toEqual([]);
  expect(writes).toEqual([]);
  expect(worker.requests.pending(repo)).toEqual([]);
  expect(worker.all()[0]).toMatchObject({
    manual: true,
    state: "hold",
    reviewVerdict: "blocked",
  });
});
test("a confirmed blocker stops integration and lets only an approved sibling recover", async () => {
  const { worker, calls, writes, routines, plan, api } = setup(["ok", "block", "confirm"], 2);
  await worker.launch(plan);
  await worker.waitForLocalReviews();
  await worker.step(worker.all()[0]);
  expect(calls).toEqual(["haiku", "codex", "opus"]);
  expect(writes).toEqual([]);
  expect(routines).toEqual([]);
  const [b] = worker.all();
  expect(b.state).toBe("hold");
  expect(b.reviewVerdict).toBe("blocked");
  expect(b.session).toBeUndefined();
  const [view] = batchSummaries([b]);
  expect(view.items[0].primary).toMatchObject({
    model: "haiku",
    verdict: "ok",
  });
  expect(view.items[1].primary).toMatchObject({
    model: "codex",
    verdict: "blocked",
    validation: "confirm",
  });
  expect(JSON.stringify(view)).not.toContain("private CLI output");
  expect(JSON.stringify(view)).not.toContain("src/game.ts");
  expect((await resolveBatch(api, b, [b])).map((r) => r.status)).toEqual(["queued", "waiting"]);
});
test("a dismissal hands off only the pinned approved inputs for integration", async () => {
  const { worker, calls, routines, plan } = setup(["block", "ok", "dismiss"], 2);
  await worker.launch(plan);
  await worker.waitForLocalReviews();
  await worker.step(worker.all()[0]);
  expect(calls).toEqual(["haiku", "codex", "opus"]);
  expect(routines).toHaveLength(1);
  expect(routines[0].primary_review[0]).toEqual({
    pr: 10,
    reviewer: "haiku",
    validated_by_opus: true,
    verdict: "ok",
  });
  expect(JSON.stringify(routines)).not.toContain("private CLI output");
  expect(worker.all()[0]).toMatchObject({
    state: "awaiting",
    session: "cse_valid",
  });
  expect(worker.all()[0].head).toBeUndefined();
});
test("stale base or PR, pauses, uncertainty and malformed CLI responses never call the routine", async () => {
  for (const votes of [
    ["ok"],
    ["ok"],
    ["ok"],
    ["block", "uncertain"],
    ["block", "failure"],
    ["failure"],
    ["block", "ok"],
    ["uncertain"],
  ].entries()) {
    const [index, answers] = votes;
    const { worker, calls, plan, routines, changes, writes } = setup(answers);
    if (index === 0) changes.base = "c".repeat(40);
    if (index === 1) changes.head = true;
    if (index === 2) changes.paused = true;
    await worker.launch(plan);
    await worker.waitForLocalReviews();
    if (worker.all()[0].state === "awaiting") await worker.step(worker.all()[0]);
    const [b] = worker.all();
    expect(b.state).toBe("hold");
    expect(b.reviewVerdict).toBeUndefined();
    expect(writes).toEqual([]);
    expect(routines).toEqual([]);
    expect(b.message).not.toContain("private CLI output");
    if (index === 7) expect(calls).toEqual(["haiku"]);
  }
});

function batchSetup(count: number, cliImpl: ReviewCall, q = new Queue()) {
  const batchItems = Array.from({ length: count }, (_, i) => ({
    pr: 100 + i,
    head_sha: String(i + 1)
      .padStart(2, "0")
      .repeat(20),
    paths: [`src/file-${i}.ts`],
    lines: 2,
  }));
  const routines: any[] = [];
  const api: API = async (p, m) => {
    if (m && m !== "GET") throw Error("unexpected write: " + p);
    if (p === "branches/develop") return { commit: { sha: base_sha } };
    if (p.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (p.startsWith("pulls?"))
      return batchItems.map((item) => ({
        number: item.pr,
        title: `Update ${item.pr}`,
        created_at: "2026-12-18T00:00:00Z",
        base: { ref: "develop" },
        head: {
          sha: item.head_sha,
          ref: `stitch/pr-${item.pr}`,
          repo: { full_name: fullName(repo) },
        },
        state: "open",
        draft: false,
        additions: 1,
        deletions: 1,
        changed_files: 1,
      }));
    const item = batchItems.find((x) => p.includes(x.head_sha) || p.startsWith("pulls/" + x.pr));
    if (!item) throw Error("Unexpected API request: " + p);
    if (p.includes("/reviews?")) return [];
    const files = [
      {
        filename: item.paths[0],
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+new",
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
    if (p === "pulls/" + item.pr)
      return {
        number: item.pr,
        title: `Update ${item.pr}`,
        created_at: "2026-12-18T00:00:00Z",
        base: { ref: "develop" },
        head: {
          sha: item.head_sha,
          ref: `stitch/pr-${item.pr}`,
          repo: { full_name: fullName(repo) },
        },
        state: "open",
        draft: false,
        additions: 1,
        deletions: 1,
        changed_files: 1,
      };
    throw Error("Unexpected API request: " + p);
  };
  const request = (async (_url: string, o: RequestInit) => {
    routines.push(JSON.parse(JSON.parse(String(o.body)).text));
    return Response.json({ claude_code_session_id: "cse_valid" });
  }) as unknown as typeof fetch;
  const worker = new ApprovedWorker(
    q,
    () => api,
    request,
    {
      NIHONGO_RENSHUU_REVIEW_MODE: "codex",
      NIHONGO_RENSHUU_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_ROUTINE_TOKEN: "fake",
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_opus",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "fake",
    },
    cliImpl,
  );
  return { worker, batchItems, routines, q, api, request };
}

test("Worker.tick does not block on local CLI reviews, bounds concurrency to 3, and unblocks retryCI", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let wakes = 0;
  const gate = Promise.withResolvers<void>();
  const { worker, batchItems, routines } = batchSetup(15, async (model, input) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await gate.promise;
      const match = input.match(/"pr":(\d+)/);
      const pr = match ? Number(match[1]) : 100;
      return {
        model,
        durationMs: 50,
        review: JSON.stringify({ verdict: "ok", reason: `checked #${pr}`, path: "" }),
      };
    } finally {
      inFlight--;
    }
  });
  worker.onWake = () => {
    wakes++;
  };
  worker.controls.change(
    new URLSearchParams({
      action: "save",
      revision: String(worker.controls.read().revision),
      limit: "6",
      batchSize: "15",
    }),
    [repo],
  );

  // A blocking implementation cannot reach release, independent of CPU load.
  await worker.tick([repo]);
  const retryResult = await worker.retryCI("nonexistent", "a".repeat(40), [repo], () => true);
  expect(retryResult).toBe("stale");
  await worker.tick([repo]);
  expect(routines).toHaveLength(0);
  gate.resolve();
  await worker.waitForLocalReviews();
  expect(maxInFlight).toBe(3);
  expect(wakes).toBeGreaterThanOrEqual(1);

  await worker.tick([repo]);
  const [b] = worker.all();
  expect(b.state).toBe("awaiting");
  expect(b.session).toBe("cse_valid");
  expect(b.primaryReviews?.map((r) => r.pr)).toEqual(batchItems.map((i) => i.pr));
  expect(routines).toHaveLength(1);
  expect(routines[0].primary_review.map((r: any) => r.pr)).toEqual(batchItems.map((i) => i.pr));
});

test("pausing mid-batch stops subsequent CLI calls and transitions batch to hold without invoking routine", async () => {
  let started = 0;
  const { worker, batchItems, routines } = batchSetup(9, async (model) => {
    started++;
    if (started === 1) {
      worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
    }
    await Bun.sleep(20);
    return {
      model,
      durationMs: 20,
      review: JSON.stringify({ verdict: "ok", reason: "ok", path: "" }),
    };
  });

  await worker.launch({ repo, base_sha, items: batchItems });
  await worker.waitForLocalReviews();

  expect(started).toBeLessThan(batchItems.length);
  expect(routines).toEqual([]);
  const [b] = worker.all();
  expect(b.state).toBe("hold");
  expect(b.message).toBe("Revisión interrumpida por una pausa.");
});

test("restarting Worker against SQLite with a partially reviewed awaiting batch resumes only remaining PRs", async () => {
  const q = new Queue();
  const reviewedPRs: number[] = [];
  const { worker: first, batchItems } = batchSetup(
    4,
    async () => {
      throw Error("should not run on first worker");
    },
    q,
  );

  // Seed SQLite with an awaiting batch that already completed PRs 0 and 1 before restart.
  const preReviewed: PrimaryReview[] = batchItems.slice(0, 2).map((item) => ({
    pr: item.pr,
    head_sha: item.head_sha,
    sha256: "d".repeat(64),
    reviewer: "codex",
    reasons: [],
    primary: {
      model: "codex",
      durationMs: 1,
      verdict: "ok",
      reason: "already checked",
      path: "",
    },
    validation: undefined,
    verdict: "ok",
  }));
  const batchId = "deadbeef".repeat(4);
  const seeded = {
    id: batchId,
    repo,
    base_sha,
    items: batchItems,
    review: { model: "sonnet" as const, lines: 8, files: 4, reasons: [] },
    primaryReviews: preReviewed,
    attempt: 1,
    started: Date.now(),
    state: "awaiting",
  };
  first.q.db
    .query("INSERT INTO batches(id, data) VALUES (?, ?)")
    .run(batchId, JSON.stringify(seeded));

  // Restart: create a fresh Worker instance against the same SQLite Queue.
  const { worker: restarted, routines } = batchSetup(
    4,
    async (model, input) => {
      const match = input.match(/"pr":(\d+)/);
      const pr = match ? Number(match[1]) : 0;
      reviewedPRs.push(pr);
      return {
        model,
        durationMs: 1,
        review: JSON.stringify({ verdict: "ok", reason: "checked", path: "" }),
      };
    },
    q,
  );

  await restarted.tick([repo]);
  await restarted.waitForLocalReviews();
  await restarted.tick([repo]);

  expect(reviewedPRs.sort((a, b) => a - b)).toEqual([batchItems[2].pr, batchItems[3].pr]);
  const [b] = restarted.all();
  expect(b.state).toBe("awaiting");
  expect(b.session).toBe("cse_valid");
  expect(b.primaryReviews?.map((r) => r.pr)).toEqual(batchItems.map((i) => i.pr));
  expect(routines).toHaveLength(1);
});

test("background local CLI job does not overwrite a batch modified externally in SQLite", async () => {
  let releaseCli!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseCli = resolve;
  });
  const { worker, batchItems } = batchSetup(2, async (model) => {
    await gate;
    return {
      model,
      durationMs: 1,
      review: JSON.stringify({ verdict: "ok", reason: "ok", path: "" }),
    };
  });

  await worker.launch({ repo, base_sha, items: batchItems });
  const [launched] = worker.all();
  const modified = { ...launched, state: "hold", message: "External operator hold" };
  worker.q.db
    .query("UPDATE batches SET data=? WHERE id=?")
    .run(JSON.stringify(modified), launched.id);

  releaseCli();
  await worker.waitForLocalReviews();

  const [after] = worker.all();
  expect(after.state).toBe("hold");
  expect(after.message).toBe("External operator hold");
});

test("an ambiguous local handoff never repeats the remote POST, including after a restart", async () => {
  for (const outcome of ["missing", "lost"]) {
    const { worker, plan } = setup(["ok"]);
    let sent = 0;
    let inFlight: ReturnType<Worker["all"]>[number] | undefined;
    worker.request = Object.assign(
      async () => {
        sent++;
        inFlight = worker.all()[0];
        if (outcome === "lost") throw Error("private network details");
        return Response.json({});
      },
      { preconnect: fetch.preconnect },
    );
    await worker.launch(plan);
    await worker.waitForLocalReviews();
    await worker.step(worker.all()[0]);
    expect(worker.all()[0].state).toBe("hold");
    expect(worker.all()[0].message).not.toContain("private network details");
    if (!inFlight) throw Error("Missing saved in-flight state");
    expect(inFlight.localDispatchPending).toBeTrue();
    // Simulate a worker resuming from the durable state immediately before the POST.
    worker.save(inFlight, "awaiting");
    await worker.step(worker.all()[0]);
    expect(worker.all()[0].state).toBe("hold");
    expect(sent).toBe(1);
  }
});

test("a rejected handoff is retried until Claude accepts it", async () => {
  for (const mode of ["codex", "routine"]) {
    const { worker, plan } = setup(["ok"], 1, mode);
    const statuses = [429, 429, 200];
    let sent = 0;
    worker.request = Object.assign(
      async () => {
        const status = statuses[sent++];
        return Response.json(status === 200 ? { claude_code_session_id: "cse_valid" } : {}, {
          status,
        });
      },
      { preconnect: fetch.preconnect },
    );
    await worker.launch(plan);
    await worker.waitForLocalReviews();
    for (let i = 0; i < 4; i++) await worker.step(worker.all()[0]);
    expect(sent).toBe(1);
    expect(worker.all()[0].dispatchFailures).toBe(1);
    const firstRetry = worker.all()[0].dispatchRetryAt!;
    expect(firstRetry).toBeGreaterThan(Date.now());
    const clock = spyOn(Date, "now").mockReturnValue(firstRetry);
    try {
      await worker.step(worker.all()[0]);
      expect(sent).toBe(2);
      expect(worker.all()[0].dispatchFailures).toBe(2);
      const secondRetry = worker.all()[0].dispatchRetryAt!;
      expect(secondRetry).toBeGreaterThan(firstRetry);
      clock.mockReturnValue(secondRetry - 1);
      await worker.step(worker.all()[0]);
      expect(sent).toBe(2);
      clock.mockReturnValue(secondRetry);
      await worker.step(worker.all()[0]);
    } finally {
      clock.mockRestore();
    }
    expect(sent).toBe(3);
    expect(worker.all()[0]).toMatchObject({ state: "awaiting", session: "cse_valid" });
    expect(worker.all()[0].dispatchRejected).toBeUndefined();
    expect(worker.all()[0].dispatchRetryAt).toBeUndefined();
    expect(worker.all()[0].dispatchFailures).toBeUndefined();
  }
});

async function rejectedRoutine(previous?: number) {
  const fixture = setup([], 1, "routine");
  const { worker, plan } = fixture;
  const accepted = worker.request;
  worker.request = Object.assign(async () => new Response(null, { status: 429 }), {
    preconnect: fetch.preconnect,
  });
  await worker.launch(plan, previous);
  worker.request = accepted;
  expect(worker.all()[0]).toMatchObject({ dispatchRejected: true, dispatchFailures: 1 });
  expect(worker.all()[0].dispatchRetryAt).toBeGreaterThan(0);
  return fixture;
}

test("a rejected routine waits through a review pause and rechecks CI before resending", async () => {
  const { worker, plan, runs, routines } = await rejectedRoutine();
  const retryAt = worker.all()[0].dispatchRetryAt!;
  const clock = spyOn(Date, "now").mockReturnValue(retryAt);
  try {
    worker.controls.change(new URLSearchParams("revision=0&action=pause"), [repo]);
    await worker.step(worker.all()[0]);
    expect(worker.all()[0].dispatchRejected).toBe(true);
    worker.controls.change(new URLSearchParams("revision=1&action=resume&limit=6"), [repo]);
    runs.push({
      id: 42,
      head_sha: plan.items[0].head_sha,
      head_branch: "stitch/test",
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      status: "completed",
      conclusion: "failure",
    });
    await worker.step(worker.all()[0]);
    expect(worker.all()[0].state).toBe("retryQueued");
    expect(routines).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

test("a rejected routine cannot cross the one-hour deadline during GitHub checks", async () => {
  const { worker, routines, api } = await rejectedRoutine();
  const [batch] = worker.all();
  const origin = batch.routineWait?.until ?? batch.started;
  const clock = spyOn(Date, "now").mockReturnValue(origin + 3599999);
  try {
    worker.client =
      () =>
      async (...args) => {
        clock.mockReturnValue(origin + 3600001);
        return api(...args);
      };
    await worker.step(batch);
    expect(worker.all()[0].state).toBe("hold");
    expect(routines).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

test("rejected integration repairs only retry against the same open, unopposed PR", async () => {
  for (const outcome of ["current", "closed", "moved", "opposed"]) {
    const { worker, plan, routines, api } = await rejectedRoutine(99);
    const [repair] = worker.all();
    const head = "a".repeat(40);
    worker.save(
      { ...plan, id: "prior", pr: 99, head, started: 1, state: "checking", attempt: 1 },
      "superseded",
    );
    worker.client =
      () =>
      async (path, ...rest) => {
        if (path === "pulls/99")
          return {
            number: 99,
            state: outcome === "closed" ? "closed" : "open",
            merged: false,
            base: { ref: "develop" },
            head: {
              ref: "claude/stitch-prior",
              sha: outcome === "moved" ? "f".repeat(40) : head,
              repo: { full_name: fullName(repo) },
            },
          };
        if (path.startsWith("pulls/99/reviews?") && outcome === "opposed")
          return [{ state: "CHANGES_REQUESTED", author_association: "OWNER", user: { id: 1 } }];
        return api(path, ...rest);
      };
    const clock = spyOn(Date, "now").mockReturnValue(repair.dispatchRetryAt!);
    try {
      await worker.step(repair);
    } finally {
      clock.mockRestore();
    }
    expect(routines).toHaveLength(outcome === "current" ? 1 : 0);
    expect(worker.findById(repair.id)?.state).toBe(outcome === "current" ? "awaiting" : "hold");
  }
});

test("a rejected routine stops after an hour, changed inputs or an ambiguous retry", async () => {
  for (const outcome of ["timeout", "stale", "lost"]) {
    const { worker, plan, changes } = setup([], 1, "routine");
    let sent = 0;
    worker.request = Object.assign(
      async () => {
        if (++sent > 1) throw Error("lost");
        return Response.json({}, { status: 429 });
      },
      { preconnect: fetch.preconnect },
    );
    await worker.launch(plan);
    const [b] = worker.all();
    expect(b).toMatchObject({ state: "awaiting", dispatchRejected: true, dispatchFailures: 1 });
    const retryAt = b.dispatchRetryAt!;
    const clock = spyOn(Date, "now").mockReturnValue(
      outcome === "timeout" ? retryAt + 3600001 : retryAt,
    );
    try {
      if (outcome === "stale") changes.base = "d".repeat(40);
      if (outcome === "lost") {
        await expect(worker.step(worker.all()[0])).rejects.toThrow("lost");
        expect(worker.all()[0].dispatchRejected).toBeUndefined();
        expect(sent).toBe(2);
        continue;
      }
      await worker.step(worker.all()[0]);
      expect(worker.all()[0].state).toBe("hold");
      expect(sent).toBe(1);
    } finally {
      clock.mockRestore();
    }
  }
});

test("permanent HTTP 400, 401, 403, and 404 rejections hold immediately with 0 follow-up calls", async () => {
  for (const status of [400, 401, 403, 404]) {
    const { worker, plan, api } = setup([], 1, "routine");
    let githubGets = 0;
    let routinePosts = 0;
    worker.client =
      () =>
      async (...args) => {
        githubGets++;
        return api(...args);
      };
    worker.request = Object.assign(
      async () => {
        routinePosts++;
        return new Response(null, { status });
      },
      { preconnect: fetch.preconnect },
    );
    await worker.launch(plan);
    const [b] = worker.all();
    expect(b.state).toBe("hold");
    expect(b.message).toContain(`Routine HTTP ${status}`);
    expect(b.reason).toEqual({
      code: "routine_dispatch_rejected",
      params: { detail: `Routine HTTP ${status}` },
    });
    expect(b.dispatchRejected).toBeUndefined();
    expect(b.dispatchRetryAt).toBeUndefined();
    expect(b.dispatchFailures).toBeUndefined();
    expect(worker.findActive()).toHaveLength(0);
    expect(worker.budget([repo]).activeRepos).toEqual([]);
    expect(worker.delayMs([repo])).toBe(120000);
    const getsAfterLaunch = githubGets;
    const postsAfterLaunch = routinePosts;
    await worker.step(b);
    expect(githubGets).toBe(getsAfterLaunch);
    expect(routinePosts).toBe(postsAfterLaunch);
  }
});

test("HTTP 429 applies capped exponential backoff, skips inputs before retryAt, and holds after 5 retries", async () => {
  const { worker, plan, api } = setup([], 1, "routine");
  let now = Date.parse("2026-12-25T12:00:00Z");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let githubGets = 0;
  let routinePosts = 0;
  worker.client =
    () =>
    async (...args) => {
      githubGets++;
      return api(...args);
    };
  worker.request = Object.assign(
    async () => {
      routinePosts++;
      return new Response(null, { status: 429, headers: { "retry-after": "1" } });
    },
    { preconnect: fetch.preconnect },
  );
  try {
    await worker.launch(plan);
    expect(routinePosts).toBe(1);
    const expectedMinutes = [2, 4, 8, 16, 30];
    for (let i = 0; i < expectedMinutes.length; i++) {
      const b = worker.all()[0];
      expect(b.state).toBe("awaiting");
      expect(b.dispatchRejected).toBe(true);
      expect(b.dispatchFailures).toBe(i + 1);
      expect(b.dispatchRetryAt).toBe(now + expectedMinutes[i] * 60_000);
      if (expectedMinutes[i] * 60_000 >= 120_000) {
        expect(worker.delayMs([repo])).toBe(120_000);
      }
      const getsBeforeWait = githubGets;
      const postsBeforeWait = routinePosts;
      now = b.dispatchRetryAt! - 1;
      await worker.step(b);
      expect(githubGets).toBe(getsBeforeWait);
      expect(routinePosts).toBe(postsBeforeWait);
      now = b.dispatchRetryAt!;
      await worker.step(b);
      expect(routinePosts).toBe(postsBeforeWait + 1);
    }
    const exhausted = worker.all()[0];
    expect(exhausted.state).toBe("hold");
    expect(exhausted.dispatchFailures).toBe(6);
    expect(exhausted.dispatchRejected).toBeUndefined();
    expect(exhausted.dispatchRetryAt).toBeUndefined();
    expect(exhausted.reason).toEqual({
      code: "routine_retry_exhausted",
      params: { detail: "Routine HTTP 429" },
    });
    expect(worker.findActive()).toHaveLength(0);
    expect(worker.budget([repo]).activeRepos).toEqual([]);
    const getsAtHold = githubGets;
    const postsAtHold = routinePosts;
    now += 60 * 60_000;
    await worker.step(exhausted);
    expect(githubGets).toBe(getsAtHold);
    expect(routinePosts).toBe(postsAtHold);
  } finally {
    clock.mockRestore();
  }
});

test("legacy awaiting batches with dispatchRejected and no dispatchRetryAt retry cleanly", async () => {
  const { worker, plan, routines } = setup([], 1, "routine");
  worker.save(
    {
      ...plan,
      id: "legacy-rejected",
      attempt: 1,
      started: Date.now(),
      state: "awaiting",
      review: { model: "sonnet", files: 1, lines: 2, reasons: [] },
      dispatchRejected: true,
    },
    "awaiting",
  );
  await worker.step(worker.all()[0]);
  expect(routines).toHaveLength(1);
  expect(worker.all()[0]).toMatchObject({ state: "awaiting", session: "cse_valid" });
  expect(worker.all()[0].dispatchRejected).toBeUndefined();
});

test("midnight Claude reset preserves the review clock and rechecks inputs after a long wait", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-25T20:15:00Z"));
  try {
    const reset = Date.parse("2026-12-26T00:00:00Z");
    for (const changed of [false, true]) {
      clock.mockReturnValue(Date.parse("2026-12-25T20:15:00Z"));
      const { worker, plan, changes, routines } = setup([], 1, "routine");
      const accepted = worker.request;
      worker.request = Object.assign(
        async () =>
          new Response("You've hit your 5-hour limit · resets 12am (UTC)", { status: 429 }),
        { preconnect: fetch.preconnect },
      );
      await worker.launch(plan);
      expect(worker.all()[0].routineWait?.until).toBe(reset);
      worker.request = accepted;
      clock.mockReturnValue(reset - 1);
      await worker.step(worker.all()[0]);
      expect(routines).toHaveLength(0);
      changes.head = changed;
      clock.mockReturnValue(reset);
      await worker.step(worker.all()[0]);
      expect(routines).toHaveLength(changed ? 0 : 1);
      expect(worker.all()[0].state).toBe(changed ? "hold" : "awaiting");
    }
  } finally {
    clock.mockRestore();
  }
});

test("routine_dispatch_rejected and routine_retry_exhausted allow explicit retries without automatic resends", async () => {
  for (const code of ["routine_dispatch_rejected", "routine_retry_exhausted"] as const) {
    const { worker, plan, api, routines } = setup([], 1, "routine");
    const request = { repo, num: items[0].pr, sha: items[0].head_sha };
    worker.save(
      {
        ...plan,
        id: "held-" + code,
        attempt: 1,
        started: Date.now(),
        state: "hold",
        review: { model: "sonnet", files: 1, lines: 2, reasons: [] },
      },
      "hold",
      "Held due to " + code,
      { code, params: { detail: "Routine HTTP 403" } },
    );
    const held = worker.all()[0];

    // Automatic recovery must NOT classify dispatch holds as recoverable.
    expect(recoverable(held)).toBeFalse();
    const resolved = await resolveBatch(api, held, [held]);
    expect(resolved).toEqual([
      {
        pr: items[0].pr,
        sha: items[0].head_sha,
        status: "waiting",
        reason: "Se espera una nueva revisión del PR para evitar repetir una sesión.",
      },
    ]);

    // Explicit retry via reviewTarget() is allowed in both hold and waiting states.
    expect(reviewTarget([held], request)).toEqual({ parent: held });
    worker.save({ ...held, recovery: resolved }, "waiting", held.message, held.reason);
    const waiting = worker.all()[0];
    expect(reviewTarget([waiting], request)).toEqual({ parent: waiting });

    // Any sign of a created session, PR, commit, verdict, or observing/discarded/sensitive row blocks explicit retry.
    expect(reviewTarget([{ ...waiting, session: "cse_1" }], request)).toBeUndefined();
    expect(reviewTarget([{ ...waiting, pr: 99 }], request)).toBeUndefined();
    expect(reviewTarget([{ ...waiting, head: "c".repeat(40) }], request)).toBeUndefined();
    expect(reviewTarget([{ ...waiting, reviewVerdict: "ok" }], request)).toBeUndefined();
    for (const status of ["observing", "discarded", "sensitive"] as const) {
      expect(
        reviewTarget(
          [
            {
              ...waiting,
              recovery: [{ pr: items[0].pr, sha: items[0].head_sha, status, reason: "blocked" }],
            },
          ],
          request,
        ),
      ).toBeUndefined();
    }

    // Without an explicit request, tick() does not automatically resend.
    await worker.tick([repo]);
    expect(routines).toHaveLength(0);
    expect(worker.all()).toHaveLength(1);
    expect(worker.all()[0].state).toBe("waiting");

    // Enqueuing an explicit Nueva revisión request dispatches a replacement batch once credentials/quota recover.
    expect(worker.requests.enqueue(request)).toBeTrue();
    await worker.tick([repo]);
    expect(routines).toHaveLength(1);
    const batches = worker.all();
    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatchObject({
      state: "awaiting",
      session: "cse_valid",
      isolatedFrom: held.id,
    });
    expect(batches[1].state).toBe("superseded");
  }
});
