import { afterEach, expect, spyOn, test } from "bun:test";
import { runBatchReviewCycle } from "./batch-review";
import type { API } from "./github";
import { runMain } from "./main";
import { fullName, type Pull, Queue, type Repo, targets } from "./queue";
import { ReviewControls } from "./quota";
import { Worker } from "./worker";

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

async function withRoutineEnv<T>(repos: readonly Repo[], fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const repo of repos) {
    const prefix = `${repo.toUpperCase().replaceAll("-", "_")}_ROUTINE_`;
    for (const suffix of ["ID", "TOKEN"] as const) {
      const key = prefix + suffix;
      if (!saved.has(key)) saved.set(key, process.env[key]);
      process.env[key] = suffix === "ID" ? "trig_test" : "tok";
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withRoutineFetch<T>(
  repos: readonly Repo[],
  handler: typeof fetch,
  fn: () => Promise<T>,
): Promise<T> {
  return withRoutineEnv(repos, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(handler);
    try {
      return await fn();
    } finally {
      fetchSpy.mockRestore();
    }
  });
}

async function withCycleFetch<T>(
  repos: readonly Repo[],
  githubApi: (repo: Repo) => API,
  routineHandler: typeof fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const prevGithubToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "batch-test-tok";
  const prefixByRepo = new Map<string, Repo>(
    repos.map((r) => [`https://api.github.com/repos/${fullName(r)}/`, r]),
  );
  const combinedFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    for (const [prefix, repo] of prefixByRepo) {
      if (href.startsWith(prefix)) {
        const path = href.slice(prefix.length);
        const data = await githubApi(repo)(path, init?.method ?? "GET");
        return Response.json(data);
      }
    }
    return routineHandler(url, init);
  }) as unknown as typeof fetch;
  try {
    return await withRoutineFetch(repos, combinedFetch, fn);
  } finally {
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
  }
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
  let peakQueueInFlight = 0;
  let pr1Done = false;
  let startedWhilePr1Pending = 0;
  const dispatchedPrs: number[] = [];
  let releasePr1!: () => void;
  const pr1Gate = new Promise<void>((resolve) => {
    releasePr1 = resolve;
  });

  const q = new Queue();
  const origFinish = q.finish.bind(q);
  q.finish = (r, num, sha, state, session = null) => {
    origFinish(r, num, sha, state, session);
    // Simulate completed reviews for fast PRs (> 1) freeing their concurrency slot
    // while PR #1's initial dispatch is still pending.
    if (state === "running" && num > 1) {
      origFinish(r, num, sha, "done");
    }
  };

  const request = (async (_url: string, init?: RequestInit) => {
    phase = "dispatch";
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    dispatchedPrs.push(payload.pr);
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const queueInFlight = q.inFlightCount();
    if (queueInFlight > peakQueueInFlight) peakQueueInFlight = queueInFlight;
    if (payload.pr > maxConcurrent && !pr1Done) {
      startedWhilePr1Pending++;
    }
    if (dispatchedPrs.length === N) {
      releasePr1();
    }
    if (payload.pr === 1) {
      // Keep PR #1 pending while the remaining slots advance through the queue,
      // with a short fallback timeout so a chunk-barrier regression fails the assertion
      // instead of hanging the test.
      await Promise.race([pr1Gate, new Promise((r) => setTimeout(r, 150))]);
      pr1Done = true;
    } else {
      await new Promise((r) => setTimeout(r, 5));
    }
    inFlight--;
    return Response.json({ claude_code_session_id: `session_pr_${payload.pr}` });
  }) as unknown as typeof fetch;

  const res = await withCycleFetch(
    [repo],
    () => api,
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent,
      }),
  );

  expect(res.ok).toBeTrue();
  // Later PRs (> maxConcurrent) started while PR #1 was still pending (no chunk barrier).
  expect(startedWhilePr1Pending).toBeGreaterThan(0);
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(maxConcurrent);
  expect(peakQueueInFlight).toBeLessThanOrEqual(maxConcurrent);
  expect(res.dispatched).toHaveLength(N);
  expect(postPrefetchGitHubCalls).toBe(0);
  // Every PR had feedback prefetched at most once (zero duplicate feedback calls).
  for (const p of pulls) {
    expect(feedbackCalls.get(p.number)).toBe(1);
  }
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

  const res = await withCycleFetch(
    repos,
    (r) => async (path) => {
      if (path.startsWith("pulls?state=open")) return pullsByRepo[r];
      return [];
    },
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos,
        maxConcurrent,
      }),
  );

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
  await withRoutineFetch([repo], mockFetch, async () => {
    await runBatchReviewCycle({
      q,
      repos: [repo],
      maxConcurrent: 2,
      timeoutMs: 5000,
    });
    await runBatchReviewCycle({
      q,
      repos: [repo],
      maxConcurrent: 2,
      timeoutMs: 5000,
    });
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

  await withCycleFetch(
    [repo],
    () => api,
    request,
    async () => {
      // Cycle 1: concurrency 1 dispatches PR #1's Claude session only.
      const c1 = await runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 1,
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
      });
      expect(c3.dispatched.map((d) => d.num)).toEqual([2]);
    },
  );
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

  const res = await withCycleFetch(
    [repo],
    () => async (path) => (path.startsWith("pulls?state=open") ? currentPulls : []),
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 5,
      }),
  );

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
  const res = await withRoutineFetch([slowRepo, fastRepo], mockFetch, () =>
    runBatchReviewCycle({
      q,
      repos: [slowRepo, fastRepo],
      maxConcurrent: 2,
      timeoutMs: 60,
    }),
  );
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
  const c1 = await withCycleFetch(
    [repo],
    () => api,
    timeoutRequest,
    () =>
      runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
      }),
  );
  expect(fireCalls).toBe(1);
  expect(c1.dispatched).toHaveLength(0);
  expect(q.list()[0].state).toBe("unknown");

  // Cycle 2: even with a healthy routine endpoint, unknown job is NOT retried automatically.
  const c2 = await withCycleFetch(
    [repo],
    () => api,
    (async () => {
      fireCalls++;
      return Response.json({ claude_code_session_id: "session_dup" });
    }) as unknown as typeof fetch,
    () =>
      runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
      }),
  );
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
  const prevGithubToken = process.env.GITHUB_TOKEN;
  let syncCalls = 0;
  let cycleCalls = 0;
  let dispatchCalls = 0;
  let handler: ((req: Request) => Response | Promise<Response>) | undefined;
  let scheduled = 0;

  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
  ) => {
    const href = String(url);
    if (href.startsWith("https://api.github.com/") && href.includes("pulls?state=open")) {
      syncCalls++;
      return Response.json([makePull(repo, 42, sha)]);
    }
    throw Error("Unexpected URL: " + href);
  }) as unknown as typeof fetch);

  try {
    process.env.GITHUB_TOKEN = "proc-gh-serve-test";
    await runMain(["serve"], {
      q,
      repos: [repo],
      runCycle: async (opts) => {
        cycleCalls++;
        return withCycleFetch(
          [repo],
          () => async (path) =>
            path.startsWith("pulls?state=open") ? [makePull(repo, 42, sha)] : [],
          (async () => {
            dispatchCalls++;
            return Response.json({ claude_code_session_id: "session_42" });
          }) as unknown as typeof fetch,
          () => runBatchReviewCycle(opts),
        );
      },
      serve: (opts) => {
        handler = opts.fetch;
      },
      schedule: () => {
        scheduled++;
      },
    });
  } finally {
    fetchSpy.mockRestore();
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
  }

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
      return withCycleFetch(
        [repo],
        () => async (path) =>
          path.startsWith("pulls?state=open") ? [makePull(repo, 42, sha)] : [],
        (async () => {
          dispatchCalls++;
          return Response.json({ claude_code_session_id: "session_42" });
        }) as unknown as typeof fetch,
        () => runBatchReviewCycle(opts),
      );
    },
  });
  expect(cycleCalls).toBe(1);
  expect(dispatchCalls).toBe(1);
  expect(q.list().map((j) => ({ num: j.num, state: j.state }))).toEqual([
    { num: 42, state: "running" },
  ]);
});

