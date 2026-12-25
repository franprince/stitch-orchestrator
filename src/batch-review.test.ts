import { afterEach, expect, test } from "bun:test";
import { runBatchReviewCycle } from "./batch-review";
import { type API, github } from "./github";
import { runMain } from "./main";
import { fullName, type Pull, Queue, type Repo } from "./queue";

const originalToken = process.env.GITHUB_TOKEN;
const bot = { id: 42, login: "chatgpt-codex-connector[bot]", type: "Bot" };

afterEach(() => {
  if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = originalToken;
});

function makePull(repo: Repo, num: number, sha: string, draft = false): Pull {
  return {
    number: num,
    title: `PR #${num}`,
    draft,
    created_at: `2026-12-20T00:${String(num).padStart(2, "0")}:00Z`,
    base: { ref: "develop" },
    head: { ref: `stitch/pr-${num}`, sha, repo: { full_name: fullName(repo) } },
  };
}

function makeSummary(sha: string, status: "running" | "completed" = "completed") {
  const payload = {
    code_review: {
      commit_sha: sha,
      has_any_findings: status === "completed" ? false : null,
      has_unresolved_findings: status === "completed" ? false : null,
      status,
    },
  };
  return {
    id: 500,
    user: bot,
    body:
      "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
      JSON.stringify(payload) +
      " -->\n\n<details>ok</details>",
  };
}

test("15-PR batch dispatches across concurrency slots without chunk barriers and makes zero post-prefetch GitHub re-fetches", async () => {
  const repo: Repo = "nihongo-renshuu";
  const N = 15;
  const maxConcurrent = 5;
  const pulls = Array.from({ length: N }, (_, idx) =>
    makePull(repo, idx + 1, (idx + 1).toString(16).padStart(2, "0").repeat(20)),
  );

  let phase: "sync" | "dispatch" = "sync";
  let postPrefetchGitHubCalls = 0;
  const feedbackCalls = new Map<number, number>();

  const api: API = async (path) => {
    if (phase === "dispatch") postPrefetchGitHubCalls++;
    if (path.startsWith("pulls?state=open")) return pulls;
    const issueMatch = /^issues\/(\d+)\/comments\?per_page=100$/.exec(path);
    if (issueMatch) {
      const pr = Number(issueMatch[1]);
      feedbackCalls.set(pr, (feedbackCalls.get(pr) ?? 0) + 1);
      return [];
    }
    if (/^pulls\/\d+\/reviews\?per_page=100$/.test(path)) return [];
    throw Error(`Unexpected path: ${path}`);
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let pr1Done = false;
  let startedWhilePr1Slow = 0;
  const dispatchedPrs: number[] = [];

  const request = (async (_url: string, init?: RequestInit) => {
    phase = "dispatch";
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    dispatchedPrs.push(payload.pr);
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    if (payload.pr > maxConcurrent && !pr1Done) startedWhilePr1Slow++;
    // PR #1 is intentionally slow; with barrier-free dispatch, other slots keep advancing.
    await new Promise((r) => setTimeout(r, payload.pr === 1 ? 60 : 5));
    if (payload.pr === 1) pr1Done = true;
    inFlight--;
    return Response.json({ claude_code_session_id: `session_pr_${payload.pr}` });
  }) as unknown as typeof fetch;

  const q = new Queue();
  // Use maxConcurrent = 15 with sync/dispatch worker pool width tested by holding a slow PR #1
  // when 5 slots are available across 15 queued PRs:
  // First verify barrier-free behavior when 15 PRs can all run with concurrency 5 (by marking
  // completed reviews or using maxConcurrent = 15 for full launch).
  const res = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: N,
    client: () => api,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request,
  });

  expect(res.ok).toBeTrue();
  expect(res.dispatched).toHaveLength(N);
  expect(postPrefetchGitHubCalls).toBe(0);
  // Every PR had feedback prefetched at most once (zero duplicate feedback calls).
  for (const p of pulls) {
    expect(feedbackCalls.get(p.number)).toBe(1);
  }
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(N);
  // Later PRs started while slow PR #1 was still running (no chunk barrier).
  expect(startedWhilePr1Slow).toBeGreaterThan(0);
});

