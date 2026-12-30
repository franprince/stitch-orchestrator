import { expect, test } from "bun:test";
import { attemptJobsPath } from "./ci-config";
import { GITHUB_OWNER } from "./config";
import { productionRequest } from "./pc-queue";
import { approvedWorkflow, complete, verifyJobs, verifyProductionRun } from "./production-pc";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";

const repo = "asaichi-coffee";
const merge = "a".repeat(40),
  main = "b".repeat(40),
  sha = "c".repeat(40);
function fixture() {
  const db = new Queue().db;
  const releases = new Releases(db);
  releases.enqueue(repo, "nightly");
  const x = releases.list()[0];
  Object.assign(x, { merge, main, sha, pr: 353, sourceVersion: "old" });
  releases.save(x, "failed", "", {
    code: "production_workflow_failed",
    params: { workflow: "checks.yml", conclusion: "failure" },
  });
  return { releases, x, db };
}

test("only the latest enabled, unpaused failed merge can enter production verification", () => {
  const { db, releases, x } = fixture();
  const read = () => productionRequest(db, [repo], [repo]);
  expect(read()).toMatchObject({ branch: "release/old", pr: 353, merge, main, sha });
  expect(productionRequest(db, [], [repo])).toBeUndefined();
  expect(productionRequest(db, [repo], [])).toBeUndefined();
  db.run("INSERT INTO pauses VALUES(?,1,NULL)", [repo]);
  expect(read()).toBeUndefined();
  db.run("UPDATE pauses SET ended=2");
  expect(read()).toBeDefined();
  releases.save(x, "monitoring");
  expect(read()).toBeUndefined();
  releases.save(x, "failed", "", {
    code: "production_workflow_failed",
    params: { workflow: "checks.yml", conclusion: "failure" },
  });
  releases.enqueue(repo, "later");
  expect(read()).toBeUndefined();
});

test("reject changed commits, invalid workflow and stale evidence without updating release", async () => {
  const { db, releases } = fixture();
  const api = async () => {
    throw Error("unexpected call");
  };
  await expect(complete(db, [repo], [repo], sha, main, 1, api)).rejects.toThrow("Unverified");
  expect(approvedWorkflow("on: push", "release/old", merge, main)).toBe(false);
  expect(releases.list()[0].state).toBe("failed");
});

function passingJobs(attempt = 1) {
  const suites: Record<string, string[]> = {
    Verify: ["Run bun run verify"],
    "Security audit": ["Run bun run audit:security"],
    "Integration tests": [
      "Run bun run --cwd apps/backend db:migrate",
      "Run bun run test:integration",
    ],
    "Container image": [
      "Smoke test container image",
      "Validate observability Compose file",
      ...["victoriametrics", "vector", "blackbox", "backup", "grafana"].map(
        (s) => "Build observability " + s + " image (PC)",
      ),
    ],
    "Post-deploy smoke": [
      "Validate target origin",
      "Wait for deployment readiness",
      "Run post-deploy smoke suite",
    ],
  };
  return Object.entries(suites).map(([name, steps], i) => ({
    name,
    runner_id: i + 1,
    runner_name: "stitch-" + String(i).repeat(16),
    run_id: 3,
    run_attempt: attempt,
    head_sha: sha,
    labels: ["stitch-pc-3"],
    status: "completed",
    conclusion: "success",
    steps: ["Run actions/checkout@pinned", ...steps].map((name) => ({
      name,
      conclusion: "success",
    })),
  }));
}

test("all five PC runners must actually execute the approved checks on the same run", () => {
  const jobs = passingJobs();
  verifyJobs(jobs, 3, sha);
  expect(() => verifyJobs(jobs.slice(1), 3, sha)).toThrow();
  expect(() => verifyJobs(jobs, 3, main)).toThrow();
  for (const changed of [
    { runner_id: 2 },
    { labels: ["ubuntu-latest"] },
    { run_attempt: 2 },
    { conclusion: "skipped" },
    { steps: [] },
  ]) {
    expect(() => verifyJobs([{ ...jobs[0], ...changed }, ...jobs.slice(1)], 3, sha)).toThrow();
  }
  jobs[4].steps[3].conclusion = "skipped";
  expect(() => verifyJobs(jobs, 3, sha)).toThrow();
});