test("paused project, global pause, and mid-cycle pause never receive Claude dispatches", async () => {
  const pausedRepo: Repo = "nihongo-renshuu";
  const activeRepo: Repo = "spoty-stats";
  const repos: Repo[] = [pausedRepo, activeRepo];
  const pullsByRepo: Record<string, Pull[]> = {
    [pausedRepo]: [makePull(pausedRepo, 1, "1".repeat(40))],
    [activeRepo]: [
      makePull(activeRepo, 2, "2".repeat(40)),
      makePull(activeRepo, 3, "3".repeat(40)),
    ],
  };

  const q = new Queue();
  const controls = new ReviewControls(q.db);
  expect(
    controls.change(new URLSearchParams(`revision=0&action=stop&scope=${pausedRepo}`), repos),
  ).toBe("stop");

  const dispatched: Array<{ repo: string; pr: number }> = [];
  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    dispatched.push({ repo: payload.repository, pr: payload.pr });
    // Pause activeRepo mid-cycle while PR #2 is dispatching so PR #3 must not be sent.
    if (payload.pr === 2) {
      controls.change(
        new URLSearchParams(`revision=${controls.read().revision}&action=stop&scope=${activeRepo}`),
        repos,
      );
    }
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  const res = await withCycleFetch(
    repos,
    (r) => async (path) => (path.startsWith("pulls?state=open") ? pullsByRepo[r] : []),
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos,
        maxConcurrent: 1,
      }),
  );

  expect(res.ok).toBeTrue();
  expect(dispatched).toEqual([{ repo: fullName(activeRepo), pr: 2 }]);
  expect(res.dispatched.map((d) => ({ repo: d.repo, num: d.num }))).toEqual([
    { repo: activeRepo, num: 2 },
  ]);
  expect(
    res.skipped.some((s) => s.repo === pausedRepo && s.num === 1 && s.reason === "paused"),
  ).toBeTrue();
  expect(
    res.skipped.some((s) => s.repo === activeRepo && s.num === 3 && s.reason === "paused"),
  ).toBeTrue();

  // Global pause blocks all repos even after per-repo stops are lifted.
  controls.change(
    new URLSearchParams(`revision=${controls.read().revision}&action=start&scope=${pausedRepo}`),
    repos,
  );
  controls.change(
    new URLSearchParams(`revision=${controls.read().revision}&action=start&scope=${activeRepo}`),
    repos,
  );
  controls.change(new URLSearchParams(`revision=${controls.read().revision}&action=pause`), repos);

  dispatched.length = 0;
  const resGlobal = await withCycleFetch(
    repos,
    (r) => async (path) => (path.startsWith("pulls?state=open") ? pullsByRepo[r] : []),
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos,
        maxConcurrent: 3,
      }),
  );

  expect(dispatched).toHaveLength(0);
  expect(resGlobal.dispatched).toHaveLength(0);
  expect(resGlobal.skipped.every((s) => s.reason === "paused")).toBeTrue();
  expect(resGlobal.skipped.length).toBeGreaterThanOrEqual(2);
});

test("projects without remaining daily quota (per-repo cap, global limit, or in-cycle consumption) never receive Claude dispatches", async () => {
  const cappedRepo: Repo = "nihongo-renshuu";
  const otherRepo: Repo = "spoty-stats";
  const repos: Repo[] = [cappedRepo, otherRepo];
  const now = Date.now();

  const q = new Queue();
  const controls = new ReviewControls(q.db);
  q.db.run("CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");

  // Configure global limit=2 and per-repo cap=1 for cappedRepo; seed 1 recent worker batch for cappedRepo.
  expect(
    controls.change(
      new URLSearchParams(`revision=0&action=save&limit=2&cap.${cappedRepo}=1`),
      repos,
    ),
  ).toBe("save");
  q.db.run("INSERT INTO batches VALUES(?, ?)", [
    "b-recent-1",
    JSON.stringify({ id: "b-recent-1", repo: cappedRepo, started: now - 60_000 }),
  ]);

  const pullsByRepo: Record<string, Pull[]> = {
    [cappedRepo]: [makePull(cappedRepo, 10, "a".repeat(40))],
    [otherRepo]: [makePull(otherRepo, 20, "b".repeat(40)), makePull(otherRepo, 21, "c".repeat(40))],
  };

  const dispatched: Array<{ repo: string; pr: number }> = [];
  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    dispatched.push({ repo: payload.repository, pr: payload.pr });
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  const res = await withCycleFetch(
    repos,
    (r) => async (path) => (path.startsWith("pulls?state=open") ? pullsByRepo[r] : []),
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos,
        maxConcurrent: 5,
      }),
  );

  expect(res.ok).toBeTrue();
  // cappedRepo already used 1/1 cap -> 0 dispatches; otherRepo gets the 1 remaining global slot (2 total), PR #21 skipped by quota.
  expect(dispatched).toEqual([{ repo: fullName(otherRepo), pr: 20 }]);
  expect(res.dispatched.map((d) => ({ repo: d.repo, num: d.num }))).toEqual([
    { repo: otherRepo, num: 20 },
  ]);
  expect(
    res.skipped.some((s) => s.repo === cappedRepo && s.num === 10 && s.reason === "quota"),
  ).toBeTrue();
  expect(
    res.skipped.some((s) => s.repo === otherRepo && s.num === 21 && s.reason === "quota"),
  ).toBeTrue();
});