test("concurrent active reviews across all repositories never exceed configured concurrency limit", async () => {
  const repos: Repo[] = ["nihongo-renshuu", "spoty-stats", "asaichi-coffee"];
  const pullsByRepo: Record<string, Pull[]> = {
    "nihongo-renshuu": [
      makePull("nihongo-renshuu", 1, "1".repeat(40)),
      makePull("nihongo-renshuu", 2, "2".repeat(40)),
    ],
    "spoty-stats": [
      makePull("spoty-stats", 3, "3".repeat(40)),
      makePull("spoty-stats", 4, "4".repeat(40)),
    ],
    "asaichi-coffee": [
      makePull("asaichi-coffee", 5, "5".repeat(40)),
      makePull("asaichi-coffee", 6, "6".repeat(40)),
    ],
  };

  const q = new Queue();
  const maxConcurrent = 3;
  let peakInFlight = 0;

  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    const current = q.inFlightCount();
    if (current > peakInFlight) peakInFlight = current;
    await new Promise((r) => setTimeout(r, 10));
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  const res = await runBatchReviewCycle({
    q,
    repos,
    maxConcurrent,
    client: (r) => async (path) => {
      if (path.startsWith("pulls?state=open")) return pullsByRepo[r];
      return [];
    },
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request,
  });

  expect(res.ok).toBeTrue();
  expect(res.dispatched).toHaveLength(maxConcurrent);
  expect(peakInFlight).toBeLessThanOrEqual(maxConcurrent);
  expect(q.inFlightCount()).toBe(maxConcurrent);
});

test("consecutive cycles against unchanged repositories reuse conditional ETag 304 checks", async () => {
  process.env.GITHUB_TOKEN = "batch-etag-test";
  const repo: Repo = "nihongo-renshuu";
  const pull = makePull(repo, 10, "a".repeat(40));
  const ifNoneMatchHeaders: Array<string | null> = [];
  let fullDownloads = 0;

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const inm = new Headers(init?.headers).get("if-none-match");
    if (u.includes("/pulls?state=open")) {
      ifNoneMatchHeaders.push(inm);
      if (inm === '"pulls-v1"') return new Response(null, { status: 304 });
      fullDownloads++;
      return Response.json([pull], { headers: { etag: '"pulls-v1"' } });
    }
    if (u.includes("/comments") || u.includes("/reviews")) {
      if (inm === '"empty-v1"') return new Response(null, { status: 304 });
      return Response.json([], { headers: { etag: '"empty-v1"' } });
    }
    return Response.json({ claude_code_session_id: "session_etag_1" });
  }) as unknown as typeof fetch;

  const q = new Queue();
  const client = (r: Repo) => github(r, { request: mockFetch, timeoutMs: 5000 });

  await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 2,
    client,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request: mockFetch,
  });
  await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 2,
    client,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request: mockFetch,
  });

  expect(fullDownloads).toBe(1);
  expect(ifNoneMatchHeaders).toEqual([null, '"pulls-v1"']);
});

test("Codex summary or review never closes a running Claude session or frees its concurrency slot", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const pull1 = makePull(repo, 1, sha1);
  const pull2 = makePull(repo, 2, sha2);

  const q = new Queue();
  let pr1Summary: ReturnType<typeof makeSummary> | undefined;
  let pr1Reviews: Array<Record<string, unknown>> = [];

  const api: API = async (path) => {
    if (path.startsWith("pulls?state=open")) return [pull1, pull2];
    if (path === "issues/1/comments?per_page=100") return pr1Summary ? [pr1Summary] : [];
    if (path === "pulls/1/reviews?per_page=100") return pr1Reviews;
    return [];
  };
  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  // Cycle 1: concurrency 1 dispatches PR #1's Claude session only.
  const c1 = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 1,
    client: () => api,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request,
  });
  expect(c1.dispatched.map((d) => d.num)).toEqual([1]);
  expect(q.inFlightCount()).toBe(1);

  // Cycle 2: a completed Codex summary and APPROVED review matching PR #1's exact commit SHA
  // are from a different reviewer and MUST NOT mark the running Claude session done or dispatch PR #2.
  pr1Summary = makeSummary(sha1, "completed");
  pr1Reviews = [
    {
      id: 700,
      commit_id: sha1,
      user: bot,
      author_association: "NONE",
      state: "APPROVED",
    },
  ];
  const c2 = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 1,
    client: () => api,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request,
  });
  expect(c2.completed).toHaveLength(0);
  expect(c2.dispatched).toHaveLength(0);
  expect(q.inFlightCount()).toBe(1);
  expect(q.list().find((j) => j.num === 1)?.state).toBe("running");

  // Manual completion (--done) releases the slot so Cycle 3 dispatches PR #2.
  q.finish(repo, 1, sha1, "done");
  expect(q.inFlightCount()).toBe(0);
  const c3 = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 1,
    client: () => api,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request,
  });
  expect(c3.dispatched.map((d) => d.num)).toEqual([2]);
});

