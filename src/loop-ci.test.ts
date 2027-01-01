import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { dependencyCI } from "./dependency-ci";
import { type LoopPullAPI, loopPullAPI } from "./github";
import { confirmChecks, pendingChecks } from "./loop-checks";
import { loopCI } from "./loop-ci";
import { canUpgradeCI, loopFallback, managedWorkflow, trustedCI } from "./managed-ci";
import { nativeRequest, pushOnly } from "./native-ci";
import { pcQueueStatus } from "./pc-status";

const token = process.env.GITHUB_TOKEN;
afterEach(() => {
  if (token === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = token;
});

const sha = "a".repeat(40),
  base = "b".repeat(40),
  branch = "stitch/repair";
function setup() {
  process.env.GITHUB_TOKEN = "unit-test";
  const commit = { oid: sha, status: null, statusCheckRollup: null };
  const pr = {
    number: 52,
    state: "OPEN",
    isDraft: false,
    baseRefName: "develop",
    headRefName: branch,
    headRefOid: sha,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    commits: { nodes: [{ commit }] },
  };
  const repository = {
    nameWithOwner: "franprince/imported",
    pullRequest: pr,
    ref: { target: { oid: base } },
  };
  const result = { data: { repository } };
  const cfg = {
    calls: 0,
    workflows: 0,
    runs: 0,
    denial: 403,
    permission: true,
    statuses: false,
    checks: false,
  };
  const request = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/graphql") {
      cfg.calls++;
      const body = JSON.parse(String(init.body));
      expect(init.method).toBe("POST");
      expect(body.variables).toEqual({ repo: "imported", pr: 52 });
      expect(body.query).toStartWith("query ");
      return Response.json(result);
    }
    expect(init.method).toBe("GET");
    if (path.endsWith("/workflows"))
      return Response.json({
        total_count: cfg.workflows,
        workflows: cfg.workflows ? [{ path: ".github/workflows/ci.yml" }] : [],
      });
    if (path.endsWith("/runs"))
      return Response.json({ total_count: cfg.runs, workflow_runs: cfg.runs ? [{ id: 1 }] : [] });
    const checks = path.endsWith("/check-runs");
    if (checks && cfg.checks)
      return Response.json({
        total_count: 1,
        check_runs: [{ head_sha: sha, status: "completed", conclusion: "skipped" }],
      });
    if (!checks && cfg.statuses) return Response.json([{ state: "failure", context: "external" }]);
    return Response.json(
      {},
      {
        status: cfg.denial,
        headers: {
          "x-accepted-github-permissions": cfg.permission
            ? checks
              ? "checks=read"
              : "statuses=read"
            : "",
        },
      },
    );
  }) as typeof fetch;
  const verify = () =>
    loopCI(loopPullAPI("imported", 52, sha, request), "imported", 52, sha, base, branch);
  return { commit, pr, repository, result, cfg, verify, request };
}

test("restricted REST check reads require a complete, clean GitHub PR summary at the reviewed head and live base", async () => {
  const s = setup();
  expect(await s.verify()).toBe("absent");
  expect(s.cfg.calls).toBe(1);
  for (const change of [
    { headRefOid: base },
    { headRefName: "other" },
    { baseRefName: "other" },
    { number: 53 },
    { state: "CLOSED" },
    { mergeable: "UNKNOWN" },
    { mergeStateStatus: "UNSTABLE" },
    { isDraft: true },
    { commits: { nodes: [] } },
  ]) {
    const x = setup();
    Object.assign(x.pr, change);
    expect(await x.verify()).toBe("blocked");
  }
  for (const change of [
    { oid: base },
    { status: undefined },
    { status: { state: "SUCCESS" } },
    { statusCheckRollup: undefined },
    { statusCheckRollup: { state: "SUCCESS" } },
  ]) {
    const x = setup();
    Object.assign(x.commit, change);
    expect(await x.verify()).toBe("blocked");
  }
  const stale = setup();
  stale.repository.ref.target.oid = sha;
  expect(await stale.verify()).toBe("blocked");
  const partial = setup();
  Object.assign(partial.result, { errors: [{ type: "FORBIDDEN" }] });
  expect(await partial.verify()).toBe("blocked");
});

test("a refused check read cannot hide workflows, runs, independent checks, or other errors", async () => {
  for (const change of [
    { workflows: 1 },
    { runs: 1 },
    { statuses: true },
    { checks: true },
    { denial: 500 },
    { denial: 404 },
    { permission: false },
  ]) {
    const x = setup();
    Object.assign(x.cfg, change);
    expect(await x.verify()).toBe("blocked");
    expect(x.cfg.calls).toBe(0);
  }
});

const makeRun = (id: number, path: string, conclusion = "success", status = "completed") => ({
  id,
  path,
  event: "pull_request",
  head_sha: sha,
  head_branch: branch,
  head_repository: { full_name: "franprince/imported" },
  status,
  conclusion,
  pull_requests: [{ number: 52, base: { ref: "develop", sha: base }, head: { sha } }],
});

