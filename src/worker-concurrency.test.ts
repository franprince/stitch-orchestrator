import { expect, test } from "bun:test";
import { inspectConcurrency, maxBatchSize } from "./batch-limits";
import { reviewsUnchanged } from "./cloud-review";
import type { API } from "./github";
import { fullName, Queue, type Repo } from "./queue";
import { unchangedUIBase } from "./reviewed-ui";
import { type Batch, Worker } from "./worker";

const repo: Repo = "spoty-stats";
const sha = (ch: string) => ch.repeat(40);
const baseSha = sha("b");

function makeTrackedAPI(handler: (path: string, method?: string, body?: unknown) => unknown) {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  let waves = 0;
  const log: { path: string; method: string }[] = [];
  let pendingResolvers: (() => void)[] = [];
  let flushScheduled = false;

  const waitWave = () =>
    new Promise<void>((resolve) => {
      pendingResolvers.push(resolve);
      if (!flushScheduled) {
        flushScheduled = true;
        setTimeout(() => {
          flushScheduled = false;
          waves++;
          const batch = pendingResolvers.splice(0);
          for (const r of batch) r();
        }, 1);
      }
    });

  const api: API = async (path, method = "GET", body) => {
    calls++;
    log.push({ path, method });
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await waitWave();
      return await handler(path, method, body);
    } finally {
      inFlight--;
    }
  };

  return {
    api,
    metrics: () => ({ calls, waves, maxInFlight, log }),
    reset: () => {
      inFlight = 0;
      maxInFlight = 0;
      calls = 0;
      waves = 0;
      log.length = 0;
      pendingResolvers = [];
      flushScheduled = false;
    },
  };
}

function makePull(pr: number, headSha: string, overrides: Record<string, any> = {}) {
  return {
    number: pr,
    title: `PR #${pr}`,
    body: `Body #${pr}`,
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: sha("m"),
    auto_merge: null,
    labels: [],
    base: { ref: "develop", sha: baseSha, repo: { full_name: fullName(repo), private: false } },
    head: { ref: `stitch/pr-${pr}`, sha: headSha, repo: { full_name: fullName(repo) } },
    ...overrides,
  };
}

function makeItems(count: number) {
  return Array.from({ length: count }, (_, idx) => {
    const pr = 100 + idx;
    const head_sha = `${(idx + 1).toString(16).padStart(2, "0")}${"a".repeat(38)}`;
    return { pr, head_sha, paths: [`src/file-${idx}.ts`], lines: 10 };
  });
}