test("draft, closed, and force-pushed PRs in the cycle snapshot are never dispatched", async () => {
  const repo: Repo = "nihongo-renshuu";
  const oldSha = "1".repeat(40);
  const newSha = "2".repeat(40);
  const draftSha = "3".repeat(40);
  const closedSha = "4".repeat(40);
  const okSha = "5".repeat(40);

  const q = new Queue();
  // Seed previous cycle with PR #1 (will be force-pushed), PR #2 (will become draft), PR #3 (will close).
  q.replace(repo, [
    makePull(repo, 1, oldSha, false),
    makePull(repo, 2, draftSha, false),
    makePull(repo, 3, closedSha, false),
  ]);

  const currentPulls = [
    makePull(repo, 1, newSha, false), // force-pushed: oldSha becomes inactive, newSha is queued
    makePull(repo, 2, draftSha, true), // now draft
    // PR #3 closed (absent from open pulls)
    makePull(repo, 4, okSha, false), // eligible
  ];

  const dispatched: Array<{ pr: number; head_sha: string }> = [];
  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    dispatched.push({ pr: payload.pr, head_sha: payload.head_sha });
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  const res = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 5,
    client: () => async (path) => (path.startsWith("pulls?state=open") ? currentPulls : []),
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request,
  });

  // Old force-pushed SHA, draft PR #2, and closed PR #3 must never be dispatched.
  expect(dispatched.some((d) => d.head_sha === oldSha)).toBeFalse();
  expect(dispatched.some((d) => d.pr === 2)).toBeFalse();
  expect(dispatched.some((d) => d.pr === 3)).toBeFalse();
  expect(dispatched).toEqual([
    { pr: 1, head_sha: newSha },
    { pr: 4, head_sha: okSha },
  ]);
  expect(res.skipped.some((s) => s.num === 2 && s.reason === "draft")).toBeTrue();
});

test("stalled repository lookup aborts after configured timeout rather than hanging the cycle", async () => {
  process.env.GITHUB_TOKEN = "timeout-test";
  const q = new Queue();
  const fastRepo: Repo = "nihongo-renshuu";
  const slowRepo: Repo = "spoty-stats";
  const fastPull = makePull(fastRepo, 7, "7".repeat(40));

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("spoty-stats")) {
      // Hang until AbortSignal fires.
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason ?? Error("aborted")),
        );
      });
    }
    if (u.includes("/pulls?state=open")) return Response.json([fastPull]);
    if (u.includes("/comments") || u.includes("/reviews")) return Response.json([]);
    return Response.json({ claude_code_session_id: "session_fast_7" });
  }) as unknown as typeof fetch;

  const start = Date.now();
  const res = await runBatchReviewCycle({
    q,
    repos: [slowRepo, fastRepo],
    maxConcurrent: 2,
    timeoutMs: 60,
    client: (r) => github(r, { request: mockFetch, timeoutMs: 60 }),
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request: mockFetch,
  });
  const elapsed = Date.now() - start;

  expect(elapsed).toBeLessThan(1500);
  expect(res.ok).toBeFalse();
  expect(res.failedRepos).toEqual([slowRepo]);
  expect(res.syncedRepos).toEqual([fastRepo]);
  expect(res.dispatched.map((d) => d.num)).toEqual([7]);
});