test("loopCI fetches unrelated workflows and run jobs in 2 waves with bounded concurrency and exact precedence", async () => {
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const makeJob = (runId: number, conclusion = "success") => ({
    run_id: runId,
    head_sha: sha,
    status: "completed",
    conclusion,
    name: "verify-" + runId,
  });

  // 4 unrelated workflows + 4 completed runs must complete in 2 sequential waves.
  const unrelatedPaths = [1, 2, 3, 4].map((i) => `.github/workflows/release-${i}.yml`);
  const runPaths = [1, 2, 3, 4].map((i) => `.github/workflows/ci-${i}.yml`);
  const runs = runPaths.map((p, i) => makeRun(10 + i, p));
  let active = 0;
  let maxActive = 0;
  let waves = 0;
  const waveSizes: number[] = [];
  let currentWave = 0;
  const tracked = async <T>(fn: () => T): Promise<T> => {
    if (active === 0) {
      waves++;
      currentWave = 0;
    }
    active++;
    currentWave++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    try {
      return fn();
    } finally {
      active--;
      if (active === 0) waveSizes.push(currentWave);
    }
  };
  const twoWaveApi = (path: string) =>
    tracked(() => {
      if (path === "actions/workflows?per_page=100")
        return {
          total_count: 8,
          workflows: [...unrelatedPaths, ...runPaths].map((p) => ({ path: p })),
        };
      if (path.startsWith("actions/runs?")) return { total_count: 4, workflow_runs: runs };
      if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
      if (path.includes("/statuses?")) return [];
      if (path.startsWith("contents/.github/workflows/release-"))
        return { encoding: "base64", content: b64("on: [release]") };
      const match = /^actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (match) {
        const id = Number(match[1]);
        return { total_count: 1, jobs: [makeJob(id)] };
      }
      throw Error("Unexpected path " + path);
    });
  expect(await loopCI(twoWaveApi, "imported", 52, sha, base, branch)).toBe("passed");
  expect(waves).toBe(2);
  expect(waveSizes).toEqual([4, 8]);
  expect(maxActive).toBe(8);

  // A job in another green workflow cannot satisfy the configured one.
  const configured = (job: string) =>
    loopCI(twoWaveApi, "imported", 52, sha, base, branch, undefined, false, {
      IMPORTED_CI_WORKFLOW: "ci-1.yml",
      IMPORTED_CI_JOBS: job,
    });
  expect(await configured("verify-11")).toBe("blocked");
  expect(await configured("verify-10")).toBe("passed");

  // Bounded concurrency caps in-flight Wave 2 requests when there are >8 items.
  const manyUnrelated = Array.from({ length: 6 }, (_, i) => `.github/workflows/u-${i}.yml`);
  const manyRuns = Array.from({ length: 6 }, (_, i) =>
    makeRun(20 + i, `.github/workflows/r-${i}.yml`),
  );
  let cappedActive = 0;
  let cappedMax = 0;
  const cappedApi = async (path: string) => {
    const isWave2 = path.startsWith("contents/") || path.includes("/jobs?");
    if (isWave2) {
      cappedActive++;
      cappedMax = Math.max(cappedMax, cappedActive);
      await new Promise((r) => setTimeout(r, 10));
    }
    try {
      if (path === "actions/workflows?per_page=100")
        return {
          total_count: 12,
          workflows: [...manyUnrelated, ...manyRuns.map((r) => r.path)].map((p) => ({ path: p })),
        };
      if (path.startsWith("actions/runs?")) return { total_count: 6, workflow_runs: manyRuns };
      if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
      if (path.includes("/statuses?")) return [];
      if (path.startsWith("contents/"))
        return { encoding: "base64", content: b64("on: [workflow_dispatch]") };
      const match = /^actions\/runs\/(\d+)\/jobs\?/.exec(path);
      if (match) return { total_count: 1, jobs: [makeJob(Number(match[1]))] };
      throw Error("Unexpected path " + path);
    } finally {
      if (isWave2) cappedActive--;
    }
  };
  expect(await loopCI(cappedApi, "imported", 52, sha, base, branch)).toBe("passed");
  expect(cappedMax).toBeLessThanOrEqual(8);
  expect(cappedMax).toBeGreaterThan(1);

  // Synchronous pre-check skips Wave 2 fetches when a latest run is still in progress.
  let wave2Calls = 0;
  const incompleteApi = async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 2,
        workflows: [{ path: ".github/workflows/u.yml" }, { path: ".github/workflows/ci.yml" }],
      };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 1,
        workflow_runs: [makeRun(30, ".github/workflows/ci.yml", "success", "in_progress")],
      };
    if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/statuses?")) return [];
    wave2Calls++;
    return {};
  };
  expect(await loopCI(incompleteApi, "imported", 52, sha, base, branch)).toBe("blocked");
  expect(wave2Calls).toBe(0);

  // Precedence: missing PR-triggered workflow beats a failed run; otherwise first run verdict wins.
  const precedenceApi =
    (missingTrigger: string, jobConclusions: [string, string], runConclusions: [string, string]) =>
    async (path: string) => {
      if (path === "actions/workflows?per_page=100")
        return {
          total_count: 3,
          workflows: [
            { path: ".github/workflows/extra.yml" },
            { path: ".github/workflows/first.yml" },
            { path: ".github/workflows/second.yml" },
          ],
        };
      if (path.startsWith("actions/runs?"))
        return {
          total_count: 2,
          workflow_runs: [
            makeRun(41, ".github/workflows/first.yml", runConclusions[0]),
            makeRun(42, ".github/workflows/second.yml", runConclusions[1]),
          ],
        };
      if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
      if (path.includes("/statuses?")) return [];
      if (path.startsWith("contents/"))
        return { encoding: "base64", content: b64(`on: [${missingTrigger}]`) };
      if (path.includes("/41/jobs?"))
        return { total_count: 1, jobs: [makeJob(41, jobConclusions[0])] };
      if (path.includes("/42/jobs?"))
        return { total_count: 1, jobs: [makeJob(42, jobConclusions[1])] };
      throw Error("Unexpected path " + path);
    };
  expect(
    await loopCI(
      precedenceApi("pull_request", ["failure", "success"], ["failure", "success"]),
      "imported",
      52,
      sha,
      base,
      branch,
    ),
  ).toBe("blocked");
  expect(
    await loopCI(
      precedenceApi("release", ["failure", "skipped"], ["failure", "success"]),
      "imported",
      52,
      sha,
      base,
      branch,
    ),
  ).toBe("failed");
  expect(
    await loopCI(
      precedenceApi("release", ["skipped", "failure"], ["success", "failure"]),
      "imported",
      52,
      sha,
      base,
      branch,
    ),
  ).toBe("blocked");

  // Precedence with queued later run: an earlier failed run still returns "failed".
  let queuedJobsFetched = false;
  const queuedSecondApi =
    (firstConclusion: string, firstJobConclusion: string) => async (path: string) => {
      if (path === "actions/workflows?per_page=100")
        return {
          total_count: 2,
          workflows: [
            { path: ".github/workflows/first.yml" },
            { path: ".github/workflows/second.yml" },
          ],
        };
      if (path.startsWith("actions/runs?"))
        return {
          total_count: 2,
          workflow_runs: [
            makeRun(51, ".github/workflows/first.yml", firstConclusion, "completed"),
            makeRun(52, ".github/workflows/second.yml", "", "queued"),
          ],
        };
      if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
      if (path.includes("/statuses?")) return [];
      if (path.includes("/51/jobs?"))
        return { total_count: 1, jobs: [makeJob(51, firstJobConclusion)] };
      if (path.includes("/52/jobs?")) {
        queuedJobsFetched = true;
        return { total_count: 0, jobs: [] };
      }
      throw Error("Unexpected path " + path);
    };
  expect(
    await loopCI(queuedSecondApi("failure", "failure"), "imported", 52, sha, base, branch),
  ).toBe("failed");
  expect(queuedJobsFetched).toBe(false);
  expect(
    await loopCI(queuedSecondApi("success", "success"), "imported", 52, sha, base, branch),
  ).toBe("blocked");

  // A later job-read error must not hide an earlier failure, but still throws if earlier runs pass.
  const laterReadErrorApi =
    (firstConclusion: string, firstJobConclusion: string) => async (path: string) => {
      if (path === "actions/workflows?per_page=100")
        return {
          total_count: 2,
          workflows: [
            { path: ".github/workflows/first.yml" },
            { path: ".github/workflows/second.yml" },
          ],
        };
      if (path.startsWith("actions/runs?"))
        return {
          total_count: 2,
          workflow_runs: [
            makeRun(61, ".github/workflows/first.yml", firstConclusion, "completed"),
            makeRun(62, ".github/workflows/second.yml", "success", "completed"),
          ],
        };
      if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
      if (path.includes("/statuses?")) return [];
      if (path.includes("/61/jobs?")) {
        await new Promise((r) => setTimeout(r, 10));
        return { total_count: 1, jobs: [makeJob(61, firstJobConclusion)] };
      }
      if (path.includes("/62/jobs?")) throw Error("later jobs read failed");
      throw Error("Unexpected path " + path);
    };
  expect(
    await loopCI(laterReadErrorApi("failure", "failure"), "imported", 52, sha, base, branch),
  ).toBe("failed");
  await expect(
    loopCI(laterReadErrorApi("success", "success"), "imported", 52, sha, base, branch),
  ).rejects.toThrow("later jobs read failed");
});