test("15-PR Worker.inputs(), checking->merge, and closing->done stay within wave, call, and concurrency bounds", async () => {
  const items = makeItems(maxBatchSize);
  const candidatePr = 500;
  const candidateHead = sha("c");
  let merged = false;
  const closed = new Set<number>();
  let mergePayload: unknown;

  const tracker = makeTrackedAPI((path, method, body) => {
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    if (path === `pulls/${candidatePr}`) {
      if (method === "GET") {
        return makePull(candidatePr, candidateHead, {
          merged,
          head: {
            ref: "claude/stitch-batch-15",
            sha: candidateHead,
            repo: { full_name: fullName(repo) },
          },
        });
      }
    }
    if (path === `pulls/${candidatePr}/merge` && method === "PUT") {
      mergePayload = body;
      merged = true;
      return { merged: true };
    }
    if (path === `pulls/${candidatePr}/reviews?per_page=100&page=1`) return [];
    const pullMatch = path.match(/^pulls\/(\d+)$/);
    if (pullMatch) {
      const pr = Number(pullMatch[1]);
      if (method === "PATCH") {
        closed.add(pr);
        return { number: pr, state: "closed" };
      }
      const item = items.find((i) => i.pr === pr);
      if (item) return makePull(item.pr, item.head_sha);
    }
    if (path.startsWith("actions/runs?")) {
      if (path.includes(`head_sha=${candidateHead}`)) {
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 9001,
              event: "pull_request",
              name: "CI",
              path: ".github/workflows/deployment-persistence.yml",
              status: "completed",
              conclusion: "success",
              head_sha: candidateHead,
              head_branch: "claude/stitch-batch-15",
              head_repository: { full_name: fullName(repo) },
              created_at: new Date().toISOString(),
              pull_requests: [
                {
                  number: candidatePr,
                  base: { ref: "develop", sha: baseSha },
                  head: { ref: "claude/stitch-batch-15", sha: candidateHead },
                },
              ],
            },
          ],
        };
      }
      return { total_count: 0, workflow_runs: [] };
    }
    if (path === "actions/runs/9001/jobs?per_page=100") {
      return {
        total_count: 1,
        jobs: [{ name: "verify", head_sha: candidateHead, conclusion: "success" }],
      };
    }
    throw Error(`Unexpected API call: ${method} ${path}`);
  });

  const q = new Queue(":memory:");
  const worker = new Worker(q, () => tracker.api);
  const batch: Batch = {
    id: "batch-15",
    repo,
    base_sha: baseSha,
    pr: candidatePr,
    head: candidateHead,
    started: Date.now() - 1000,
    state: "checking",
    attempt: 1,
    reviewVerdict: "ok",
    items,
  };
  worker.save(batch, "checking");

  // 1. Worker.inputs() standalone at N = 15
  const inputsRes = await worker["inputs"](batch, worker.client(repo));
  expect(typeof inputsRes).toBe("object");
  const inputsMetrics = tracker.metrics();
  expect(inputsMetrics.maxInFlight).toBeGreaterThan(1);
  expect(inputsMetrics.maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
  expect(inputsMetrics.waves).toBeLessThanOrEqual(8);

  // 2. Worker.step() checking -> merge at N = 15
  tracker.reset();
  await worker.step(batch);
  expect(batch.state).toBe("closing");
  expect(mergePayload).toEqual({ sha: candidateHead, merge_method: "squash" });
  const mergeMetrics = tracker.metrics();
  expect(mergeMetrics.maxInFlight).toBeGreaterThan(1);
  expect(mergeMetrics.maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
  // Initial inspection and final validation each read the PR and its CI.
  expect(mergeMetrics.calls).toBeLessThanOrEqual(4 * maxBatchSize + 7);
  expect(mergeMetrics.waves).toBeLessThanOrEqual(2 * inputsMetrics.waves + 5);

  // 3. Worker.step() closing -> done at N = 15
  tracker.reset();
  await worker.step(batch);
  expect(batch.state).toBe("done");
  expect(closed.size).toBe(maxBatchSize);
  const closingMetrics = tracker.metrics();
  expect(closingMetrics.maxInFlight).toBeGreaterThan(1);
  expect(closingMetrics.maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
  expect(closingMetrics.waves).toBeLessThanOrEqual(8);
});

test("b.direct single-PR green merge tick revalidates review, CI, base and pull before merging", async () => {
  const pr = 23;
  const head = sha("d");
  const tree = sha("e");
  const mergeCommit = sha("f");
  let merged = false;

  const tracker = makeTrackedAPI((path, method, body) => {
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    if (path === `pulls/${pr}` && method === "GET") {
      return makePull(pr, head, {
        merged,
        merge_commit_sha: mergeCommit,
        head: { ref: "stitch/direct-23", sha: head, repo: { full_name: fullName(repo) } },
      });
    }
    if (path === `pulls/${pr}/reviews?per_page=100&page=1`) return [];
    if (path === `git/commits/${mergeCommit}`) {
      return {
        sha: mergeCommit,
        parents: [{ sha: baseSha }, { sha: head }],
        tree: { sha: tree },
      };
    }
    if (path.startsWith("actions/runs?")) {
      return {
        total_count: 1,
        workflow_runs: [
          {
            id: 50,
            event: "pull_request",
            name: "CI",
            path: ".github/workflows/deployment-persistence.yml",
            status: "completed",
            conclusion: "success",
            head_sha: head,
            head_branch: "stitch/direct-23",
            head_repository: { full_name: fullName(repo) },
            created_at: new Date().toISOString(),
            pull_requests: [
              {
                number: pr,
                base: { ref: "develop", sha: baseSha },
                head: { ref: "stitch/direct-23", sha: head },
              },
            ],
          },
        ],
      };
    }
    if (path === "actions/runs/50/jobs?per_page=100") {
      return { total_count: 1, jobs: [{ name: "verify", head_sha: head, conclusion: "success" }] };
    }
    if (path === `pulls/${pr}/merge` && method === "PUT") {
      expect(body).toEqual({ sha: head, merge_method: "squash" });
      merged = true;
      return { merged: true };
    }
    throw Error(`Unexpected API call: ${method} ${path}`);
  });

  const q = new Queue(":memory:");
  const worker = new Worker(q, () => tracker.api);
  const batch: Batch = {
    id: "direct-1",
    repo,
    base_sha: baseSha,
    pr,
    head,
    started: Date.now() - 1000,
    state: "checking",
    attempt: 1,
    reviewVerdict: "ok",
    direct: {
      branch: "stitch/direct-23",
      result: head,
      tree,
      ci: { after: 10, start: Date.now() - 2000 },
    },
    items: [{ pr, head_sha: head, paths: ["src/a.ts"], lines: 10 }],
  };
  worker.save(batch, "checking");

  await worker.step(batch);
  expect(batch.state).toBe("closing");
  expect(merged).toBeTrue();

  const { calls, log } = tracker.metrics();
  expect(calls).toBeLessThanOrEqual(14);
  const firstCI = log.findIndex((c) => c.path.includes("/jobs?"));
  expect(firstCI).toBeGreaterThan(0);
  const finalChecks = log.slice(firstCI + 1, -1);
  expect(finalChecks.some((c) => c.method === "GET" && c.path === `pulls/${pr}`)).toBeTrue();
  expect(finalChecks.some((c) => c.path.includes("/reviews"))).toBeTrue();
  expect(finalChecks.some((c) => c.path === "branches/develop")).toBeTrue();
  expect(finalChecks.some((c) => c.path.startsWith("actions/runs?"))).toBeTrue();
});

test("Worker.inputs() returns stale over waiting regardless of completion order and preserves b.items ordering", async () => {
  const items = makeItems(4);

  // Case 1: item 0 resolves "waiting" quickly, item 1 resolves "stale" later -> must return "stale"
  {
    const q = new Queue(":memory:");
    const api: API = async (path) => {
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      if (path === `pulls/${items[0].pr}`) return makePull(items[0].pr, items[0].head_sha);
      if (path === `pulls/${items[1].pr}`) {
        await new Promise((r) => setTimeout(r, 35));
        return makePull(items[1].pr, sha("9")); // head changed -> stale
      }
      if (path === `pulls/${items[2].pr}`) return makePull(items[2].pr, items[2].head_sha);
      if (path === `pulls/${items[3].pr}`) return makePull(items[3].pr, items[3].head_sha);
      if (path.startsWith("actions/runs?")) {
        if (path.includes(`head_sha=${items[0].head_sha}`)) {
          return {
            total_count: 1,
            workflow_runs: [
              {
                id: 10,
                event: "pull_request",
                path: ".github/workflows/deployment-persistence.yml",
                status: "in_progress",
                conclusion: null,
                head_sha: items[0].head_sha,
                head_branch: `stitch/pr-${items[0].pr}`,
                head_repository: { full_name: fullName(repo) },
                pull_requests: [{ number: items[0].pr }],
              },
            ],
          };
        }
        return { total_count: 0, workflow_runs: [] };
      }
      throw Error(`Unexpected path: ${path}`);
    };
    const worker = new Worker(q, () => api);
    const batch: Batch = {
      id: "stale-over-waiting",
      repo,
      base_sha: baseSha,
      started: Date.now(),
      state: "checking",
      attempt: 1,
      items,
    };
    expect(await worker["inputs"](batch, worker.client(repo))).toBe("stale");
  }

  // Case 2: out-of-order completion preserves b.items order in failures and sources
  {
    const q = new Queue(":memory:");
    const api: API = async (path) => {
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      const pullMatch = path.match(/^pulls\/(\d+)$/);
      if (pullMatch) {
        const pr = Number(pullMatch[1]);
        const idx = items.findIndex((i) => i.pr === pr);
        // Reverse delay so later items resolve before earlier items
        await new Promise((r) => setTimeout(r, (items.length - idx) * 10));
        return makePull(items[idx].pr, items[idx].head_sha);
      }
      if (path.startsWith("actions/runs?")) {
        const idx = items.findIndex((i) => path.includes(`head_sha=${i.head_sha}`));
        await new Promise((r) => setTimeout(r, (items.length - idx) * 10));
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 200 + idx,
              event: "pull_request",
              run_attempt: 1,
              path: ".github/workflows/deployment-persistence.yml",
              status: "completed",
              conclusion: "failure",
              head_sha: items[idx].head_sha,
              head_branch: `stitch/pr-${items[idx].pr}`,
              head_repository: { full_name: fullName(repo) },
              pull_requests: [{ number: items[idx].pr }],
            },
          ],
        };
      }
      throw Error(`Unexpected path: ${path}`);
    };
    const worker = new Worker(q, () => api);
    const batch: Batch = {
      id: "order-check",
      repo,
      base_sha: baseSha,
      started: Date.now(),
      state: "checking",
      attempt: 1,
      items,
    };
    const res = await worker["inputs"](batch, worker.client(repo));
    if (typeof res === "string") throw Error(res);
    expect(res.failures.map((f) => f.pr)).toEqual(items.map((i) => i.pr));
    expect([...res.sources.keys()]).toEqual(items.map((i) => i.pr));
  }
});

