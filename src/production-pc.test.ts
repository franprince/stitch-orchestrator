import { expect, test } from "bun:test";
import { productionRequest } from "./pc-queue";
import { approvedWorkflow, complete, verifyJobs } from "./production-pc";
import { Queue } from "./queue";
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

test("all five PC runners must actually execute the approved checks on the same run", () => {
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
  const jobs = Object.entries(suites).map(([name, steps], i) => ({
    name,
    runner_id: i + 1,
    runner_name: "stitch-" + String(i).repeat(16),
    run_id: 3,
    run_attempt: 1,
    head_sha: sha,
    labels: ["stitch-pc-3"],
    status: "completed",
    conclusion: "success",
    steps: ["Run actions/checkout@pinned", ...steps].map((name) => ({
      name,
      conclusion: "success",
    })),
  }));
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