test("loopCI returns blocked when a failed workflow is rerun between reads", async () => {
  const repo = "private-rerun-test";
  const ownerRepo = `franprince/${repo}`;
  const pr = 88;
  const run = {
    id: 500,
    run_attempt: 1,
    path: ".github/workflows/ci-0.yml",
    event: "pull_request",
    head_sha: sha,
    head_branch: branch,
    head_repository: { full_name: ownerRepo, private: true },
    actor: { login: "franprince" },
    status: "completed",
    conclusion: "failure",
    pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
  };
  const failedAttempt1Job = {
    id: 1500,
    name: "Verify 0",
    run_id: 500,
    run_attempt: 1,
    head_sha: sha,
    status: "completed",
    conclusion: "failure",
    runner_id: 42,
    runner_name: "hosted",
    labels: ["ubuntu-latest"],
    steps: [
      {
        name: "Run tests",
        conclusion: "failure",
        started_at: "2026-12-24T00:00:00Z",
        completed_at: "2026-12-24T00:00:10Z",
      },
    ],
  };

  // 1. Rerun happens between nativeRequest's attempt-1 jobs read and dependencyCI's latest jobs read.
  const jobCalls: string[] = [];
  const rerunBetweenJobsApi: LoopPullAPI = async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 1,
        workflows: [{ path: ".github/workflows/ci-0.yml", state: "active" }],
      };
    if (path.startsWith("actions/runs?")) return { total_count: 1, workflow_runs: [run] };
    if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/statuses?")) return [];
    if (path === "actions/runs/500/attempts/1/jobs?per_page=100") {
      jobCalls.push(path);
      return { total_count: 1, jobs: [failedAttempt1Job] };
    }
    if (path === "actions/runs/500/jobs?per_page=100") {
      jobCalls.push(path);
      return {
        total_count: 1,
        jobs: [
          {
            ...failedAttempt1Job,
            id: 1501,
            run_attempt: 2,
            status: "in_progress",
            conclusion: null,
          },
        ],
      };
    }
    throw Error(`Unexpected path: ${path}`);
  };
  const db1 = new Database(":memory:");
  expect(
    await loopCI(
      rerunBetweenJobsApi,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(db1, repo, pr, branch, sha, base),
    ),
  ).toBe("blocked");
  expect(jobCalls).toEqual([
    "actions/runs/500/attempts/1/jobs?per_page=100",
    "actions/runs/500/jobs?per_page=100",
  ]);
  expect(loopFallback(db1, repo, pr, branch, sha, base).previous).toBeUndefined();

  // 1b. Rerun completes on attempt 2 between attempt-1 jobs read and latest jobs read.
  const completedRerunJobCalls: string[] = [];
  let completedRerunConfirmGreenCalls = 0;
  const completedRerunBetweenJobsApi: LoopPullAPI = async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 1,
        workflows: [{ path: ".github/workflows/ci-0.yml", state: "active" }],
      };
    if (path.startsWith("actions/runs?")) return { total_count: 1, workflow_runs: [run] };
    if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/statuses?")) return [];
    if (path === "actions/runs/500/attempts/1/jobs?per_page=100") {
      completedRerunJobCalls.push(path);
      return { total_count: 1, jobs: [failedAttempt1Job] };
    }
    if (path === "actions/runs/500/jobs?per_page=100") {
      completedRerunJobCalls.push(path);
      return {
        total_count: 1,
        jobs: [
          {
            ...failedAttempt1Job,
            id: 1502,
            run_attempt: 2,
            status: "completed",
            conclusion: "success",
            steps: [{ name: "Run tests", conclusion: "success" }],
          },
        ],
      };
    }
    throw Error(`Unexpected path: ${path}`);
  };
  completedRerunBetweenJobsApi.confirmGreen = async () => {
    completedRerunConfirmGreenCalls++;
    return true;
  };
  const db1b = new Database(":memory:");
  expect(
    await loopCI(
      completedRerunBetweenJobsApi,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(db1b, repo, pr, branch, sha, base),
    ),
  ).toBe("blocked");
  expect(completedRerunJobCalls).toEqual([
    "actions/runs/500/attempts/1/jobs?per_page=100",
    "actions/runs/500/jobs?per_page=100",
  ]);
  expect(completedRerunConfirmGreenCalls).toBe(0);

  // 2. Rerun happens between loopCI's initial runs read and dependencyCI's fresh runs read.
  let runsReads = 0;
  let rerunJobsReads = 0;
  const rerunBetweenRunsApi: LoopPullAPI = async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 1,
        workflows: [{ path: ".github/workflows/ci-0.yml", state: "active" }],
      };
    if (path.startsWith("actions/runs?")) {
      runsReads++;
      return {
        total_count: 1,
        workflow_runs: [
          runsReads === 1
            ? run
            : { ...run, run_attempt: 2, status: "in_progress", conclusion: null },
        ],
      };
    }
    if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/statuses?")) return [];
    if (path === "actions/runs/500/attempts/1/jobs?per_page=100") {
      rerunJobsReads++;
      return { total_count: 1, jobs: [failedAttempt1Job] };
    }
    if (path === "actions/runs/500/jobs?per_page=100") {
      rerunJobsReads++;
      return { total_count: 1, jobs: [failedAttempt1Job] };
    }
    throw Error(`Unexpected path: ${path}`);
  };
  const db2 = new Database(":memory:");
  expect(
    await loopCI(
      rerunBetweenRunsApi,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(db2, repo, pr, branch, sha, base),
    ),
  ).toBe("blocked");
  expect(runsReads).toBe(2);
  expect(rerunJobsReads).toBe(0);

  // 3. Workflow catalog changes between loopCI's initial catalog read and dependencyCI's fresh catalog read.
  let catalogReads = 0;
  let catalogJobsReads = 0;
  let confirmGreenCalls = 0;
  const catalogChangeApi: LoopPullAPI = async (path: string) => {
    if (path === "actions/workflows?per_page=100") {
      catalogReads++;
      return {
        total_count: 1,
        workflows: [
          {
            path: ".github/workflows/ci-0.yml",
            state: catalogReads === 1 ? "active" : "disabled_manually",
          },
        ],
      };
    }
    if (path.startsWith("actions/runs?"))
      return { total_count: 1, workflow_runs: [{ ...run, conclusion: "success" }] };
    if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/statuses?")) return [];
    if (path === "actions/runs/500/jobs?per_page=100") {
      catalogJobsReads++;
      return {
        total_count: 1,
        jobs: [
          {
            ...failedAttempt1Job,
            conclusion: "success",
            steps: [{ name: "Run tests", conclusion: "success" }],
          },
        ],
      };
    }
    throw Error(`Unexpected path: ${path}`);
  };
  catalogChangeApi.confirmGreen = async () => {
    confirmGreenCalls++;
    return true;
  };
  const db3 = new Database(":memory:");
  expect(
    await loopCI(
      catalogChangeApi,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(db3, repo, pr, branch, sha, base),
    ),
  ).toBe("blocked");
  expect(catalogReads).toBe(2);
  expect(catalogJobsReads).toBe(0);
  expect(confirmGreenCalls).toBe(0);
});