test("Worker.inputs() deduplicates priorReady() by parentId and stops launching queued items on stale or pause", async () => {
  const items = makeItems(12);
  let parentPullFetches = 0;
  const fetchedPrs: number[] = [];

  const q = new Queue(":memory:");
  const worker = new Worker(q, () => async (path) => {
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    if (path === "pulls/999") {
      parentPullFetches++;
      return makePull(999, sha("p"), {
        state: "open",
        merged: false,
        head: { ref: "claude/stitch-parent-1", sha: sha("p"), repo: { full_name: fullName(repo) } },
      });
    }
    if (path.includes("/reviews")) return [];
    const pullMatch = path.match(/^pulls\/(\d+)$/);
    if (pullMatch) {
      const pr = Number(pullMatch[1]);
      fetchedPrs.push(pr);
      await new Promise((r) => setTimeout(r, 15));
      if (pr === items[0].pr) return makePull(pr, sha("9")); // stale
      const item = items.find((i) => i.pr === pr)!;
      return makePull(item.pr, item.head_sha);
    }
    if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
    throw Error(`Unexpected path: ${path}`);
  });

  const parent: Batch = {
    id: "parent-1",
    repo,
    base_sha: baseSha,
    pr: 999,
    head: sha("p"),
    started: Date.now() - 5000,
    state: "hold",
    message: "CI failed twice",
    attempt: 2,
    items: [items[0]],
  };
  worker.save(parent, "hold", "CI failed twice");

  const child: Batch = {
    id: "child-1",
    repo,
    base_sha: baseSha,
    started: Date.now(),
    state: "checking",
    attempt: 1,
    isolatedFrom: parent.id,
    items: items.map((i) => ({ ...i, queuedReview: { manual: false, parent: parent.id } })),
  };
  worker.save(child, "checking");

  const res = await worker["inputs"](child, worker.client(repo));
  expect(res).toBe("stale");
  // Deduplicated: 12 items sharing the same parentId -> priorReady queries parent PR only once
  expect(parentPullFetches).toBe(1);
  // Stopped launching queued items after initial concurrency window hit stale
  expect(fetchedPrs.length).toBeLessThan(items.length);

  // Pause mid-check stops launching remaining queued items
  const pausedPrs: number[] = [];
  const worker2 = new Worker(new Queue(":memory:"), () => async (path) => {
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    const pullMatch = path.match(/^pulls\/(\d+)$/);
    if (pullMatch) {
      const pr = Number(pullMatch[1]);
      pausedPrs.push(pr);
      if (pausedPrs.length === 2) {
        const rev = worker2.controls.read().revision;
        worker2.controls.change(new URLSearchParams(`action=stop&revision=${rev}&scope=${repo}`), [
          repo,
        ]);
      }
      await new Promise((r) => setTimeout(r, 15));
      const item = items.find((i) => i.pr === pr)!;
      return makePull(item.pr, item.head_sha);
    }
    if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
    throw Error(`Unexpected path: ${path}`);
  });
  const pauseBatch: Batch = {
    id: "pause-1",
    repo,
    base_sha: baseSha,
    started: Date.now(),
    state: "checking",
    attempt: 1,
    items,
  };
  await expect(worker2["inputs"](pauseBatch, worker2.client(repo))).rejects.toThrow(
    "Orquestador en pausa",
  );
  expect(pausedPrs.length).toBeLessThan(items.length);
});