function recheck(superseded = false) {
  const branch = "stitch-pc/production-1-1-2-1";
  const run = {
    id: 3,
    event: "push",
    actor: { login: GITHUB_OWNER },
    triggering_actor: { login: GITHUB_OWNER },
    head_repository: { full_name: fullName(repo), private: true },
    head_branch: branch,
    head_sha: sha,
    path: ".github/workflows/checks.yml",
    run_attempt: 2,
    status: "completed",
    conclusion: "success",
  };
  const prior = { ...run, run_attempt: 1, conclusion: "failure" };
  const first = passingJobs();
  first[0].conclusion = "failure";
  first[0].steps[1].conclusion = "failure";
  Object.assign(first[4], { conclusion: "skipped", runner_id: null, runner_name: null, steps: [] });
  const second = passingJobs(2);
  const api = async (path: string) => {
    if (path === "actions/runs?event=push&head_sha=" + sha + "&per_page=100")
      return { total_count: 1, workflow_runs: [run] };
    if (path === "actions/runs/3/attempts/1") return prior;
    if (path === attemptJobsPath(3, 1)) return { total_count: 5, jobs: first };
    if (path === attemptJobsPath(3, 2)) {
      if (superseded) run.run_attempt = 3;
      return { total_count: 5, jobs: second };
    }
    throw Error("Unexpected API call " + path);
  };
  const check = (allowed?: number) => verifyProductionRun(api, 3, sha, branch, allowed);
  return { check, run, prior, first, second };
}

test("a successful original attempt still completes without a recheck", async () => {
  const { check, run, first } = recheck();
  run.run_attempt = 1;
  first.splice(0, first.length, ...passingJobs());
  expect(await check()).toBe("https://github.com/" + fullName(repo) + "/actions/runs/3");
});

test("a full second attempt requires authorization for this exact run", async () => {
  const { check, run } = recheck();
  await expect(check()).rejects.toThrow("Unverified");
  await expect(check(4)).rejects.toThrow("Unverified");
  expect(await check(3)).toBe(
    "https://github.com/" + fullName(repo) + "/actions/runs/3/attempts/2",
  );
  run.run_attempt = 3;
  await expect(check(3)).rejects.toThrow("Unverified");
  await expect(recheck(true).check(3)).rejects.toThrow("Unverified");
});

test("a recheck needs a complete first attempt with only Verify failing and smoke skipped", async () => {
  for (const changed of [
    { id: 9 },
    { head_sha: merge },
    { head_branch: "other" },
    { run_attempt: 2 },
    { path: ".github/workflows/other.yml" },
    { status: "queued" },
    { conclusion: "success" },
    { triggering_actor: { login: "stranger" } },
  ]) {
    const { check, prior } = recheck();
    Object.assign(prior, changed);
    await expect(check(3)).rejects.toThrow("Unverified");
  }
  for (const [index, changed] of [
    [0, { steps: [...passingJobs()[0].steps, { name: "Setup", conclusion: "failure" }] }],
    [0, { steps: passingJobs()[0].steps }],
    [1, { conclusion: "failure" }],
    [2, { steps: [] }],
    [3, { run_attempt: 2 }],
    [4, { runner_id: 5 }],
    [4, { conclusion: "success" }],
    [4, { steps: passingJobs()[4].steps }],
  ] as const) {
    const { check, first } = recheck();
    Object.assign(first[index], changed);
    await expect(check(3)).rejects.toThrow("Unverified");
  }
});

test("a recheck cannot reuse an earlier job or accept missing, skipped or unsuccessful evidence", async () => {
  for (const changed of [
    { run_attempt: 1 },
    { run_id: 9 },
    { head_sha: merge },
    { status: "queued" },
    { conclusion: "failure" },
    { conclusion: "skipped" },
    { steps: [] },
  ]) {
    const { second, check } = recheck();
    Object.assign(second[4], changed);
    await expect(check(3)).rejects.toThrow("Unverified");
  }
  const { second, check } = recheck();
  second.pop();
  await expect(check(3)).rejects.toThrow("Unverified");
});