test("CI gate control modules stay free of memoization and speculative concurrent rewrites", async () => {
  // 1. Static scope guard across merge-enabling CI control modules.
  const gateSources = {
    "dependency-ci.ts": await Bun.file(new URL("./dependency-ci.ts", import.meta.url)).text(),
    "native-ci.ts": await Bun.file(new URL("./native-ci.ts", import.meta.url)).text(),
    "managed-ci.ts": await Bun.file(new URL("./managed-ci.ts", import.meta.url)).text(),
  };
  const forbiddenPatterns = [
    /from\s+["']\.\/concurrency["']/,
    /\b(mapWithConcurrency|createLimiter)\b/,
    /\b(NativeCIMemo|createNativeCIMemo|PrefetchedCI|fetchRunJobs)\b/,
    /\bPromise\.allSettled\b/,
  ];
  for (const [, source] of Object.entries(gateSources)) {
    for (const pattern of forbiddenPatterns) {
      expect(source).not.toMatch(pattern);
    }
  }
  const nativeExports = Array.from(
    gateSources["native-ci.ts"].matchAll(
      /^export\s+(?:async\s+)?(?:function|const|let|var|type|interface|class)\s+(\w+)/gm,
    ),
    (match) => match[1],
  ).sort();
  expect(nativeExports).toEqual(["nativeRequest", "nativeResult", "pushOnly"]);

  const loopCISource = await Bun.file(new URL("./loop-ci.ts", import.meta.url)).text();
  expect(loopCISource.replace(/\s/g, "")).toContain(
    "dependencyCI(api,{repo,pr:num,head,base,branch},fallback.previous,[],policy",
  );

  const trustedCISection = gateSources["managed-ci.ts"].match(
    /export async function trustedCI[\s\S]*?\n\}/,
  )?.[0];
  expect(trustedCISection).toBeDefined();
  expect(trustedCISection).not.toMatch(/\bPromise\.all\b/);

  const definitionSection = gateSources["native-ci.ts"].match(
    /async function definition[\s\S]*?\n\}/,
  )?.[0];
  expect(definitionSection).toBeDefined();
  expect(definitionSection).not.toMatch(/\bPromise\.all\b/);

  // 2. trustedCI must not speculatively read head when base fails trust validation.
  const trustedCalls: string[] = [];
  const untrustedBaseApi: LoopPullAPI = async (path: string) => {
    trustedCalls.push(path);
    if (path === `contents/${managedWorkflow}?ref=${base}`) {
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from("name: untrusted\n").toString("base64"),
        sha: "1".repeat(40),
      };
    }
    throw Error(`Unexpected speculative read: ${path}`);
  };
  expect(await trustedCI(untrustedBaseApi, base, sha)).toBe(false);
  expect(trustedCalls).toEqual([`contents/${managedWorkflow}?ref=${base}`]);

  // 3. nativeRequest must stop before fetching later run jobs once an earlier run is not billing-refused.
  const repo = "private-scope-test";
  const ownerRepo = `franprince/${repo}`;
  const pr = 91;
  const makePrivateRun = (id: number, path: string) => ({
    id,
    run_attempt: 1,
    path,
    event: "pull_request",
    head_sha: sha,
    head_branch: branch,
    head_repository: { full_name: ownerRepo, private: true },
    actor: { login: "franprince" },
    status: "completed",
    conclusion: "failure",
    pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
  });
  const nativeCalls: string[] = [];
  const nativeShortCircuitApi: LoopPullAPI = async (path: string) => {
    nativeCalls.push(path);
    if (path === "actions/runs/601/attempts/1/jobs?per_page=100") {
      return {
        total_count: 1,
        jobs: [
          {
            id: 1601,
            name: "Verify 1",
            run_id: 601,
            run_attempt: 1,
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            runner_id: 7,
            runner_name: "hosted",
            labels: ["ubuntu-latest"],
          },
        ],
      };
    }
    throw Error(`Unexpected speculative read: ${path}`);
  };
  expect(
    await nativeRequest(
      nativeShortCircuitApi,
      { repo, pr, head: sha, base, branch },
      [
        makePrivateRun(601, ".github/workflows/ci-1.yml"),
        makePrivateRun(602, ".github/workflows/ci-2.yml"),
      ],
      new Map(),
    ),
  ).toBeUndefined();
  expect(nativeCalls).toEqual(["actions/runs/601/attempts/1/jobs?per_page=100"]);

  // 4. dependencyCI must stop reading later missing workflows once an earlier missing workflow blocks.
  const missingReads: string[] = [];
  const missingWorkflowShortCircuitApi: LoopPullAPI = async (path: string) => {
    if (path === "actions/workflows?per_page=100") {
      return {
        total_count: 3,
        workflows: [
          { path: ".github/workflows/ci.yml", state: "active" },
          { path: ".github/workflows/missing-a.yml", state: "active" },
          { path: ".github/workflows/missing-b.yml", state: "active" },
        ],
      };
    }
    if (path.startsWith("actions/runs?")) {
      return {
        total_count: 1,
        workflow_runs: [
          {
            ...makePrivateRun(701, ".github/workflows/ci.yml"),
            conclusion: "success",
          },
        ],
      };
    }
    if (path.startsWith("contents/")) {
      missingReads.push(path);
      if (path === `contents/.github/workflows/missing-a.yml?ref=${base}`) {
        return {
          type: "file",
          encoding: "base64",
          content: Buffer.from("name: PR\non:\n  pull_request:\n").toString("base64"),
          sha: "2".repeat(40),
        };
      }
      throw Error(`Unexpected speculative read: ${path}`);
    }
    throw Error(`Unexpected path: ${path}`);
  };
  expect(
    await dependencyCI(missingWorkflowShortCircuitApi, { repo, pr, head: sha, base, branch }),
  ).toEqual({ state: "blocked" });
  expect(missingReads).toEqual([`contents/.github/workflows/missing-a.yml?ref=${base}`]);

  // 5. pushOnly / definition must not speculatively read head when base fails validation.
  const pushOnlyCalls: string[] = [];
  const invalidBaseWorkflowApi: LoopPullAPI = async (path: string) => {
    pushOnlyCalls.push(path);
    if (path === `contents/.github/workflows/ci.yml?ref=${base}`) {
      return {
        type: "dir",
      };
    }
    throw Error(`Unexpected speculative read: ${path}`);
  };
  expect(
    await pushOnly(
      invalidBaseWorkflowApi,
      { repo, pr, head: sha, base, branch },
      ".github/workflows/ci.yml",
      "Publish",
    ),
  ).toBe(false);
  expect(pushOnlyCalls).toEqual([`contents/.github/workflows/ci.yml?ref=${base}`]);
});