test("Worker.useOriginal() rejects stale PR or develop changes during commit creation and rechecks inputs before writing", async () => {
  for (const mode of ["ok", "pr_changed", "base_changed"] as const) {
    const pr = 42;
    const sourceHead = sha("1");
    const resultSha = sha("2");
    const resultTree = sha("3");
    const createdCommit = sha("4");
    const mergeCommit = sha("5");
    let currentBase = baseSha;
    let currentPrHead = sourceHead;
    let commitCreated = false;
    const postCommitLog: string[] = [];

    const api: API = async (path, method = "GET") => {
      if (commitCreated) postCommitLog.push(`${method} ${path}`);
      if (path === `pulls/${pr}` && method === "GET") {
        return makePull(pr, currentPrHead, {
          merge_commit_sha: mergeCommit,
          head: { ref: "stitch/pr-42", sha: currentPrHead, repo: { full_name: fullName(repo) } },
        });
      }
      if (path === `pulls/${pr}/reviews?per_page=100&page=1`) return [];
      if (path === `git/commits/${mergeCommit}`) {
        return {
          sha: mergeCommit,
          parents: [{ sha: baseSha }, { sha: sourceHead }],
          tree: { sha: sha("0") },
        };
      }
      if (path === `compare/${baseSha}...${sourceHead}?per_page=1`) {
        return { base_commit: { sha: baseSha }, merge_base_commit: { sha: baseSha } };
      }
      if (path === "git/commits" && method === "POST") {
        commitCreated = true;
        if (mode === "pr_changed") currentPrHead = sha("9");
        if (mode === "base_changed") currentBase = sha("8");
        return { sha: createdCommit, tree: { sha: resultTree }, parents: [{ sha: sourceHead }] };
      }
      if (path === "branches/develop") return { commit: { sha: currentBase } };
      if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
      if (path.startsWith("git/refs/heads/") && method === "PATCH") {
        return { ref: "refs/heads/stitch/pr-42", object: { sha: createdCommit } };
      }
      throw Error(`Unexpected API call: ${method} ${path}`);
    };

    const q = new Queue(":memory:");
    const worker = new Worker(q, () => api);
    const batch: Batch = {
      id: `use-orig-${mode}`,
      repo,
      base_sha: baseSha,
      started: Date.now(),
      state: "awaiting",
      attempt: 1,
      items: [{ pr, head_sha: sourceHead, paths: ["src/a.ts"], lines: 10 }],
    };
    worker.save(batch, "awaiting");

    await worker["useOriginal"](batch, worker.client(repo), {
      sha: resultSha,
      commit: { tree: { sha: resultTree } },
    });

    if (mode === "ok") {
      expect(batch.state).toBe("checking");
      expect(batch.head).toBe(createdCommit);
      expect(postCommitLog.filter((c) => c === `GET pulls/${pr}`)).toHaveLength(2);
      expect(postCommitLog.filter((c) => c === "GET branches/develop")).toHaveLength(2);
      expect(postCommitLog.filter((c) => c.includes("/reviews"))).toHaveLength(1);
    } else {
      expect(batch.state).toBe("hold");
      expect(batch.message).toBe("Inputs changed");
      expect(postCommitLog.some((c) => c.startsWith("PATCH git/refs/"))).toBeFalse();
    }
  }
});