test("daily quota persists in SQLite across cycles after closing completed or ambiguous dispatches until 24h elapse", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const t0 = 1_800_000_000_000;

  const q = new Queue();
  const controls = new ReviewControls(q.db);
  expect(controls.change(new URLSearchParams("revision=0&action=save&limit=1"), [repo])).toBe(
    "save",
  );

  const pulls = [makePull(repo, 1, sha1), makePull(repo, 2, sha2)];
  const api: API = async (path) => (path.startsWith("pulls?state=open") ? pulls : []);

  const dispatched: number[] = [];
  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    dispatched.push(payload.pr);
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  await withCycleFetch(
    [repo],
    () => api,
    request,
    async () => {
      // Cycle 1: limit=1 dispatches PR #1 only.
      const c1 = await runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0,
      });
      expect(c1.dispatched.map((d) => d.num)).toEqual([1]);
      expect(dispatched).toEqual([1]);

      // Close PR #1 as done so no jobs remain in flight.
      q.finish(repo, 1, sha1, "done");
      expect(q.inFlightCount()).toBe(0);

      // Cycle 2 within 24h: PR #2 is queued, but the closed dispatch from Cycle 1 still consumes the daily limit of 1.
      const c2 = await runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0 + 60_000,
      });
      expect(c2.dispatched).toHaveLength(0);
      expect(dispatched).toEqual([1]);
      expect(
        c2.skipped.some((s) => s.repo === repo && s.num === 2 && s.reason === "quota"),
      ).toBeTrue();

      // After 24h elapse, the rolling window expires and PR #2 can be dispatched.
      const c3 = await runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0 + 86_400_000,
      });
      expect(c3.dispatched.map((d) => d.num)).toEqual([2]);
      expect(dispatched).toEqual([1, 2]);
    },
  );

  // Ambiguous dispatch timeout also persists its timestamp across cycles even after manual --done recovery.
  const qAmb = new Queue();
  const controlsAmb = new ReviewControls(qAmb.db);
  expect(controlsAmb.change(new URLSearchParams("revision=0&action=save&limit=1"), [repo])).toBe(
    "save",
  );
  let ambCalls = 0;
  const cAmb1 = await withCycleFetch(
    [repo],
    () => api,
    (async () => {
      ambCalls++;
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch,
    () =>
      runBatchReviewCycle({
        q: qAmb,
        repos: [repo],
        maxConcurrent: 1,
        now: () => t0,
      }),
  );
  expect(ambCalls).toBe(1);
  expect(cAmb1.dispatched).toHaveLength(0);
  expect(qAmb.list().find((j) => j.num === 1)?.state).toBe("unknown");

  qAmb.finish(repo, 1, sha1, "done");
  expect(qAmb.inFlightCount()).toBe(0);

  const cAmb2 = await withCycleFetch(
    [repo],
    () => api,
    (async () => {
      ambCalls++;
      return Response.json({ claude_code_session_id: "session_should_not_run" });
    }) as unknown as typeof fetch,
    () =>
      runBatchReviewCycle({
        q: qAmb,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0 + 60_000,
      }),
  );
  expect(ambCalls).toBe(1);
  expect(cAmb2.dispatched).toHaveLength(0);
  expect(
    cAmb2.skipped.some((s) => s.repo === repo && s.num === 2 && s.reason === "quota"),
  ).toBeTrue();
});

test("Worker.budget() counts SQLite batch-review dispatches for 24h even after closing the review and releases after 24h", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha1 = "1".repeat(40);
  const t0 = Date.now();

  // Tolerates databases where batch_review_dispatches table has not been created yet.
  const freshQueue = new Queue();
  const freshWorker = new Worker(freshQueue);
  expect(
    freshWorker.controls.change(new URLSearchParams("revision=0&action=save&limit=1"), [repo]),
  ).toBe("save");
  const freshBudget = freshWorker.budget([repo]);
  expect(freshBudget.used).toBe(0);
  expect(freshBudget.remaining).toBe(1);
  expect(freshBudget.order).toEqual([repo]);

  // Dispatch via cycle with limit=1, close the review, and verify Worker.budget() drops to 0 within 24h.
  const q = new Queue();
  const worker = new Worker(q);
  expect(
    worker.controls.change(new URLSearchParams("revision=0&action=save&limit=1"), [repo]),
  ).toBe("save");

  const pulls = [makePull(repo, 1, sha1)];
  const api: API = async (path) => (path.startsWith("pulls?state=open") ? pulls : []);
  const request = (async () =>
    Response.json({ claude_code_session_id: "session_worker_quota_1" })) as unknown as typeof fetch;

  const cycle = await withCycleFetch(
    [repo],
    () => api,
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 1,
        now: () => t0,
      }),
  );
  expect(cycle.dispatched.map((d) => d.num)).toEqual([1]);

  q.finish(repo, 1, sha1, "done");
  expect(q.inFlightCount()).toBe(0);

  const within24h = worker.budget([repo]);
  expect(within24h.used).toBe(1);
  expect(within24h.remaining).toBe(0);
  expect(within24h.order).toEqual([]);

  // After 24 hours elapse, the worker budget is released again.
  const after24h = worker.budget([repo], undefined, t0 + 86_400_000);
  expect(after24h.used).toBe(0);
  expect(after24h.remaining).toBe(1);
  expect(after24h.order).toEqual([repo]);
});