async function managedJob(repo: string) {
  const subject = { repo, head: sha, base, branch, pr: 17 };
  const yaml = await Bun.file(new URL("./review/pc/stitch-ci.yml", import.meta.url)).text();
  const run = {
    id: 87,
    head_sha: sha,
    head_branch: branch,
    event: "pull_request",
    head_repository: { full_name: "franprince/" + repo, private: true },
    actor: { login: "google-labs-stitch[bot]", id: 315546542 },
    run_attempt: 1,
    path: managedWorkflow,
    pull_requests: [{ number: 17, head: { sha }, base: { sha: base, ref: "develop" } }],
    status: "queued",
    conclusion: "",
  };
  const job = {
    id: 97,
    run_id: 87,
    run_attempt: 1,
    head_sha: sha,
    name: "Stitch verify",
    labels: ["stitch-direct-87"],
    runner_id: null as number | null,
    status: "queued",
    conclusion: "",
    steps: [] as {
      name: string;
      conclusion: string;
      started_at?: string;
      completed_at?: string;
    }[],
  };
  const api: LoopPullAPI = async (path) => {
    if (path.startsWith("actions/runs?")) return { total_count: 1, workflow_runs: [run] };
    if (path.startsWith("actions/workflows?"))
      return { total_count: 1, workflows: [{ path: managedWorkflow, state: "active" }] };
    if (path.startsWith("commits/")) return [];
    if (path.startsWith("actions/runs/87/")) return { total_count: 1, jobs: [job] };
    if (path.startsWith("contents/" + managedWorkflow))
      return {
        type: "file",
        encoding: "base64",
        sha: base,
        content: Buffer.from(yaml).toString("base64"),
      };
    throw Error(path);
  };
  return { subject, api, run, job };
}

