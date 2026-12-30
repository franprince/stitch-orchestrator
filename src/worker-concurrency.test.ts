import { expect, test } from "bun:test";
import { baseChangedDuringCI } from "./auto-recovery";
import { inspectConcurrency, maxBatchSize } from "./batch-limits";
import { ApprovedWorker } from "./fixtures/approved-worker";
import type { API } from "./github";
import { fullName, Queue, type Repo } from "./queue";
import { reviewsUnchanged } from "./review/cloud-review";

import { type Batch, Worker } from "./worker";

const repo: Repo = "spoty-stats";
const workerInternal = {
  inputs: "inputs",
  inspectIndividualCandidate: "inspectIndividualCandidate",
  nextPlan: "nextPlan",
  useOriginal: "useOriginal",
  verifyCorrections: "verifyCorrections",
} as const;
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
  const inputsRes = await worker[workerInternal.inputs](batch, worker.client(repo));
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
    expect(await worker[workerInternal.inputs](batch, worker.client(repo))).toBe("stale");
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
    const res = await worker[workerInternal.inputs](batch, worker.client(repo));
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

  const res = await worker[workerInternal.inputs](child, worker.client(repo));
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
  await expect(worker2[workerInternal.inputs](pauseBatch, worker2.client(repo))).rejects.toThrow(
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

    await worker[workerInternal.useOriginal](batch, worker.client(repo), {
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

test("reviewsUnchanged() and Worker.verifyCorrections() execute with bounded concurrency", async () => {
  // 2. reviewsUnchanged() parallelizes githubFeedback() across items up to inspectConcurrency
  {
    const items = makeItems(8);
    const tracker = makeTrackedAPI((path) => {
      if (path.includes("/comments") || path.includes("/reviews")) return [];
      throw Error(`Unexpected path: ${path}`);
    });
    const feedback = await import("./review/github-review").then((m) =>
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
    const corrections = await worker[workerInternal.verifyCorrections](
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

function makeTimedWaveAPI(
  delayMs: number,
  handler: (path: string, method?: string, body?: unknown) => unknown,
) {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  let waves = 0;
  const log: { path: string; method: string }[] = [];
  const pendingResolvers: (() => void)[] = [];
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
        }, delayMs);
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
  };
}

function makePlannablePull(
  pr: number,
  headSha: string,
  createdAt: string,
  overrides: Record<string, any> = {},
) {
  return makePull(pr, headSha, {
    created_at: createdAt,
    changed_files: 1,
    additions: 10,
    deletions: 2,
    ...overrides,
  });
}

test("15-candidate nextPlan and fillPlan finish within 14 waves and 80ms at 5ms RTT with zero duplicate pulls/{num} fetches", async () => {
  const items = makeItems(maxBatchSize);
  const pulls = items.map((item, idx) =>
    makePlannablePull(item.pr, item.head_sha, new Date(Date.UTC(2026, 0, 1, 0, idx)).toISOString()),
  );

  const buildApi = () =>
    makeTimedWaveAPI(5, (path) => {
      if (path.startsWith("pulls?state=open")) return pulls;
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
      const filesMatch = path.match(/^pulls\/(\d+)\/files\?/);
      if (filesMatch) {
        const pr = Number(filesMatch[1]);
        const item = items.find((i) => i.pr === pr)!;
        return [{ filename: item.paths[0], status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }];
      }
      if (path.includes("/reviews?")) return [];
      const pullMatch = path.match(/^pulls\/(\d+)$/);
      if (pullMatch) {
        const pr = Number(pullMatch[1]);
        return pulls.find((p) => p.number === pr)!;
      }
      throw Error(`Unexpected path: ${path}`);
    });

  // 1. 15 manual priority candidates in nextPlan()
  {
    const tracker = buildApi();
    const q = new Queue(":memory:");
    const worker = new ApprovedWorker(q, () => tracker.api);
    worker.controls.change(
      new URLSearchParams({
        action: "save",
        revision: String(worker.controls.read().revision),
        limit: "15",
        batchSize: String(maxBatchSize),
      }),
      [repo],
    );
    for (const item of items) {
      worker.requests.enqueue({ repo, num: item.pr, sha: item.head_sha });
    }

    const t0 = performance.now();
    const plan = await worker[workerInternal.nextPlan](repo);
    const elapsedMs = performance.now() - t0;

    expect(plan?.items.map((i) => i.pr)).toEqual(items.map((i) => i.pr));
    const { waves, maxInFlight, log } = tracker.metrics();
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
    expect(waves).toBeLessThanOrEqual(14);
    expect(waves * 5).toBeLessThan(80);
    expect(elapsedMs).toBeLessThan(250);
    for (const item of items) {
      const pullFetches = log.filter((c) => c.method === "GET" && c.path === `pulls/${item.pr}`);
      expect(pullFetches).toHaveLength(1);
    }
  }

  // 2. 15 queued candidates in plan()/fillPlan()
  {
    const tracker = buildApi();
    const q = new Queue(":memory:");
    const worker = new ApprovedWorker(q, () => tracker.api);
    worker.controls.change(
      new URLSearchParams({
        action: "save",
        revision: String(worker.controls.read().revision),
        limit: "15",
        batchSize: String(maxBatchSize),
      }),
      [repo],
    );

    const t0 = performance.now();
    const plan = await worker.plan(repo);
    const elapsedMs = performance.now() - t0;

    expect(plan?.items.map((i) => i.pr)).toEqual(items.map((i) => i.pr));
    const { waves, maxInFlight, log } = tracker.metrics();
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(inspectConcurrency);
    expect(waves).toBeLessThanOrEqual(14);
    expect(waves * 5).toBeLessThan(80);
    expect(elapsedMs).toBeLessThan(250);
    for (const item of items) {
      const pullFetches = log.filter((c) => c.method === "GET" && c.path === `pulls/${item.pr}`);
      expect(pullFetches).toHaveLength(1);
    }
  }
});

test("single-candidate nextPlan stops dispatching remaining candidates once higher-priority winner is confirmed", async () => {
  const items = makeItems(maxBatchSize);
  const pulls = items.map((item, idx) =>
    makePlannablePull(
      item.pr,
      item.head_sha,
      new Date(Date.UTC(2026, 0, 1, 0, idx)).toISOString(),
      // Mark PR #101 (index 1) with auto_merge so if it were committed out of order it would be rejected.
      idx === 1 ? { auto_merge: { enabled_by: { login: "owner" } } } : {},
    ),
  );
  const fetchedPulls: number[] = [];

  const api: API = async (path) => {
    if (path.startsWith("pulls?state=open")) return pulls;
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
    if (path.includes("/reviews?")) return [];
    const filesMatch = path.match(/^pulls\/(\d+)\/files\?/);
    if (filesMatch) {
      const pr = Number(filesMatch[1]);
      const item = items.find((i) => i.pr === pr)!;
      return [{ filename: item.paths[0], status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }];
    }
    const pullMatch = path.match(/^pulls\/(\d+)$/);
    if (pullMatch) {
      const pr = Number(pullMatch[1]);
      fetchedPulls.push(pr);
      // Let candidate 1 resolve faster than candidate 0 to verify deferred side effects.
      await Bun.sleep(pr === items[1].pr ? 1 : 8);
      return pulls.find((p) => p.number === pr)!;
    }
    throw Error(`Unexpected path: ${path}`);
  };

  const q = new Queue(":memory:");
  const worker = new ApprovedWorker(q, () => api);
  worker.controls.change(
    new URLSearchParams({
      action: "save",
      revision: String(worker.controls.read().revision),
      limit: "6",
      batchSize: "1",
    }),
    [repo],
  );
  for (const item of items) {
    worker.requests.enqueue({ repo, num: item.pr, sha: item.head_sha });
  }

  const plan = await worker[workerInternal.nextPlan](repo);
  expect(plan?.items.map((i) => i.pr)).toEqual([items[0].pr]);
  // Candidates beyond the initial concurrency window must never be dispatched.
  expect(fetchedPulls.length).toBeLessThanOrEqual(inspectConcurrency);
  expect(fetchedPulls.some((pr) => pr >= items[inspectConcurrency].pr)).toBeFalse();
  // Candidate 1 must NOT have been rejected in SQLite since candidate 0 won ahead of it.
  expect(worker.requests.pending(repo).some((r) => r.num === items[1].pr)).toBeTrue();
});

test("nextPlan + priority fillPlan reuses pulls/{num} cache with at most one fetch per (repo, pr, sha) and deterministic out-of-order selection", async () => {
  const items = makeItems(8);
  // Assign creation times so FIFO order is items[2], items[3], items[4], items[5], items[6], items[7]
  // while items[0] and items[1] are manual priority requests.
  const pulls = items.map((item, idx) =>
    makePlannablePull(item.pr, item.head_sha, new Date(Date.UTC(2026, 0, 1, 0, idx)).toISOString()),
  );
  const pullFetchCounts = new Map<number, number>();

  const api: API = async (path) => {
    if (path.startsWith("pulls?state=open")) return pulls;
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
    if (path.includes("/reviews?")) return [];
    const filesMatch = path.match(/^pulls\/(\d+)\/files\?/);
    if (filesMatch) {
      const pr = Number(filesMatch[1]);
      const item = items.find((i) => i.pr === pr)!;
      // Inverted delays so higher PR numbers complete much faster than lower PR numbers.
      const idx = items.findIndex((i) => i.pr === pr);
      await Bun.sleep((items.length - idx) * 4);
      return [{ filename: item.paths[0], status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }];
    }
    const pullMatch = path.match(/^pulls\/(\d+)$/);
    if (pullMatch) {
      const pr = Number(pullMatch[1]);
      pullFetchCounts.set(pr, (pullFetchCounts.get(pr) ?? 0) + 1);
      const idx = items.findIndex((i) => i.pr === pr);
      await Bun.sleep((items.length - idx) * 3);
      return pulls.find((p) => p.number === pr)!;
    }
    throw Error(`Unexpected path: ${path}`);
  };

  const q = new Queue(":memory:");
  const worker = new ApprovedWorker(q, () => api);
  worker.controls.change(
    new URLSearchParams({
      action: "save",
      revision: String(worker.controls.read().revision),
      limit: "6",
      batchSize: "6",
    }),
    [repo],
  );
  // Queue items[1] first, then items[0] so manual priority order is [items[1], items[0]]
  // followed by FIFO queued candidates [items[2], items[3], items[4], items[5]].
  worker.requests.enqueue({ repo, num: items[1].pr, sha: items[1].head_sha });
  worker.requests.enqueue({ repo, num: items[0].pr, sha: items[0].head_sha });

  const plan = await worker[workerInternal.nextPlan](repo);
  expect(plan?.items.map((i) => i.pr)).toEqual([
    items[1].pr,
    items[0].pr,
    items[2].pr,
    items[3].pr,
    items[4].pr,
    items[5].pr,
  ]);
  for (const [pr, count] of pullFetchCounts) {
    expect(count, `PR #${pr} fetched ${count} times`).toBe(1);
  }
});

test("re-reads pulls/{num} once when mergeable is null in individual inspection and priority fillPlan, and fetches once when defined", async () => {
  const items = makeItems(3);

  const runScenario = async (mode: "individual" | "individual-first" | "priority-fill") => {
    const pulls = items.map((item, idx) =>
      makePlannablePull(
        item.pr,
        item.head_sha,
        new Date(Date.UTC(2026, 0, 1, 0, idx)).toISOString(),
      ),
    );
    const conflictPr = mode === "individual-first" ? items[0].pr : items[1].pr;
    const pullFetchCounts = new Map<number, number>();

    const api: API = async (path) => {
      if (path.startsWith("pulls?state=open")) return pulls;
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
      if (path.includes("/reviews?")) return [];
      const filesMatch = path.match(/^pulls\/(\d+)\/files\?/);
      if (filesMatch) {
        const pr = Number(filesMatch[1]);
        const item = items.find((i) => i.pr === pr)!;
        return [{ filename: item.paths[0], status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }];
      }
      const pullMatch = path.match(/^pulls\/(\d+)$/);
      if (pullMatch) {
        const pr = Number(pullMatch[1]);
        const count = (pullFetchCounts.get(pr) ?? 0) + 1;
        pullFetchCounts.set(pr, count);
        const base = pulls.find((p) => p.number === pr)!;
        if (pr === conflictPr) {
          return count === 1
            ? { ...base, mergeable: null, mergeable_state: "unknown" }
            : { ...base, mergeable: false, mergeable_state: "dirty" };
        }
        return base;
      }
      throw Error(`Unexpected path: ${path}`);
    };

    const q = new Queue(":memory:");
    const worker = new ApprovedWorker(q, () => api);
    worker.controls.change(
      new URLSearchParams({
        action: "save",
        revision: String(worker.controls.read().revision),
        limit: "6",
        batchSize: "6",
      }),
      [repo],
    );

    if (mode === "priority-fill") {
      worker.requests.enqueue({ repo, num: items[0].pr, sha: items[0].head_sha });
    } else {
      for (const item of items) {
        worker.requests.enqueue({ repo, num: item.pr, sha: item.head_sha });
      }
    }

    const plan = await worker[workerInternal.nextPlan](repo);
    return { plan, pullFetchCounts };
  };

  // 1. Individual inspection: second manual PR returns mergeable=null then dirty -> not grouped
  {
    const { plan, pullFetchCounts } = await runScenario("individual");
    expect(plan?.items.map((i) => i.pr)).toEqual([items[0].pr, items[2].pr]);
    expect(pullFetchCounts.get(items[0].pr)).toBe(1);
    expect(pullFetchCounts.get(items[1].pr)).toBe(2);
    expect(pullFetchCounts.get(items[2].pr)).toBe(1);
  }

  // 2. Individual inspection: first manual PR returns mergeable=null then dirty -> standalone conflict, not grouped
  {
    const { plan, pullFetchCounts } = await runScenario("individual-first");
    expect(plan?.items.map((i) => i.pr)).toEqual([items[0].pr]);
    expect(plan?.items[0]?.conflict).toBeTrue();
    expect(pullFetchCounts.get(items[0].pr)).toBe(2);
  }

  // 3. Priority fillPlan: queued sibling returns mergeable=null then dirty -> not grouped
  {
    const { plan, pullFetchCounts } = await runScenario("priority-fill");
    expect(plan?.items.map((i) => i.pr)).toEqual([items[0].pr, items[2].pr]);
    expect(pullFetchCounts.get(items[0].pr)).toBe(1);
    expect(pullFetchCounts.get(items[1].pr)).toBe(2);
    expect(pullFetchCounts.get(items[2].pr)).toBe(1);
  }
});

test("fillPlan runs scope checks in queue order and never starts one beyond a full batch", async () => {
  const pulls = makeItems(2).map((item, i) =>
    makePlannablePull(item.pr, item.head_sha, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()),
  );
  const inspected: number[] = [];
  const checked: number[] = [];
  class TrackingWorker extends Worker {
    protected override scope(_api: API, _repo: Repo, item: { pr: number }) {
      checked.push(item.pr);
      return "allow" as const;
    }
  }
  const api: API = async (path) => {
    if (path.startsWith("pulls?state=open")) return pulls;
    if (path === "branches/develop") return { commit: { sha: baseSha } };
    if (path.startsWith("actions/runs?")) return { total_count: 0, workflow_runs: [] };
    const pull = pulls.find((p) => path === "pulls/" + p.number);
    if (pull) return pull;
    if (path.includes("/files?")) {
      const pr = Number(path.split("/")[1]);
      inspected.push(pr);
      if (pr === pulls[0].number) await Bun.sleep(10);
      return [
        { filename: "src/file-" + pr + ".ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" },
      ];
    }
    throw Error("Unexpected path " + path);
  };
  const worker = new TrackingWorker(new Queue(":memory:"), () => api);
  worker.controls.change(
    new URLSearchParams({
      action: "save",
      revision: String(worker.controls.read().revision),
      limit: "15",
      batchSize: "1",
    }),
    [repo],
  );
  const plan = await worker.plan(repo);
  expect(plan?.items.map((i) => i.pr)).toEqual([pulls[0].number]);
  expect(inspected).toHaveLength(2);
  expect(checked).toEqual([pulls[0].number]);
});

test("inspectIndividualCandidate short-circuits pullReject before getBase and sourceCI, merges !parent/manual preflight, and defers sourceCI on recovery", async () => {
  const pr = 201;
  const headSha = sha("1");
  const oldBaseSha = sha("a");
  const newBaseSha = sha("b");

  const makeCtx = (
    pullOverrides: Record<string, unknown>,
    opts: {
      changesRequested?: boolean;
      onBase?: () => void;
      onRuns?: () => void;
    } = {},
  ) => {
    const pull = {
      ...makePlannablePull(pr, headSha, "2026-01-01T00:00:00Z", pullOverrides),
      created_at: "2026-01-01T00:00:00Z",
    };
    let baseCalls = 0;
    let runsCalls = 0;
    const events: string[] = [];
    const api: API = async (path) => {
      if (path === `pulls/${pr}`) return pull;
      if (path.startsWith(`pulls/${pr}/files?`)) {
        return [{ filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }];
      }
      if (path.startsWith(`pulls/${pr}/reviews?`)) {
        events.push("reviews");
        return opts.changesRequested
          ? [{ state: "CHANGES_REQUESTED", author_association: "OWNER", user: { id: 1 } }]
          : [];
      }
      if (path.startsWith("actions/runs?")) {
        runsCalls++;
        events.push("sourceCI");
        opts.onRuns?.();
        return { total_count: 0, workflow_runs: [] };
      }
      throw Error(`Unexpected path: ${path}`);
    };
    const open = {
      rows: [pull],
      hasIntegrating: () => false,
      integrating: () => false,
    };
    const ctx = {
      api,
      pullCache: new Map(),
      getBase: async () => {
        baseCalls++;
        events.push("getBase");
        opts.onBase?.();
        return newBaseSha;
      },
      checkPriorReady: async () => true,
    };
    return {
      open,
      ctx,
      counts: () => ({ baseCalls, runsCalls, events }),
    };
  };

  const request = { repo, num: pr, sha: headSha, manual: true, created: Date.now() };

  // 1. pullReject short-circuits before getBase() and sourceCI()
  {
    const worker = new ApprovedWorker(new Queue(":memory:"));
    const { open, ctx, counts } = makeCtx({ auto_merge: { enabled_by: { login: "owner" } } });
    const res = await worker[workerInternal.inspectIndividualCandidate](
      request,
      undefined,
      true,
      open,
      ctx,
    );
    expect(res).toEqual({
      kind: "reject",
      reason: "GitHub tiene activado el auto-merge del PR.",
    });
    expect(counts().baseCalls).toBe(0);
    expect(counts().runsCalls).toBe(0);
  }
  {
    const worker = new ApprovedWorker(new Queue(":memory:"));
    const { open, ctx, counts } = makeCtx(
      { auto_merge: { enabled_by: { login: "owner" } } },
      { changesRequested: true },
    );
    const res = await worker[workerInternal.inspectIndividualCandidate](
      request,
      undefined,
      true,
      open,
      ctx,
    );
    expect(res).toEqual({
      kind: "reject",
      reason: "GitHub registra cambios solicitados.",
    });
    expect(counts().baseCalls).toBe(0);
    expect(counts().runsCalls).toBe(0);
  }

  // 2. Merged !parent and manual (!needsBaseForPC) branches run preflight and reject on CHANGES_REQUESTED
  const nonPcParent: Batch = {
    repo,
    id: "parent-non-pc",
    base_sha: oldBaseSha,
    state: "hold",
    started: Date.now(),
    pr,
    head: headSha,
    attempt: 1,
    items: [{ pr, head_sha: headSha, paths: ["src/a.ts"] }],
  };
  for (const parent of [undefined, nonPcParent]) {
    const worker = new ApprovedWorker(new Queue(":memory:"));
    const ok = makeCtx({});
    const ready = await worker[workerInternal.inspectIndividualCandidate](
      request,
      parent,
      true,
      ok.open,
      ok.ctx,
    );
    expect(ready.kind).toBe("ready");
    expect(ok.counts().baseCalls).toBe(1);
    expect(ok.counts().runsCalls).toBe(1);

    const blocked = makeCtx({}, { changesRequested: true });
    const rejected = await worker[workerInternal.inspectIndividualCandidate](
      request,
      parent,
      true,
      blocked.open,
      blocked.ctx,
    );
    expect(rejected).toEqual({
      kind: "reject",
      reason: "GitHub registra cambios solicitados.",
    });
  }

  // 3. Recovery fallthrough defers sourceCI() until after getBase() and skips it when rejected early
  const pcParent: Batch = {
    repo,
    id: "parent-pc",
    base_sha: oldBaseSha,
    state: "hold",
    message: baseChangedDuringCI,
    started: Date.now(),
    pr,
    head: headSha,
    attempt: 1,
    reviewVerdict: "ok",
    session: "cse_1",
    direct: {
      branch: `stitch/pr-${pr}`,
      result: headSha,
      tree: sha("t"),
      ci: { after: 0, start: 0, pending: false },
    },
    pc: { run: 77, attempt: 1, checkIds: [1] },
    items: [{ pr, head_sha: headSha, paths: ["src/a.ts"] }],
  };
  {
    const worker = new ApprovedWorker(new Queue(":memory:"));
    const rejectedCtx = makeCtx({}, { changesRequested: true });
    const res = await worker[workerInternal.inspectIndividualCandidate](
      request,
      pcParent,
      true,
      rejectedCtx.open,
      rejectedCtx.ctx,
    );
    expect(res).toEqual({
      kind: "reject",
      reason: "GitHub registra cambios solicitados.",
    });
    expect(rejectedCtx.counts().baseCalls).toBe(1);
    expect(rejectedCtx.counts().runsCalls).toBe(0);
  }
  {
    const worker = new ApprovedWorker(new Queue(":memory:"));
    const okCtx = makeCtx({});
    const res = await worker[workerInternal.inspectIndividualCandidate](
      request,
      pcParent,
      true,
      okCtx.open,
      okCtx.ctx,
    );
    expect(res.kind).toBe("ready");
    if (res.kind === "ready") {
      expect(res.previousPC).toEqual({
        base: oldBaseSha,
        head: headSha,
        branch: `stitch/pr-${pr}`,
        run: 77,
        attempt: 1,
      });
    }
    const { baseCalls, runsCalls, events } = okCtx.counts();
    expect(baseCalls).toBe(1);
    expect(runsCalls).toBe(1);
    expect(events.indexOf("getBase")).toBeLessThan(events.indexOf("sourceCI"));
  }
});