test("unchangedUIBase(), reviewsUnchanged(), and Worker.verifyCorrections() execute with bounded concurrency", async () => {
  // 1. unchangedUIBase() parallelizes protected file blob checks (spoty-stats PR #294 has 2 files)
  {
    const tracker = makeTrackedAPI((path) => {
      if (path.startsWith("contents/eslint.config.js"))
        return { type: "file", sha: "1c936e5f34176a5f56168c24e4e9cc2eaee5ba0c" };
      if (path.startsWith("contents/vite.config.ts"))
        return { type: "file", sha: "a288ae19bdec295c8f56be5aef8fb7e6f3d211c5" };
      throw Error(`Unexpected path: ${path}`);
    });
    const ok = await unchangedUIBase(
      tracker.api,
      "spoty-stats",
      { pr: 294, paths: ["eslint.config.js", "vite.config.ts"] },
      baseSha,
    );
    expect(ok).toBeTrue();
    expect(tracker.metrics().maxInFlight).toBe(2);
  }

  // 2. reviewsUnchanged() parallelizes githubFeedback() across items up to inspectConcurrency
  {
    const items = makeItems(8);
    const tracker = makeTrackedAPI((path) => {
      if (path.includes("/comments") || path.includes("/reviews")) return [];
      throw Error(`Unexpected path: ${path}`);
    });
    const feedback = await import("./github-review").then((m) =>
      m.githubFeedback(async () => [], items[0]),
    );
    const batch: Batch = {
      id: "cloud-1",
      repo,
      base_sha: baseSha,
      started: Date.now(),
      state: "checking",
      attempt: 1,
      items,
      cloud: {
        phase: "integration",
        jobs: items.map((i) => ({
          pr: i.pr,
          head_sha: i.head_sha,
          reviewer: "codex",
          feedback,
          reasons: [],
          sha256: i.head_sha,
          requestCodex: false,
        })),
      },
      primaryReviews: items.map((i) => ({
        pr: i.pr,
        head_sha: i.head_sha,
        verdict: "ok",
        reviewer: "codex",
        sha256: i.head_sha,
        reasons: [],
        validation: undefined,
        primary: { model: "codex", durationMs: 1, verdict: "ok", path: "", reason: "ok" },
      })),
    };
    const unchanged = await reviewsUnchanged(batch, tracker.api);
    expect(unchanged).toBeTrue();
    const { maxInFlight } = tracker.metrics();
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
  }

  // 3. Worker.verifyCorrections() parallelizes compareEdits() and preserves sourceFailures order
  {
    const items = makeItems(8);
    const tracker = makeTrackedAPI((path) => {
      const idx = items.findIndex((i) => path === `compare/${baseSha}...${i.head_sha}?per_page=1`);
      if (idx >= 0) {
        return {
          base_commit: { sha: baseSha },
          files: [
            {
              filename: items[idx].paths[0],
              status: "modified",
              patch: `@@ -1,1 +1,1 @@\n-old-${idx}\n+new-before-${idx}`,
            },
          ],
        };
      }
      throw Error(`Unexpected path: ${path}`);
    });
    const worker = new Worker(new Queue(":memory:"), () => tracker.api);
    const batch: Batch = {
      id: "verify-corr",
      repo,
      base_sha: baseSha,
      started: Date.now(),
      state: "awaiting",
      attempt: 2,
      items,
      sourceFailures: items.map((i, idx) => ({
        pr: i.pr,
        head_sha: i.head_sha,
        run_id: 100 + idx,
        run_attempt: 1,
      })),
    };
    const candidateFiles = items.map((i, idx) => ({
      additions: 1,
      deletions: 1,
      filename: i.paths[0],
      status: "modified",
      patch: `@@ -1,1 +1,1 @@\n-old-${idx}\n+new-fixed-${idx}`,
    }));
    const corrections = await worker["verifyCorrections"](
      batch,
      worker.client(repo),
      candidateFiles,
    );
    expect(corrections).toBeDefined();
    if (!corrections) throw Error("Missing corrections");
    expect([...corrections.sources.keys()]).toEqual(items.map((i) => i.pr));
    const { maxInFlight } = tracker.metrics();
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
  }
});