test("only a restricted rollup on a verified hosted job can request read-only PC confirmation", async () => {
  const repo = "imported";
  const { api, run, job } = await managedJob(repo);
  run.status = job.status = "completed";
  run.conclusion = job.conclusion = "success";
  job.labels = ["ubuntu-24.04"];
  job.runner_id = 123;
  job.steps = [{ name: "Run project checks", conclusion: "success" }];
  const s = setup();
  run.pull_requests[0].number = 52;
  const db = new Database(":memory:");
  const live = loopPullAPI(repo, 52, sha, s.request);
  let visible: number[] | undefined;
  const history = [run];
  const client = Object.assign(
    async (path: string) => {
      if (path.startsWith("actions/runs?"))
        return { total_count: history.length, workflow_runs: history };
      if (visible && path.includes("/check-runs?"))
        return {
          total_count: visible.length,
          check_runs: visible.map((id) => ({
            id,
            status: "completed",
            conclusion: "success",
            head_sha: sha,
          })),
        };
      return path.startsWith("commits/") ? live(path) : api(path);
    },
    { confirmGreen: live.confirmGreen },
  );
  let pending = false;
  const inspect = () =>
    loopCI(client, repo, 52, sha, base, branch, {
      ...loopFallback(db, repo, 52, branch, sha, base),
      onPending: () => {
        pending = true;
      },
    });

  const denied = {
    type: "FORBIDDEN",
    path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"],
  };
  Object.assign(s.result, { errors: [denied] });
  s.pr.mergeStateStatus = "UNSTABLE";
  expect(await inspect()).toBe("blocked");
  s.pr.mergeStateStatus = "CLEAN";
  denied.type = "OTHER";
  expect(await inspect()).toBe("blocked");
  denied.type = "FORBIDDEN";
  s.cfg.checks = true;
  expect(await inspect()).toBe("blocked");
  s.cfg.checks = false;
  expect(pendingChecks(db, [repo])).toEqual([]);
  expect(await inspect()).toBe("blocked");
  const [request] = pendingChecks(db, [repo]);
  expect(pending).toBeFalse();
  expect(request).toMatchObject({
    hosted: true,
    run: 87,
    attempt: 1,
    job: 97,
    base,
    head: sha,
    pr: 52,
  });
  expect(confirmChecks(db, request.id)).toBeTrue();
  expect(await inspect()).toBe("passed");
  const prior = structuredClone(run);
  prior.id = 86;
  prior.pull_requests[0].base.sha = "c".repeat(40);
  history.push(prior);
  expect(await inspect()).toBe("passed");
  for (visible of [[], [98], [97, 97]]) expect(await inspect()).toBe("blocked");
  visible = [97, 98];
  expect(await inspect()).toBe("passed");
  visible = undefined;
  s.pr.headRefOid = base;
  expect(await inspect()).toBe("blocked");
  s.pr.headRefOid = sha;
  job.id = 98;
  expect(await inspect()).toBe("blocked");
  expect(pendingChecks(db, [repo])[0].id).not.toBe(request.id);
  db.close();
});