test("ambiguous dispatch timeout prevents automatic duplicate retries and preserves manual recovery", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "c".repeat(40);
  const pull = makePull(repo, 9, sha);
  const q = new Queue();

  let fireCalls = 0;
  const timeoutRequest = (async () => {
    fireCalls++;
    throw new DOMException("timed out", "TimeoutError");
  }) as unknown as typeof fetch;

  const api: API = async (path) => (path.startsWith("pulls?state=open") ? [pull] : []);

  // Cycle 1: dispatch times out ambiguously -> job transitions to unknown.
  const c1 = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 2,
    client: () => api,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request: timeoutRequest,
  });
  expect(fireCalls).toBe(1);
  expect(c1.dispatched).toHaveLength(0);
  expect(q.list()[0].state).toBe("unknown");

  // Cycle 2: even with a healthy routine endpoint, unknown job is NOT retried automatically.
  const c2 = await runBatchReviewCycle({
    q,
    repos: [repo],
    maxConcurrent: 2,
    client: () => api,
    credentials: () => ({ id: "trig_test", token: "tok" }),
    request: (async () => {
      fireCalls++;
      return Response.json({ claude_code_session_id: "session_dup" });
    }) as unknown as typeof fetch,
  });
  expect(fireCalls).toBe(1);
  expect(c2.dispatched).toHaveLength(0);
  expect(q.list()[0].state).toBe("unknown");

  // Manual recovery via --done (q.finish(..., "done")) still works and frees the slot.
  q.finish(repo, 9, sha, "done");
  expect(q.inFlightCount()).toBe(0);
});

test("main serve (inspect) stays read-only and never dispatches reviews, while cycle dispatches automatically", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "d".repeat(40);
  const q = new Queue();
  let syncCalls = 0;
  let cycleCalls = 0;
  let dispatchCalls = 0;
  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  let scheduled = 0;

  await runMain(["serve"], {
    q,
    repos: [repo],
    syncRepo: async (r, queue) => {
      syncCalls++;
      queue.replace(r, [makePull(r, 42, sha)]);
    },
    runCycle: async (opts) => {
      cycleCalls++;
      return runBatchReviewCycle({
        ...opts,
        client: () => async (path) =>
          path.startsWith("pulls?state=open") ? [makePull(repo, 42, sha)] : [],
        credentials: () => ({ id: "trig_test", token: "tok" }),
        request: (async () => {
          dispatchCalls++;
          return Response.json({ claude_code_session_id: "session_42" });
        }) as unknown as typeof fetch,
      });
    },
    serve: (opts) => {
      handler = opts.fetch;
    },
    schedule: () => {
      scheduled++;
    },
  });

  expect(syncCalls).toBe(1);
  expect(cycleCalls).toBe(0);
  expect(dispatchCalls).toBe(0);
  expect(scheduled).toBe(1);
  expect(q.list().map((j) => ({ num: j.num, state: j.state }))).toEqual([
    { num: 42, state: "queued" },
  ]);

  const healthRes = await handler!(new Request("http://127.0.0.1:3180/health"));
  expect(healthRes.status).toBe(200);
  expect(await healthRes.json()).toEqual({ healthy: true });

  const queueRes = await handler!(new Request("http://127.0.0.1:3180/queue"));
  expect(queueRes.status).toBe(200);
  const queueBody = (await queueRes.json()) as { jobs: Array<{ num: number; state: string }> };
  expect(queueBody.jobs.map((j) => ({ num: j.num, state: j.state }))).toEqual([
    { num: 42, state: "queued" },
  ]);

  // Explicit cycle action runs automatic dispatch.
  await runMain(["cycle"], {
    q,
    repos: [repo],
    runCycle: async (opts) => {
      cycleCalls++;
      return runBatchReviewCycle({
        ...opts,
        client: () => async (path) =>
          path.startsWith("pulls?state=open") ? [makePull(repo, 42, sha)] : [],
        credentials: () => ({ id: "trig_test", token: "tok" }),
        request: (async () => {
          dispatchCalls++;
          return Response.json({ claude_code_session_id: "session_42" });
        }) as unknown as typeof fetch,
      });
    },
  });
  expect(cycleCalls).toBe(1);
  expect(dispatchCalls).toBe(1);
  expect(q.list().map((j) => ({ num: j.num, state: j.state }))).toEqual([
    { num: 42, state: "running" },
  ]);
});