test("concurrent cycles attempting to dispatch the same PR preserve the winning quota record after review completion", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const sha3 = "3".repeat(40);
  const t0 = 1_800_000_000_000;

  const q = new Queue();
  const worker = new Worker(q);
  expect(
    worker.controls.change(new URLSearchParams("revision=0&action=save&limit=2"), [repo]),
  ).toBe("save");

  let openPulls = [makePull(repo, 1, sha1)];
  let prefetchReadyCount = 0;
  let releasePrefetchBarrier!: () => void;
  const prefetchBarrier = new Promise<void>((resolve) => {
    releasePrefetchBarrier = resolve;
  });

  // Synchronize both cycles so both prefetch PR #1 while it is still queued, then race to dispatch it.
  const api: API = async (path) => {
    if (path.startsWith("pulls?state=open")) return openPulls;
    if (path === "issues/1/comments?per_page=100") {
      prefetchReadyCount++;
      if (prefetchReadyCount === 2) releasePrefetchBarrier();
      await prefetchBarrier;
    }
    return [];
  };

  let fireCalls = 0;
  let releaseFirstFire!: () => void;
  const firstFireDone = new Promise<void>((resolve) => {
    releaseFirstFire = resolve;
  });
  let firstFireStarted!: () => void;
  const waitForFirstFire = new Promise<void>((resolve) => {
    firstFireStarted = resolve;
  });

  const request = (async (_url: string, init?: RequestInit) => {
    fireCalls++;
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    if (payload.pr === 1) {
      firstFireStarted();
      await firstFireDone;
    }
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  await withCycleFetch(
    [repo],
    () => api,
    request,
    async () => {
      const cycle1Promise = runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0,
      });

      const cycle2Promise = runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0 + 1000,
      });

      // Wait until the winning cycle has claimed PR #1 and is in-flight, give the losing cycle a tick
      // to attempt its competing claim, then let the winning dispatch finish.
      await waitForFirstFire;
      await new Promise((r) => setTimeout(r, 20));
      releaseFirstFire();

      const [c1, c2] = await Promise.all([cycle1Promise, cycle2Promise]);

      expect(fireCalls).toBe(1);
      expect(c1.dispatched.length + c2.dispatched.length).toBe(1);
      expect(c1.errors).toHaveLength(0);
      expect(c2.errors).toHaveLength(0);

      // Finish PR #1 so no jobs remain in flight.
      q.finish(repo, 1, sha1, "done");
      expect(q.inFlightCount()).toBe(0);

      // The completed review from the winning cycle must still consume 1 of the 2 daily quota slots.
      const budgetWithin24h = worker.budget([repo], undefined, t0 + 60_000);
      expect(budgetWithin24h.used).toBe(1);
      expect(budgetWithin24h.remaining).toBe(1);

      // A follow-up cycle within 24h with PR #2 and PR #3 queued must only dispatch PR #2 and skip PR #3 by quota.
      openPulls = [makePull(repo, 1, sha1), makePull(repo, 2, sha2), makePull(repo, 3, sha3)];
      const c3 = await runBatchReviewCycle({
        q,
        repos: [repo],
        maxConcurrent: 2,
        now: () => t0 + 60_000,
      });

      expect(c3.dispatched.map((d) => d.num)).toEqual([2]);
      expect(
        c3.skipped.some((s) => s.repo === repo && s.num === 3 && s.reason === "quota"),
      ).toBeTrue();
    },
  );
});

test("failed dispatch or feedback lookup marks cycle failed and sets non-zero exit code", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "e".repeat(40);
  const pull = makePull(repo, 55, sha);
  const prevExitCode = process.exitCode;
  const origConsoleError = console.error;
  const loggedErrors: unknown[][] = [];
  const getExitCode = () => process.exitCode;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    // 1. Failed dispatch produces ok: false, records the error, and causes CLI cycle to exit non-zero.
    const qDispatch = new Queue();
    process.exitCode = 0;
    let cycleResult: Awaited<ReturnType<typeof runBatchReviewCycle>> | undefined;
    await runMain(["cycle"], {
      q: qDispatch,
      repos: [repo],
      runCycle: async (opts) => {
        cycleResult = await withCycleFetch(
          [repo],
          () => async (path) => (path.startsWith("pulls?state=open") ? [pull] : []),
          (async () => new Response("upstream error", { status: 500 })) as unknown as typeof fetch,
          () => runBatchReviewCycle(opts),
        );
        return cycleResult;
      },
    });
    expect(cycleResult?.failedRepos).toEqual([]);
    expect(cycleResult?.dispatched).toHaveLength(0);
    expect(cycleResult?.errors).toHaveLength(1);
    expect(cycleResult?.ok).toBeFalse();
    expect(getExitCode()).toBe(1);
    expect(loggedErrors.length).toBeGreaterThan(0);

    // 2. Failed feedback lookup also produces ok: false and sets non-zero exit code.
    const qFeedback = new Queue();
    process.exitCode = 0;
    let feedbackResult: Awaited<ReturnType<typeof runBatchReviewCycle>> | undefined;
    await runMain(["cycle"], {
      q: qFeedback,
      repos: [repo],
      runCycle: async (opts) => {
        feedbackResult = await withCycleFetch(
          [repo],
          () => async (path) => {
            if (path.startsWith("pulls?state=open")) return [pull];
            throw Error("feedback API unavailable");
          },
          (async () =>
            Response.json({ claude_code_session_id: "should_not_run" })) as unknown as typeof fetch,
          () => runBatchReviewCycle(opts),
        );
        return feedbackResult;
      },
    });
    expect(feedbackResult?.failedRepos).toEqual([]);
    expect(feedbackResult?.dispatched).toHaveLength(0);
    expect(feedbackResult?.errors).toHaveLength(1);
    expect(feedbackResult?.ok).toBeFalse();
    expect(getExitCode()).toBe(1);
  } finally {
    console.error = origConsoleError;
    process.exitCode = prevExitCode ?? 0;
  }
});

test("manual review --fire preserves single-active-review limit and rejects a second dispatch while the first is active", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const q = new Queue();
  const prevGithubToken = process.env.GITHUB_TOKEN;
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
  let fetchCalls = 0;
  const routineFetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    if (href.startsWith("https://api.github.com/")) {
      return Response.json(
        href.includes("pulls?state=open")
          ? [makePull(repo, 10, sha1), makePull(repo, 11, sha2)]
          : [],
      );
    }
    fetchCalls++;
    routineFetchCalls.push({ url: href, auth: headers.Authorization });
    return Response.json({ claude_code_session_id: `session_manual_${fetchCalls}` });
  }) as unknown as typeof fetch);

  const baseDeps = {
    q,
    repos: [repo],
  };

  try {
    process.env.GITHUB_TOKEN = "proc-gh-manual-limit";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_manual";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_manual";

    // First manual dispatch succeeds and marks PR #10 running.
    await runMain(["review", repo, "10", sha1, "--fire"], baseDeps);
    expect(fetchCalls).toBe(1);
    expect(routineFetchCalls).toEqual([
      {
        url: "https://api.anthropic.com/v1/claude_code/routines/trig_manual/fire",
        auth: "Bearer tok_manual",
      },
    ]);
    expect(q.inFlightCount()).toBe(1);
    expect(q.list().map((j) => ({ num: j.num, state: j.state }))).toEqual([
      { num: 10, state: "running" },
      { num: 11, state: "queued" },
    ]);

    // Second manual dispatch must be rejected while PR #10 is still active (default env).
    await expect(runMain(["review", repo, "11", sha2, "--fire"], baseDeps)).rejects.toThrow(
      "Busy, draft, stale or already dispatched",
    );
    expect(fetchCalls).toBe(1);
    expect(q.inFlightCount()).toBe(1);

    // Even when REVIEW_CONCURRENCY is configured > 1 for cycles, manual --fire stays capped at 1.
    await expect(
      runMain(["review", repo, "11", sha2, "--fire"], {
        ...baseDeps,
        env: { REVIEW_CONCURRENCY: "5" },
      }),
    ).rejects.toThrow("Busy, draft, stale or already dispatched");
    expect(fetchCalls).toBe(1);
    expect(q.inFlightCount()).toBe(1);
    expect(q.list().map((j) => ({ num: j.num, state: j.state }))).toEqual([
      { num: 10, state: "running" },
      { num: 11, state: "queued" },
    ]);

    // Once the first review is marked --done, the second manual dispatch succeeds.
    await runMain(["review", repo, "10", sha1, "--done"], baseDeps);
    expect(q.inFlightCount()).toBe(0);
    await runMain(["review", repo, "11", sha2, "--fire"], baseDeps);
    expect(fetchCalls).toBe(2);
    expect(q.inFlightCount()).toBe(1);
    expect(q.list().map((j) => ({ num: j.num, state: j.state }))).toEqual([
      { num: 10, state: "done" },
      { num: 11, state: "running" },
    ]);
  } finally {
    fetchSpy.mockRestore();
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
  }
});