test.each(["bookmark-save", "garden"])("%s verifies the direct job and PR", async (repo) => {
  const { subject, api, run, job } = await managedJob(repo);
  expect(await canUpgradeCI(api, subject, sha, base)).toBeTrue();
  expect(await canUpgradeCI(api, subject, sha, sha)).toBeFalse();
  expect(
    await canUpgradeCI(
      async (path) =>
        path.endsWith("?ref=" + sha) ? { ...(await api(path)), content: "YmFk" } : api(path),
      subject,
      sha,
      base,
    ),
  ).toBeFalse();
  const db = new Database(":memory:");
  const saved = () => loopFallback(db, repo, 17, branch, sha, base);
  const inspect = () => loopCI(api, repo, 17, sha, base, branch, saved());
  const pc = { run: 87, attempt: 1, checkIds: [97], direct: true as const };
  expect(await dependencyCI(api, subject)).toEqual({ state: "waiting", pc });
  run.status = "pending";
  expect(await dependencyCI(api, subject)).toMatchObject({ state: "waiting", pc });
  let waits = 0;
  const pending = () =>
    loopCI(api, repo, 17, sha, base, branch, { ...saved(), onPCWait: () => waits++ });
  expect(await pending()).toBe("blocked");
  expect(waits).toBe(1);
  job.status = "in_progress";
  expect(await pending()).toBe("blocked");
  expect(waits).toBe(1);
  job.status = run.status = "queued";
  expect(await dependencyCI(api, { ...subject, pr: 18 })).toEqual({ state: "blocked" });
  expect(await dependencyCI(api, { ...subject, base: sha })).toEqual({ state: "blocked" });
  run.actor.id = 1;
  expect(await dependencyCI(api, subject)).toEqual({ state: "waiting", pc: undefined });
  run.actor.id = 315546542;
  job.labels = ["ubuntu-24.04"];
  expect(await dependencyCI(api, subject)).toEqual({ state: "waiting", pc: undefined });
  job.labels = ["stitch-direct-87"];
  const queueSeen = new Map<string, number>();
  expect(await inspect()).toBe("blocked");
  expect(saved().previous).toEqual(pc);
  expect(pcQueueStatus(db, queueSeen, [repo]).count).toBe(1);
  run.status = job.status = "in_progress";
  job.runner_id = 33;
  expect(await inspect()).toBe("blocked");
  expect(saved().previous).toEqual(pc);
  expect(pcQueueStatus(db, queueSeen, [repo])).toEqual({
    count: 0,
    oldestSince: null,
    items: [],
  });
  expect(await dependencyCI(api, subject, pc)).toEqual({ state: "waiting", pc });
  run.status = job.status = "completed";
  run.conclusion = job.conclusion = "success";
  expect(await dependencyCI(api, subject, pc)).toEqual({ state: "blocked" });
  job.steps = [{ name: "Run project checks", conclusion: "success" }];
  expect(await dependencyCI(api, subject)).toEqual({ state: "blocked" });
  expect(await dependencyCI(api, subject, { ...pc, checkIds: [99] })).toEqual({
    state: "blocked",
  });
  expect(await dependencyCI(api, subject, pc)).toEqual({
    state: "passed",
    replacement: { run: 87, job: 97 },
  });
  expect(await inspect()).toBe("blocked");
  const [request] = pendingChecks(db, [repo]);
  expect(request).toMatchObject({ original: pc, run: 87, job: 97 });
  expect(confirmChecks(db, request.id)).toBeTrue();
  expect(await inspect()).toBe("passed");
  run.conclusion = job.conclusion = "failure";
  job.steps = [
    {
      name: "Run project checks",
      conclusion: "failure",
      started_at: "2026-12-28T16:01:20Z",
      completed_at: "2026-12-28T16:03:20Z",
    },
  ];
  expect((await dependencyCI(api, subject, pc)).state).toBe("failed");
  job.steps[0].name = "Install media test dependencies";
  saved().save(pc);
  expect(await inspect()).toBe("installation");
  db.close();
});

