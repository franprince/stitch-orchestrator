import { afterEach, expect, test } from "bun:test";
import { loopPullAPI } from "./github";
import { loopCI } from "./loop-ci";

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

test("loopCI blocks Ignore unrelated label jobs", async () => {
  const api = async (path: string) => {
    if (path === "actions/workflows?per_page=100")
      return { total_count: 1, workflows: [{ path: ".github/workflows/ci.yml" }] };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 1,
        workflow_runs: [
          {
            id: 71,
            path: ".github/workflows/ci.yml",
            event: "pull_request",
            head_sha: sha,
            head_branch: branch,
            head_repository: { full_name: "franprince/imported" },
            pull_requests: [{ number: 52, base: { ref: "develop", sha: base }, head: { sha } }],
            status: "completed",
            conclusion: "success",
          },
        ],
      };
    if (path.includes("/check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/statuses?")) return [];
    if (path.includes("/71/jobs?"))
      return {
        total_count: 1,
        jobs: [
          {
            run_id: 71,
            head_sha: sha,
            status: "completed",
            conclusion: "success",
            name: "Ignore unrelated label",
          },
        ],
      };
    throw Error("Unexpected path " + path);
  };
  expect(await loopCI(api, "imported", 52, sha, base, branch)).toBe("blocked");
});