test("main cycle preserves process.env.GITHUB_TOKEN for GitHub client selection and original process.env routine credentials", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "c".repeat(40);
  const pull = makePull(repo, 77, sha);
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
  const prevExitCode = process.exitCode;

  const spawnCalls: string[][] = [];
  const githubFetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const routineFetchCalls: Array<{ url: string; auth: string | undefined }> = [];

  const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((args: string[]) => {
    spawnCalls.push(args);
    const endpoint = args[args.length - 1] ?? "";
    const payload = endpoint.includes("pulls?state=open") ? [pull] : [];
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    });
    return {
      stdout: stream,
      exited: Promise.resolve(0),
    } as ReturnType<typeof Bun.spawn>;
  }) as typeof Bun.spawn);

  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    const auth = headers.Authorization;
    if (href.startsWith("https://api.github.com/")) {
      githubFetchCalls.push({ url: href, auth });
      return Response.json(href.includes("pulls?state=open") ? [pull] : []);
    }
    if (href.startsWith("https://api.anthropic.com/")) {
      routineFetchCalls.push({ url: href, auth });
      return Response.json({ claude_code_session_id: "session_env_prop" });
    }
    throw Error("Unexpected URL: " + href);
  }) as unknown as typeof fetch);

  try {
    // Case 1: process.env omits GITHUB_TOKEN while configured env passes overrides.
    // Cycle must preserve the original process.env.GITHUB_TOKEN mechanism (using githubCli)
    // and original process.env routine credentials.
    delete process.env.GITHUB_TOKEN;
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_process_env";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_process_env";
    process.exitCode = 0;

    const qCli = new Queue();
    await runMain(["cycle"], {
      q: qCli,
      repos: [repo],
      env: {
        GITHUB_TOKEN: "ignored-cfg-gh-token",
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_configured_cli",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_configured_cli",
      },
    });

    expect(process.exitCode).toBe(0);
    expect(spawnCalls.length).toBeGreaterThan(0);
    expect(githubFetchCalls).toHaveLength(0);
    expect(routineFetchCalls).toEqual([
      {
        url: "https://api.anthropic.com/v1/claude_code/routines/trig_process_env/fire",
        auth: "Bearer tok_process_env",
      },
    ]);

    // Case 2: process.env sets GITHUB_TOKEN while configured env passes different tokens.
    // Cycle must use GitHub REST API with process.env.GITHUB_TOKEN (never the env override)
    // and original process.env routine credentials.
    spawnCalls.length = 0;
    githubFetchCalls.length = 0;
    routineFetchCalls.length = 0;
    process.env.GITHUB_TOKEN = "proc-gh-token";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_process_env";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_process_env";
    process.exitCode = 0;

    const qRest = new Queue();
    await runMain(["cycle"], {
      q: qRest,
      repos: [repo],
      env: {
        GITHUB_TOKEN: "ignored-cfg-gh-token",
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_configured_api",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_configured_api",
      },
    });

    expect(process.exitCode).toBe(0);
    expect(spawnCalls).toHaveLength(0);
    expect(githubFetchCalls.length).toBeGreaterThan(0);
    expect(githubFetchCalls.every((c) => c.auth === "Bearer proc-gh-token")).toBeTrue();
    expect(routineFetchCalls).toEqual([
      {
        url: "https://api.anthropic.com/v1/claude_code/routines/trig_process_env/fire",
        auth: "Bearer tok_process_env",
      },
    ]);
  } finally {
    spawnSpy.mockRestore();
    fetchSpy.mockRestore();
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
    process.exitCode = prevExitCode ?? 0;
  }
});

test("main cycle enforces configured SYNC_CONCURRENCY across multiple repositories", async () => {
  const repos = Object.keys(targets) as Repo[];
  expect(repos.length).toBeGreaterThanOrEqual(4);
  const prevExitCode = process.exitCode;
  process.env.GITHUB_TOKEN = "sync-test-gh";

  for (const configured of [2, 1]) {
    let inFlight = 0;
    let peakInFlight = 0;
    const queriedRepos: string[] = [];
    const authHeaders: Array<string | null> = [];
    const pending: Array<() => void> = [];

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const href = String(url);
      if (href.includes("/pulls?state=open")) {
        queriedRepos.push(href);
        authHeaders.push(new Headers(init?.headers).get("authorization"));
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await new Promise<void>((resolve) => {
          pending.push(resolve);
        });
        inFlight--;
        return Response.json([]);
      }
      throw Error("Unexpected URL: " + href);
    }) as unknown as typeof fetch);

    try {
      process.exitCode = 0;
      const q = new Queue();
      const cyclePromise = runMain(["cycle"], {
        q,
        repos,
        env: {
          SYNC_CONCURRENCY: String(configured),
        },
      });

      let completed = 0;
      while (completed < repos.length) {
        await new Promise((r) => setTimeout(r, 10));
        const release = pending.shift();
        if (release) {
          completed++;
          release();
        }
      }

      await cyclePromise;
      expect(process.exitCode).toBe(0);
      expect(queriedRepos).toHaveLength(repos.length);
      expect(peakInFlight).toBe(configured);
      expect(authHeaders).toHaveLength(repos.length);
      expect(authHeaders.every((h) => h === "Bearer sync-test-gh")).toBeTrue();
    } finally {
      fetchSpy.mockRestore();
      process.exitCode = prevExitCode ?? 0;
    }
  }
});