test("an active check keeps a PR turn, a skipped or missing check only blocks that merge", async () => {
  const db = new Database(":memory:");
  try {
    for (const status of ["in_progress", "queued", "completed", "missing", "other-head"]) {
      const checks =
        status === "missing"
          ? []
          : [
              {
                head_sha: status === "other-head" ? base : sha,
                status: status === "other-head" ? "in_progress" : status,
                conclusion: status === "completed" ? "skipped" : null,
              },
            ];
      const api: LoopPullAPI = async (path) => {
        if (path.startsWith("actions/workflows"))
          return { total_count: 1, workflows: [{ path: ".github/workflows/check.yml" }] };
        if (path.includes("check-runs")) return { total_count: checks.length, check_runs: checks };
        if (path.includes("statuses")) return [];
        return { total_count: 0, workflow_runs: [] };
      };
      let retained = false;
      expect(
        await loopCI(api, "imported", 52, sha, base, branch, {
          ...loopFallback(db, "imported", 52, branch, sha, base),
          onPending: () => {
            retained = true;
          },
        }),
      ).toBe("blocked");
      expect(retained).toBe(status === "in_progress" || status === "queued");
    }
  } finally {
    db.close();
  }
});

test("an independent pending status retains the turn regardless of failure order", async () => {
  const db = new Database(":memory:");
  const failure = { context: "unit", state: "failure" };
  const running = { context: "integration", state: "pending" };
  for (const statuses of [
    [failure, running],
    [running, failure],
    [failure, { ...running, state: "success" }, running],
  ]) {
    const api: LoopPullAPI = async (path) =>
      path.includes("/statuses?")
        ? statuses
        : { total_count: 0, check_runs: [], workflows: [], workflow_runs: [] };
    let retained = false;
    const result = await loopCI(api, "imported", 52, sha, base, branch, {
      ...loopFallback(db, "imported", 52, branch, sha, base),
      onPending: () => {
        retained = true;
      },
    });
    expect(result).toBe("blocked");
    expect(retained).toBe(statuses.length === 2);
  }
  db.close();
});

test("managed CI retains pending external statuses even when the required run is missing", async () => {
  const db = new Database(":memory:");
  for (const status of ["pending", "success"]) {
    const api: LoopPullAPI = async (path) => {
      if (path.includes("/statuses?"))
        return [
          { context: "unit", state: "failure" },
          { context: "integration", state: status },
          { context: "integration", state: "pending" },
        ];
      if (path.startsWith("actions/workflows?"))
        return { total_count: 1, workflows: [{ path: managedWorkflow, state: "active" }] };
      return { total_count: 0, check_runs: [], workflow_runs: [] };
    };
    let retained = false;
    expect(
      await loopCI(api, "imported", 52, sha, base, branch, {
        ...loopFallback(db, "imported", 52, branch, sha, base),
        onPending: () => {
          retained = true;
        },
      }),
    ).toBe("blocked");
    expect(retained).toBe(status === "pending");
  }
  db.close();
});

test("a failed status cannot hide a matching live workflow behind a newer check", async () => {
  for (const path of [managedWorkflow, ".github/workflows/unit.yml"]) {
    const active = makeRun(11, path, "", "in_progress");
    for (const newer of [makeRun(12, ".github/workflows/lint.yml"), makeRun(12, path)]) {
      const db = new Database(":memory:");
      const api: LoopPullAPI = async (url) => {
        if (url.startsWith("actions/workflows?")) return { total_count: 1, workflows: [{ path }] };
        if (url.startsWith("actions/runs?"))
          return { total_count: 2, workflow_runs: [newer, active] };
        if (url.includes("/statuses?")) return [{ context: "external", state: "failure" }];
        return { total_count: 0, check_runs: [] };
      };
      let retained = false;
      let executing = false;
      expect(
        await loopCI(api, "imported", 52, sha, base, branch, {
          ...loopFallback(db, "imported", 52, branch, sha, base),
          observe: (running) => {
            executing = running;
          },
          onPending: () => {
            retained = true;
          },
        }),
      ).toBe("blocked");
      expect(retained).toBe(newer.path !== path);
      expect(executing).toBe(newer.path !== path);
      db.close();
    }
  }
});
