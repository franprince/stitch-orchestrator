import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { dependencyCI } from "./dependency-ci";
import { type LoopPullAPI, loopPullAPI } from "./github";
import { loopCI } from "./loop-ci";
import { loopFallback, managedWorkflow, trustedCI } from "./managed-ci";
import { createNativeCIMemo, definition } from "./native-ci";
import type { PCRequest } from "./pc-ci";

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
  return { commit, pr, repository, result, cfg, verify };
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

test("loopCI fetches unrelated workflows and run jobs in 2 waves with bounded concurrency and exact precedence", async () => {
  const b64 = (text: string) => Buffer.from(text).toString("base64");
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

test("delegated loopCI and dependencyCI memoize revision-pinned workflow definitions with fresh runs, catalog, and jobs reads", async () => {
  const repo = "private-wave-test";
  const ownerRepo = `franprince/${repo}`;
  const pr = 77;
  const ciYamlText = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
  const selectorLine = ciYamlText.split("\n").find((line) => line.includes("runs-on:"))!;
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const workflowYaml = (i: number, skippedCount: number) => {
    const skipped = Array.from(
      { length: skippedCount },
      (_, s) => `
  push-only-${s}:
    name: Push only ${i}-${s}
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    steps:
      - run: echo push`,
    ).join("");
    return `name: WF ${i}
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled]
    branches: [develop]
jobs:
  verify:
    name: Verify ${i}
${selectorLine}
    steps:
      - run: echo ok${skipped}
`;
  };
  const unrelatedYaml = `name: Release
on:
  release:
    types: [published]
jobs:
  pub:
    runs-on: ubuntu-latest
    steps:
      - run: echo release
`;

  function makeHarness(opts: {
    W: number;
    U: number;
    S: number;
    mode: "passed" | "waiting" | "failed" | "blocked";
    confirmGreen?: boolean;
  }) {
    const { W, U, S, mode, confirmGreen = true } = opts;
    const workflows = [
      ...Array.from({ length: U }, (_, i) => ({
        path: `.github/workflows/unrelated-${i}.yml`,
        state: "active",
      })),
      ...Array.from({ length: W }, (_, i) => ({
        path: `.github/workflows/ci-${i}.yml`,
        state: "active",
      })),
    ];
    const runs = Array.from({ length: W }, (_, i) => ({
      id: 100 + i,
      run_attempt: 1,
      path: `.github/workflows/ci-${i}.yml`,
      event: "pull_request",
      head_sha: sha,
      head_branch: branch,
      head_repository: { full_name: ownerRepo, private: true },
      actor: { login: "franprince" },
      status: "completed",
      conclusion: mode === "passed" || mode === "blocked" ? "success" : "failure",
      pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
    }));

    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    let waves = 0;

    const api: LoopPullAPI = async (path: string) => {
      if (active === 0) waves++;
      active++;
      maxActive = Math.max(maxActive, active);
      calls.push(path);
      await new Promise((r) => setTimeout(r, 10));
      try {
        if (path === "actions/workflows?per_page=100")
          return { total_count: workflows.length, workflows };
        if (path.startsWith("actions/runs?"))
          return { total_count: runs.length, workflow_runs: runs };
        if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
        if (path.includes("/statuses?")) return [];
        if (path.startsWith("contents/.github/workflows/unrelated-")) {
          return {
            type: "file",
            encoding: "base64",
            sha: "u".repeat(40),
            content: b64(unrelatedYaml),
          };
        }
        const wfMatch = /^contents\/\.github\/workflows\/ci-(\d+)\.yml\?ref=/.exec(path);
        if (wfMatch) {
          const i = Number(wfMatch[1]);
          // For "blocked" mode, return a mismatched head sha on workflow 0.
          const isHead = path.endsWith(`ref=${sha}`);
          const fileSha =
            mode === "blocked" && i === 0 && isHead ? "f".repeat(40) : String(i).padStart(40, "0");
          return {
            type: "file",
            encoding: "base64",
            sha: fileSha,
            content: b64(workflowYaml(i, S)),
          };
        }
        const jobMatch = /^actions\/runs\/(\d+)\/(?:attempts\/1\/)?jobs\?per_page=100$/.exec(path);
        if (jobMatch) {
          const runId = Number(jobMatch[1]);
          const i = runId - 100;
          const mainJob =
            mode === "waiting"
              ? {
                  id: 1000 + i,
                  name: `Verify ${i}`,
                  run_id: runId,
                  run_attempt: 1,
                  head_sha: sha,
                  status: "completed",
                  conclusion: "failure",
                  runner_id: 0,
                  runner_name: "",
                  labels: ["ubuntu-latest"],
                  steps: [],
                  check_run_url: `https://api.github.com/repos/${ownerRepo}/check-runs/${1000 + i}`,
                }
              : mode === "failed"
                ? {
                    id: 1000 + i,
                    name: `Verify ${i}`,
                    run_id: runId,
                    run_attempt: 1,
                    head_sha: sha,
                    status: "completed",
                    conclusion: "failure",
                    runner_id: 55,
                    runner_name: "pc-runner",
                    labels: [`stitch-pc-${runId}`],
                    steps: [
                      {
                        name: "Run tests",
                        conclusion: "failure",
                        started_at: "2026-12-24T00:00:00Z",
                        completed_at: "2026-12-24T00:00:10Z",
                      },
                    ],
                    check_run_url: `https://api.github.com/repos/${ownerRepo}/check-runs/${1000 + i}`,
                  }
                : {
                    id: 1000 + i,
                    name: `Verify ${i}`,
                    run_id: runId,
                    run_attempt: 1,
                    head_sha: sha,
                    status: "completed",
                    conclusion: "success",
                    runner_id: 55,
                    runner_name: "hosted",
                    labels: ["ubuntu-latest"],
                    steps: [{ name: "Run tests", conclusion: "success" }],
                    check_run_url: `https://api.github.com/repos/${ownerRepo}/check-runs/${1000 + i}`,
                  };
          const skipped = Array.from({ length: S }, (_, s) => ({
            id: 2000 + i * 10 + s,
            name: `Push only ${i}-${s}`,
            run_id: runId,
            run_attempt: 1,
            head_sha: sha,
            status: "completed",
            conclusion: "skipped",
            runner_id: 0,
            labels: [],
            steps: [],
          }));
          const jobs = [mainJob, ...skipped];
          return { total_count: jobs.length, jobs };
        }
        throw Error(`Unexpected path: ${path}`);
      } finally {
        active--;
      }
    };
    api.confirmGreen = async () => confirmGreen;

    const duplicateContents = () => {
      const counts = new Map<string, number>();
      for (const c of calls) {
        if (!c.startsWith("contents/")) continue;
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
      let total = 0;
      for (const n of counts.values()) if (n > 1) total += n - 1;
      return total;
    };

    return {
      api,
      calls,
      stats: () => ({ waves, maxActive, duplicateContents: duplicateContents() }),
    };
  }

  // 1. Delegated loopCI -> dependencyCI (W=3, U=2, S=3): passed, waiting, failed, blocked
  const passedH = makeHarness({ W: 3, U: 2, S: 3, mode: "passed" });
  const passedDb = new Database(":memory:");
  expect(
    await loopCI(
      passedH.api,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(passedDb, repo, pr, branch, sha, base),
    ),
  ).toBe("passed");
  expect(passedH.stats().waves).toBeLessThanOrEqual(6);
  expect(passedH.stats().duplicateContents).toBe(0);
  expect(passedH.stats().maxActive).toBeLessThanOrEqual(8);
  expect(passedH.calls.filter((p) => p === "actions/workflows?per_page=100")).toHaveLength(2);
  expect(passedH.calls.filter((p) => p.startsWith("actions/runs?"))).toHaveLength(2);
  // Each workflow with 3 skipped push-only jobs fetches base and head once total.
  expect(
    passedH.calls.filter((p) => p.startsWith("contents/.github/workflows/ci-0.yml?ref=")),
  ).toHaveLength(2);

  const waitingH = makeHarness({ W: 3, U: 2, S: 3, mode: "waiting" });
  const waitingDb = new Database(":memory:");
  expect(
    await loopCI(
      waitingH.api,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(waitingDb, repo, pr, branch, sha, base),
    ),
  ).toBe("blocked");
  expect(waitingH.stats().waves).toBeLessThanOrEqual(6);
  expect(waitingH.stats().duplicateContents).toBe(0);
  expect(loopFallback(waitingDb, repo, pr, branch, sha, base).previous?.custom).toHaveLength(3);

  const failedH = makeHarness({ W: 3, U: 2, S: 3, mode: "failed" });
  const failedDb = new Database(":memory:");
  const prior: PCRequest = {
    run: 50,
    attempt: 1,
    checkIds: [1],
    custom: [0, 1, 2].map((i) => ({
      workflow: `.github/workflows/ci-${i}.yml`,
      run: 50 + i,
      attempt: 1,
      checkIds: [1 + i],
      jobs: [`Verify ${i}`],
    })),
  };
  loopFallback(failedDb, repo, pr, branch, sha, base).save(prior);
  expect(
    await loopCI(
      failedH.api,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(failedDb, repo, pr, branch, sha, base),
    ),
  ).toBe("failed");
  expect(failedH.stats().waves).toBeLessThanOrEqual(7);
  expect(failedH.stats().duplicateContents).toBe(0);
  // nativeRequest fetches attempt-pinned jobs and dependencyCI performs fresh latest-attempt reads.
  expect(failedH.calls.filter((p) => p.includes("/attempts/1/jobs?"))).toHaveLength(3);
  expect(
    failedH.calls.filter((p) => /^actions\/runs\/\d+\/jobs\?per_page=100$/.test(p)),
  ).toHaveLength(3);

  const blockedH = makeHarness({ W: 3, U: 2, S: 3, mode: "blocked" });
  const blockedDb = new Database(":memory:");
  expect(
    await loopCI(
      blockedH.api,
      repo,
      pr,
      sha,
      base,
      branch,
      loopFallback(blockedDb, repo, pr, branch, sha, base),
    ),
  ).toBe("blocked");
  expect(blockedH.stats().waves).toBeLessThanOrEqual(6);
  expect(blockedH.stats().duplicateContents).toBe(0);

  // 2. Direct dependencyCI at the 12-workflow cap (W=12, U=2, S=3): <= 6 waves, 0 duplicate contents, maxActive <= 8
  const capH = makeHarness({ W: 12, U: 2, S: 3, mode: "waiting" });
  const capGate = await dependencyCI(capH.api, { repo, pr, head: sha, base, branch });
  expect(capGate.state).toBe("waiting");
  if (capGate.state === "waiting") expect(capGate.pc?.custom).toHaveLength(12);
  expect(capH.stats().waves).toBeLessThanOrEqual(6);
  expect(capH.stats().duplicateContents).toBe(0);
  expect(capH.stats().maxActive).toBeLessThanOrEqual(8);
  expect(capH.stats().maxActive).toBeGreaterThan(1);

  // 3. Direct dependencyCI precedence: an earlier blocked run beats a later run's job-read error,
  //    while a later error still throws when earlier runs pass.
  const precedenceDepApi = (firstValid: boolean) => async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 2,
        workflows: [
          { path: ".github/workflows/ci-0.yml", state: "active" },
          { path: ".github/workflows/ci-1.yml", state: "active" },
        ],
      };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [0, 1].map((i) => ({
          id: 200 + i,
          run_attempt: 1,
          path: `.github/workflows/ci-${i}.yml`,
          event: "pull_request",
          head_sha: sha,
          head_branch: branch,
          head_repository: { full_name: ownerRepo, private: true },
          actor: { login: "franprince" },
          status: "completed",
          conclusion: "success",
          pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
        })),
      };
    if (path.includes("/200/jobs?")) {
      await new Promise((r) => setTimeout(r, 10));
      return firstValid
        ? {
            total_count: 1,
            jobs: [
              {
                id: 300,
                name: "Verify 0",
                run_id: 200,
                run_attempt: 1,
                head_sha: sha,
                status: "completed",
                conclusion: "success",
                runner_id: 1,
                steps: [{ name: "Test", conclusion: "success" }],
              },
            ],
          }
        : { total_count: 0, jobs: [] };
    }
    if (path.includes("/201/jobs?")) throw Error("later dependencyCI jobs read failed");
    throw Error(`Unexpected path: ${path}`);
  };
  expect(
    await dependencyCI(precedenceDepApi(false), { repo, pr, head: sha, base, branch }),
  ).toEqual({ state: "blocked" });
  await expect(
    dependencyCI(precedenceDepApi(true), { repo, pr, head: sha, base, branch }),
  ).rejects.toThrow("later dependencyCI jobs read failed");

  // 3b. nativeRequest precedence: with two failed runs, an earlier unrouted workflow must
  //     short-circuit to "blocked" even when reading jobs for the second run throws, while a
  //     routed first run still propagates the second run's jobs error.
  const unroutedYaml = `name: WF 0
on:
  pull_request:
    branches: [develop]
jobs:
  verify:
    name: Verify 0
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const nativePrecedenceApi = (firstRouted: boolean) => async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 2,
        workflows: [
          { path: ".github/workflows/ci-0.yml", state: "active" },
          { path: ".github/workflows/ci-1.yml", state: "active" },
        ],
      };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [0, 1].map((i) => ({
          id: 250 + i,
          run_attempt: 1,
          path: `.github/workflows/ci-${i}.yml`,
          event: "pull_request",
          head_sha: sha,
          head_branch: branch,
          head_repository: { full_name: ownerRepo, private: true },
          actor: { login: "franprince" },
          status: "completed",
          conclusion: "failure",
          pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
        })),
      };
    if (path.includes("/250/attempts/1/jobs?") || path.includes("/250/jobs?")) {
      await new Promise((r) => setTimeout(r, 10));
      return {
        total_count: 1,
        jobs: [
          {
            id: 350,
            name: "Verify 0",
            run_id: 250,
            run_attempt: 1,
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            runner_id: 0,
            runner_name: "",
            labels: ["ubuntu-latest"],
            steps: [],
            check_run_url: `https://api.github.com/repos/${ownerRepo}/check-runs/350`,
          },
        ],
      };
    }
    if (path.includes("/251/attempts/1/jobs?") || path.includes("/251/jobs?"))
      throw Error("second failed run jobs read failed");
    if (path.startsWith("contents/.github/workflows/ci-0.yml?ref="))
      return {
        type: "file",
        encoding: "base64",
        sha: "0".repeat(40),
        content: b64(firstRouted ? workflowYaml(0, 0) : unroutedYaml),
      };
    throw Error(`Unexpected path: ${path}`);
  };
  expect(
    await dependencyCI(nativePrecedenceApi(false), { repo, pr, head: sha, base, branch }),
  ).toEqual({ state: "blocked" });
  await expect(
    dependencyCI(nativePrecedenceApi(true), { repo, pr, head: sha, base, branch }),
  ).rejects.toThrow("second failed run jobs read failed");

  // 3c. Memoized job and definition reads must not retain rejections: with two failed runs where
  //     the first failed on a real runner and only the second run's attempt-jobs read fails,
  //     nativeRequest discards native routing and dependencyCI must re-read the second run's jobs
  //     and report "failed" rather than propagating the cached attempt-jobs error.
  const attemptFailureApi = async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return {
        total_count: 2,
        workflows: [
          { path: ".github/workflows/ci-0.yml", state: "active" },
          { path: ".github/workflows/ci-1.yml", state: "active" },
        ],
      };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [0, 1].map((i) => ({
          id: 260 + i,
          run_attempt: 1,
          path: `.github/workflows/ci-${i}.yml`,
          event: "pull_request",
          head_sha: sha,
          head_branch: branch,
          head_repository: { full_name: ownerRepo, private: true },
          actor: { login: "franprince" },
          status: "completed",
          conclusion: "failure",
          pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
        })),
      };
    if (path.includes("/260/attempts/1/jobs?") || path.includes("/260/jobs?"))
      return {
        total_count: 1,
        jobs: [
          {
            id: 360,
            name: "Verify 0",
            run_id: 260,
            run_attempt: 1,
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            runner_id: 10,
            steps: [
              {
                name: "Test 0",
                conclusion: "failure",
                started_at: "2026-01-01T00:00:00Z",
                completed_at: "2026-01-01T00:00:05Z",
              },
            ],
          },
        ],
      };
    if (path.includes("/261/attempts/1/jobs?")) throw Error("second run attempt jobs read failed");
    if (path.includes("/261/jobs?"))
      return {
        total_count: 1,
        jobs: [
          {
            id: 361,
            name: "Verify 1",
            run_id: 261,
            run_attempt: 1,
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            runner_id: 11,
            steps: [
              {
                name: "Test 1",
                conclusion: "failure",
                started_at: "2026-01-01T00:00:00Z",
                completed_at: "2026-01-01T00:00:05Z",
              },
            ],
          },
        ],
      };
    throw Error(`Unexpected path: ${path}`);
  };
  const attemptFailureGate = await dependencyCI(attemptFailureApi, {
    repo,
    pr,
    head: sha,
    base,
    branch,
  });
  expect(attemptFailureGate.state).toBe("failed");
  if (attemptFailureGate.state === "failed") {
    expect(attemptFailureGate.failures.map((f) => f.id)).toEqual([360, 361]);
  }

  // Memoized definition reads must also evict rejections so a subsequent read retries.
  let defCalls = 0;
  const defRetryMemo = createNativeCIMemo();
  const defRetryApi = async (path: string) => {
    if (path.startsWith("contents/.github/workflows/ci-0.yml?ref=")) {
      defCalls++;
      if (defCalls <= 2) throw Error("transient workflow read failure");
      return {
        type: "file",
        encoding: "base64",
        sha: "0".repeat(40),
        content: b64(workflowYaml(0, 0)),
      };
    }
    throw Error(`Unexpected path: ${path}`);
  };
  await expect(
    definition(
      defRetryApi,
      { repo, pr, head: sha, base, branch },
      ".github/workflows/ci-0.yml",
      defRetryMemo,
    ),
  ).rejects.toThrow("transient workflow read failure");
  const retriedSpec = await definition(
    defRetryApi,
    { repo, pr, head: sha, base, branch },
    ".github/workflows/ci-0.yml",
    defRetryMemo,
  );
  expect(retriedSpec?.routed).toBe(true);
  expect(defCalls).toBe(4);

  // 3d. Catalog evaluation in dependencyCI must preserve exact original error precedence:
  //     an earlier missing workflow read failure must throw even if a later catalog workflow
  //     is inactive or no catalog workflow matches latest, while an earlier inactive workflow
  //     must short-circuit to "blocked" without propagating a later missing workflow's error.
  const catalogPrecedenceApi = (workflowsList: Array<{ path: string; state: string }>) => {
    const calls: string[] = [];
    const api = async (path: string) => {
      calls.push(path);
      if (path === "actions/workflows?per_page=100")
        return { total_count: workflowsList.length, workflows: workflowsList };
      if (path.startsWith("actions/runs?"))
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 270,
              run_attempt: 1,
              path: ".github/workflows/ci-0.yml",
              event: "pull_request",
              head_sha: sha,
              head_branch: branch,
              head_repository: { full_name: ownerRepo, private: true },
              actor: { login: "franprince" },
              status: "completed",
              conclusion: "success",
              pull_requests: [{ number: pr, base: { ref: "develop", sha: base }, head: { sha } }],
            },
          ],
        };
      if (path.startsWith("contents/.github/workflows/missing.yml?ref="))
        throw Error("missing catalog workflow read failed");
      throw Error(`Unexpected path: ${path}`);
    };
    return { api, calls };
  };
  await expect(
    dependencyCI(
      catalogPrecedenceApi([
        { path: ".github/workflows/missing.yml", state: "active" },
        { path: ".github/workflows/ci-0.yml", state: "disabled_manually" },
      ]).api,
      { repo, pr, head: sha, base, branch },
    ),
  ).rejects.toThrow("missing catalog workflow read failed");
  await expect(
    dependencyCI(
      catalogPrecedenceApi([{ path: ".github/workflows/missing.yml", state: "active" }]).api,
      { repo, pr, head: sha, base, branch },
    ),
  ).rejects.toThrow("missing catalog workflow read failed");
  const inactiveFirst = catalogPrecedenceApi([
    { path: ".github/workflows/ci-0.yml", state: "disabled_manually" },
    { path: ".github/workflows/missing.yml", state: "active" },
  ]);
  expect(await dependencyCI(inactiveFirst.api, { repo, pr, head: sha, base, branch })).toEqual({
    state: "blocked",
  });
  expect(inactiveFirst.calls.some((p) => p.includes("missing.yml"))).toBe(false);

  // 4. trustedCI fetches base and head in parallel (1 wave) while preserving error precedence.
  const managedFile = await Bun.file(
    new URL("../tools/pc-ci/stitch-ci.yml", import.meta.url),
  ).text();
  let tActive = 0;
  let tMaxActive = 0;
  let tWaves = 0;
  const trustedApi = async (path: string) => {
    if (tActive === 0) tWaves++;
    tActive++;
    tMaxActive = Math.max(tMaxActive, tActive);
    await new Promise((r) => setTimeout(r, 10));
    try {
      expect(path.startsWith(`contents/${managedWorkflow}?ref=`)).toBe(true);
      return {
        type: "file",
        encoding: "base64",
        sha: "m".repeat(40),
        content: b64(managedFile),
      };
    } finally {
      tActive--;
    }
  };
  expect(await trustedCI(trustedApi, base, sha)).toBe(true);
  expect(tWaves).toBe(1);
  expect(tMaxActive).toBe(2);

  // Invalid base returns false even if head read rejects.
  expect(
    await trustedCI(
      async (path: string) => {
        if (path.endsWith(`ref=${sha}`)) throw Error("head missing");
        return { type: "dir" };
      },
      base,
      sha,
    ),
  ).toBe(false);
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

  // 2. Rerun happens between loopCI's initial runs read and dependencyCI's fresh runs read.
  let runsReads = 0;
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
    if (path === "actions/runs/500/attempts/1/jobs?per_page=100")
      return { total_count: 1, jobs: [failedAttempt1Job] };
    if (path === "actions/runs/500/jobs?per_page=100")
      return { total_count: 1, jobs: [failedAttempt1Job] };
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

  // 3. Workflow catalog changes between loopCI's initial catalog read and dependencyCI's fresh catalog read.
  let catalogReads = 0;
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
    if (path === "actions/runs/500/jobs?per_page=100")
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
    throw Error(`Unexpected path: ${path}`);
  };
  catalogChangeApi.confirmGreen = async () => true;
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
});