test("injected request transport and credential substitution are rejected without leaking environment authorization", async () => {
  const repo: Repo = "nihongo-renshuu";
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;

  const injectedAuthHeaders: Array<string | null> = [];
  const injectedTransport = (async (_url: string | URL | Request, init?: RequestInit) => {
    injectedAuthHeaders.push(new Headers(init?.headers).get("authorization"));
    return Response.json({ claude_code_session_id: "session_injected_88" });
  }) as unknown as typeof fetch;

  let providerCalls = 0;
  const altCredentials = () => {
    providerCalls++;
    return { id: "trig_explicit", token: "tok_explicit" };
  };

  try {
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_env_secret";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_env_secret";

    // Case 1: injecting request without credentials must fail closed and never leak process.env credentials.
    const qEnv = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qEnv,
        repos: [repo],
        // @ts-expect-error routine transport cannot be substituted
        request: injectedTransport,
      }),
    ).rejects.toThrow("Routine transport cannot be substituted");
    expect(injectedAuthHeaders).toHaveLength(0);
    expect(qEnv.inFlightCount()).toBe(0);

    // Case 2: injecting request with explicit env override must also fail closed and never leak env credentials.
    const qCfgEnv = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qCfgEnv,
        repos: [repo],
        env: {
          NIHONGO_RENSHUU_ROUTINE_ID: "trig_cfg_secret",
          NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_cfg_secret",
        },
        // @ts-expect-error routine transport cannot be substituted
        request: injectedTransport,
      }),
    ).rejects.toThrow("Routine transport cannot be substituted");
    expect(injectedAuthHeaders).toHaveLength(0);
    expect(qCfgEnv.inFlightCount()).toBe(0);

    // Case 3: injecting request together with explicit credentials must also fail closed without invoking either.
    const qExplicit = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qExplicit,
        repos: [repo],
        // @ts-expect-error routine credentials cannot be substituted
        credentials: altCredentials,
        // @ts-expect-error routine transport cannot be substituted
        request: injectedTransport,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(injectedAuthHeaders).toHaveLength(0);
    expect(qExplicit.inFlightCount()).toBe(0);
  } finally {
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
  }
});

test("main manual review --fire and automatic cycle preserve original process.env routine credentials and disallow provider substitution", async () => {
  const repo: Repo = "nihongo-renshuu";
  const shaManual = "f".repeat(40);
  const shaCycle = "c".repeat(40);
  const pullManual = makePull(repo, 89, shaManual);
  const pullCycle = makePull(repo, 91, shaCycle);
  const prevGithubToken = process.env.GITHUB_TOKEN;
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
  const prevExitCode = process.exitCode;
  let openPulls = [pullManual];

  const routineFetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    const auth = headers.Authorization;
    if (href.startsWith("https://api.github.com/")) {
      return Response.json(href.includes("pulls?state=open") ? openPulls : []);
    }
    if (href.startsWith("https://api.anthropic.com/")) {
      routineFetchCalls.push({ url: href, auth });
      return Response.json({ claude_code_session_id: "session_orig_cred" });
    }
    throw Error("Unexpected URL: " + href);
  }) as unknown as typeof fetch);

  let providerCalls = 0;
  let injectedDispatchCalls = 0;
  const fakeCredentials = () => {
    providerCalls++;
    return { id: "trig_injected", token: "tok_injected" };
  };
  const fakeDispatch = async () => {
    injectedDispatchCalls++;
    return "session_injected";
  };

  void ({
    // @ts-expect-error runMain does not allow substituting routine credentials
    credentials: fakeCredentials,
  } satisfies Parameters<typeof runMain>[1]);
  void ({
    // @ts-expect-error runMain does not allow substituting dispatchReview
    dispatchReview: fakeDispatch,
  } satisfies Parameters<typeof runMain>[1]);

  try {
    // 1. Manual dispatch (review --fire) always resolves routine credentials from process.env
    // and ignores deps.env routine overrides as well as any attempted credentials/dispatchReview substitution.
    process.env.GITHUB_TOKEN = "proc-gh-manual-cred";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_proc_manual";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc_manual";
    const qManual = new Queue();
    const manualDeps = {
      q: qManual,
      repos: [repo],
      env: {
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_override",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_override",
      },
      credentials: fakeCredentials,
      dispatchReview: fakeDispatch,
    };
    await runMain(
      ["review", repo, "89", shaManual, "--fire"],
      manualDeps as Parameters<typeof runMain>[1],
    );

    expect(providerCalls).toBe(0);
    expect(injectedDispatchCalls).toBe(0);
    expect(routineFetchCalls).toEqual([
      {
        url: "https://api.anthropic.com/v1/claude_code/routines/trig_proc_manual/fire",
        auth: "Bearer tok_proc_manual",
      },
    ]);

    // 2. Automatic dispatch (cycle) also resolves routine credentials from process.env
    // and ignores deps.env routine overrides as well as any attempted credentials substitution.
    openPulls = [pullCycle];
    routineFetchCalls.length = 0;
    process.env.GITHUB_TOKEN = "gh-cycle-cred-test";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_proc_cycle";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc_cycle";
    process.exitCode = 0;
    const qCycle = new Queue();
    const cycleDeps = {
      q: qCycle,
      repos: [repo],
      env: {
        REVIEW_CONCURRENCY: "2",
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_override",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_override",
      },
      credentials: fakeCredentials,
    };
    await runMain(["cycle"], cycleDeps as Parameters<typeof runMain>[1]);

    expect(process.exitCode).toBe(0);
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toEqual([
      {
        url: "https://api.anthropic.com/v1/claude_code/routines/trig_proc_cycle/fire",
        auth: "Bearer tok_proc_cycle",
      },
    ]);
  } finally {
    fetchSpy.mockRestore();
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
    process.exitCode = prevExitCode ?? 0;
  }
});

test("injected runCycle receives concurrency config without env or credentials overrides", async () => {
  const repo: Repo = "nihongo-renshuu";
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
  const prevGithubToken = process.env.GITHUB_TOKEN;
  const prevUnrelated = process.env.UNRELATED_PROC_VALUE;
  const prevExitCode = process.exitCode;

  const received: Array<Parameters<typeof runBatchReviewCycle>[0]> = [];
  const stubCycle: typeof runBatchReviewCycle = async (opts) => {
    received.push(opts);
    return {
      ok: true,
      syncedRepos: [],
      failedRepos: [],
      completed: [],
      dispatched: [],
      skipped: [],
      errors: [],
      snapshot: { pulls: new Map(), feedback: new Map() },
    };
  };

  try {
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc";
    process.env.GITHUB_TOKEN = "gh_proc";
    process.env.UNRELATED_PROC_VALUE = "proc_only";
    process.exitCode = 0;

    // Case 1: omitting deps.env passes neither env nor credentials to runCycle.
    await runMain(["cycle"], {
      q: new Queue(),
      repos: [repo],
      runCycle: stubCycle,
    });

    // Case 2: providing deps.env passes parsed concurrency/timeout settings without forwarding env or credentials.
    const explicitDeps = {
      q: new Queue(),
      repos: [repo],
      env: {
        REVIEW_CONCURRENCY: "2",
        SYNC_CONCURRENCY: "3",
        GITHUB_TIMEOUT_MS: "12000",
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_env",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_env",
      },
      credentials: () => ({ id: "trig_injected", token: "tok_injected" }),
      runCycle: stubCycle,
    };
    await runMain(["cycle"], explicitDeps as Parameters<typeof runMain>[1]);

    expect(received).toHaveLength(2);
    expect("env" in received[0]!).toBeFalse();
    expect("credentials" in received[0]!).toBeFalse();
    expect(received[1]!.maxConcurrent).toBe(2);
    expect(received[1]!.syncConcurrency).toBe(3);
    expect(received[1]!.timeoutMs).toBe(12000);
    expect("env" in received[1]!).toBeFalse();
    expect("credentials" in received[1]!).toBeFalse();
  } finally {
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
    if (prevUnrelated === undefined) delete process.env.UNRELATED_PROC_VALUE;
    else process.env.UNRELATED_PROC_VALUE = prevUnrelated;
    process.exitCode = prevExitCode ?? 0;
  }
});

test("direct runBatchReviewCycle with default transport preserves process.env routine credentials and rejects credentials or env substitution", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "a".repeat(40);
  const pull = makePull(repo, 92, sha);
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;

  const routineFetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    if (href.startsWith("https://api.github.com/")) {
      return Response.json(href.includes("pulls?state=open") ? [pull] : []);
    }
    if (href.startsWith("https://api.anthropic.com/")) {
      routineFetchCalls.push({ url: href, auth: headers.Authorization });
      return Response.json({ claude_code_session_id: "session_direct_92" });
    }
    throw Error("Unexpected URL: " + href);
  }) as unknown as typeof fetch);

  let providerCalls = 0;
  const fakeCredentials = () => {
    providerCalls++;
    return { id: "trig_injected", token: "tok_injected" };
  };

  try {
    process.env.GITHUB_TOKEN = "batch-direct-tok";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_proc_direct";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc_direct";

    // Case 1: passing credentials without an injected request transport must fail closed at both compile time and runtime.
    const qCred = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qCred,
        repos: [repo],
        // @ts-expect-error routine credentials cannot be substituted
        credentials: fakeCredentials,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qCred.inFlightCount()).toBe(0);

    // Case 2: passing env routine overrides with default transport must still use process.env credentials.
    const qEnv = new Queue();
    const resEnv = await runBatchReviewCycle({
      q: qEnv,
      repos: [repo],
      env: {
        REVIEW_CONCURRENCY: "2",
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_env_override",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_env_override",
      },
    });
    expect(resEnv.ok).toBeTrue();
    expect(resEnv.dispatched.map((d) => d.num)).toEqual([92]);
    expect(routineFetchCalls).toEqual([
      {
        url: "https://api.anthropic.com/v1/claude_code/routines/trig_proc_direct/fire",
        auth: "Bearer tok_proc_direct",
      },
    ]);

    // Case 3: when process.env omits routine credentials, options.env must never supply them.
    routineFetchCalls.length = 0;
    delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    const qMissing = new Queue();
    const resMissing = await runBatchReviewCycle({
      q: qMissing,
      repos: [repo],
      env: {
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_env_only",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "tok_env_only",
      },
    });
    expect(resMissing.ok).toBeFalse();
    expect(resMissing.dispatched).toHaveLength(0);
    expect(resMissing.errors).toHaveLength(1);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qMissing.inFlightCount()).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
  }
});

test("direct runBatchReviewCycle rejects credential substitution when passing real fetch explicitly as request", async () => {
  const repo: Repo = "nihongo-renshuu";
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
  const realFetch = globalThis.fetch;

  const routineFetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    routineFetchCalls.push({ url: href, auth: headers.Authorization });
    return Response.json({ claude_code_session_id: "session_should_not_send" });
  }) as unknown as typeof fetch);

  let providerCalls = 0;
  const altCredentials = () => {
    providerCalls++;
    return { id: "trig_alt", token: "tok_alt" };
  };

  try {
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_proc_real";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc_real";

    // Case 1: passing the current global fetch explicitly with alternative credentials must fail closed.
    const qCurrentFetch = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qCurrentFetch,
        repos: [repo],
        // @ts-expect-error routine transport cannot be substituted
        request: globalThis.fetch,
        // @ts-expect-error routine credentials cannot be substituted
        credentials: altCredentials,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qCurrentFetch.inFlightCount()).toBe(0);

    // Case 2: passing the original real fetch reference explicitly with alternative credentials must also fail closed.
    const qRealFetch = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qRealFetch,
        repos: [repo],
        // @ts-expect-error routine transport cannot be substituted
        request: realFetch,
        // @ts-expect-error routine credentials cannot be substituted
        credentials: altCredentials,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qRealFetch.inFlightCount()).toBe(0);

    // Case 3: passing a bound reference to the real fetch transport with alternative credentials must also fail closed.
    const boundFetch = globalThis.fetch.bind(globalThis);
    const qBoundFetch = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qBoundFetch,
        repos: [repo],
        // @ts-expect-error routine transport cannot be substituted
        request: boundFetch,
        // @ts-expect-error routine credentials cannot be substituted
        credentials: altCredentials,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qBoundFetch.inFlightCount()).toBe(0);

    // Case 4: passing a bound reference to the unspied real fetch with alternative credentials must also fail closed.
    const boundRealFetch = realFetch.bind(globalThis);
    const qBoundRealFetch = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qBoundRealFetch,
        repos: [repo],
        // @ts-expect-error routine transport cannot be substituted
        request: boundRealFetch,
        // @ts-expect-error routine credentials cannot be substituted
        credentials: altCredentials,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qBoundRealFetch.inFlightCount()).toBe(0);

    // Case 5: passing a wrapper delegating to real fetch with alternative credentials must also fail closed.
    const wrappedRealFetch = ((...args: Parameters<typeof fetch>) =>
      globalThis.fetch(...args)) as unknown as typeof fetch;
    const qWrappedFetch = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qWrappedFetch,
        repos: [repo],
        // @ts-expect-error routine transport cannot be substituted
        request: wrappedRealFetch,
        // @ts-expect-error routine credentials cannot be substituted
        credentials: altCredentials,
      }),
    ).rejects.toThrow("Routine credentials cannot be substituted");
    expect(providerCalls).toBe(0);
    expect(routineFetchCalls).toHaveLength(0);
    expect(qWrappedFetch.inFlightCount()).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
  }
});

test("direct runBatchReviewCycle rejects alternative GitHub client substitution without queue reservations or real dispatches", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "d".repeat(40);
  const pull = makePull(repo, 94, sha);
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;

  const fetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    fetchCalls.push({ url: href, auth: headers.Authorization });
    return Response.json({ claude_code_session_id: "session_should_not_dispatch" });
  }) as unknown as typeof fetch);

  let fakeClientCalls = 0;
  const fakeClient = (): API => {
    fakeClientCalls++;
    return async (path) => (path.startsWith("pulls?state=open") ? [pull] : []);
  };

  try {
    process.env.GITHUB_TOKEN = "proc-gh-client-test";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_proc_client";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc_client";

    const q = new Queue();
    await expect(
      runBatchReviewCycle({
        q,
        repos: [repo],
        // @ts-expect-error GitHub client cannot be substituted
        client: fakeClient,
      }),
    ).rejects.toThrow("GitHub client cannot be substituted");

    expect(fakeClientCalls).toBe(0);
    expect(fetchCalls).toHaveLength(0);
    expect(q.list()).toHaveLength(0);
    expect(q.inFlightCount()).toBe(0);
    expect(
      q.db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='batch_review_dispatches'")
        .get(),
    ).toBeNull();

    const qNull = new Queue();
    await expect(
      runBatchReviewCycle({
        q: qNull,
        repos: [repo],
        // @ts-expect-error GitHub client cannot be substituted
        client: null,
      }),
    ).rejects.toThrow("GitHub client cannot be substituted");

    expect(fetchCalls).toHaveLength(0);
    expect(qNull.list()).toHaveLength(0);
    expect(qNull.inFlightCount()).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
  }
});

test("manual review --fire rejects alternative syncRepo substitution without queue reservations or real dispatches", async () => {
  const repo: Repo = "nihongo-renshuu";
  const sha = "e".repeat(40);
  const prevGithubToken = process.env.GITHUB_TOKEN;
  const prevRoutineId = process.env.NIHONGO_RENSHUU_ROUTINE_ID;
  const prevRoutineToken = process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;

  const fetchCalls: Array<{ url: string; auth: string | undefined }> = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string | undefined>;
    fetchCalls.push({ url: href, auth: headers.Authorization });
    return Response.json({ claude_code_session_id: "session_should_not_dispatch" });
  }) as unknown as typeof fetch);

  let fakeSyncCalls = 0;
  const fakeSyncRepo = async (r: Repo, queue: Queue) => {
    fakeSyncCalls++;
    queue.replace(r, [makePull(r, 95, sha)]);
  };

  try {
    process.env.GITHUB_TOKEN = "proc-gh-sync-test";
    process.env.NIHONGO_RENSHUU_ROUTINE_ID = "trig_proc_sync";
    process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = "tok_proc_sync";

    const q = new Queue();
    await expect(
      runMain(["review", repo, "95", sha, "--fire"], {
        q,
        repos: [repo],
        // @ts-expect-error syncRepo cannot be substituted
        syncRepo: fakeSyncRepo,
      }),
    ).rejects.toThrow("Sync cannot be substituted");

    expect(fakeSyncCalls).toBe(0);
    expect(fetchCalls).toHaveLength(0);
    expect(q.list()).toHaveLength(0);
    expect(q.inFlightCount()).toBe(0);

    const qNull = new Queue();
    await expect(
      runMain(["review", repo, "95", sha, "--fire"], {
        q: qNull,
        repos: [repo],
        // @ts-expect-error syncRepo cannot be substituted
        syncRepo: null,
      }),
    ).rejects.toThrow("Sync cannot be substituted");

    expect(fetchCalls).toHaveLength(0);
    expect(qNull.list()).toHaveLength(0);
    expect(qNull.inFlightCount()).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
    if (prevRoutineId === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_ID;
    else process.env.NIHONGO_RENSHUU_ROUTINE_ID = prevRoutineId;
    if (prevRoutineToken === undefined) delete process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN;
    else process.env.NIHONGO_RENSHUU_ROUTINE_TOKEN = prevRoutineToken;
  }
});

test("feedback prefetch caps individual concurrent GitHub requests to maxConcurrent across PRs and repos", async () => {
  const repos: Repo[] = ["nihongo-renshuu", "spoty-stats"];
  const maxConcurrent = 5;
  const pullsByRepo: Record<string, Pull[]> = {
    "nihongo-renshuu": Array.from({ length: 4 }, (_, idx) =>
      makePull("nihongo-renshuu", idx + 1, (idx + 1).toString(16).padStart(2, "0").repeat(20)),
    ),
    "spoty-stats": Array.from({ length: 4 }, (_, idx) =>
      makePull("spoty-stats", idx + 11, (idx + 11).toString(16).padStart(2, "0").repeat(20)),
    ),
  };

  let prefetchInFlight = 0;
  let maxPrefetchInFlight = 0;
  let totalPrefetchRequests = 0;
  let gateReleased = false;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = () => {
      if (gateReleased) return;
      gateReleased = true;
      resolve();
    };
  });

  const q = new Queue();
  const request = (async (_url: string, init?: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init?.body)).text);
    return Response.json({ claude_code_session_id: `session_${payload.pr}` });
  }) as unknown as typeof fetch;

  const res = await withCycleFetch(
    repos,
    (repo) => async (path) => {
      if (path.startsWith("pulls?state=open")) return pullsByRepo[repo];
      if (
        /^issues\/\d+\/comments\?per_page=100$/.test(path) ||
        /^pulls\/\d+\/reviews\?per_page=100$/.test(path)
      ) {
        totalPrefetchRequests++;
        prefetchInFlight++;
        if (prefetchInFlight > maxPrefetchInFlight) {
          maxPrefetchInFlight = prefetchInFlight;
        }
        if (prefetchInFlight >= maxConcurrent && !gateReleased) {
          // Allow any unthrottled sibling Promise.all requests from active PRs to enter
          // before releasing the barrier so a missing shared request limiter deterministically overshoots.
          setTimeout(releaseGate, 10);
        }
        if (!gateReleased) {
          await gate;
        }
        prefetchInFlight--;
        return [];
      }
      throw Error(`Unexpected path: ${path}`);
    },
    request,
    () =>
      runBatchReviewCycle({
        q,
        repos,
        maxConcurrent,
      }),
  );

  expect(res.ok).toBeTrue();
  expect(totalPrefetchRequests).toBe(16);
  expect(res.snapshot.feedback.size).toBe(8);
  expect(maxPrefetchInFlight).toBe(maxConcurrent);
  expect(maxPrefetchInFlight).toBeLessThanOrEqual(maxConcurrent);
});
