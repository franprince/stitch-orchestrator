import { expect, spyOn, test } from "bun:test";
import { productionRequest } from "./pc-queue";
import { approvedWorkflow, complete, verifyJobs } from "./production-pc";
import { Queue } from "./queue";
import * as releaseRecovery from "./release-recovery";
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

test("complete() runs independent GitHub reads concurrently and rejects mutated pre-transaction state", async () => {
  const head = "d".repeat(40);
  const branch = "stitch-pc/production-10-1-11-1";
  const dest = { full_name: "franprince/asaichi-coffee", private: true };
  const actor = { login: "franprince" };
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

  const workflowBody =
    ("          ref: " + merge + "\n").repeat(5) + "MIGRATION_BASE: " + main + "\n";
  const workflowText =
    "name: Asaichi production verification\non:\n  push:\n    branches: [" +
    branch +
    "]\n" +
    workflowBody;
  const expectedNormalized = workflowBody.replaceAll(merge, "MERGE").replaceAll(main, "BASE");
  const realDigest = releaseRecovery.digest;
  const digestSpy = spyOn(releaseRecovery, "digest").mockImplementation((text: string) =>
    text === expectedNormalized
      ? "a49c2294414b282426cf9db9e2a2c01318029f79d24f7d3f69777f29deb5c0e8"
      : realDigest(text),
  );

  try {
    for (const mode of [
      "ok",
      "main_advances_during_revalidation",
      "mutated_source",
      "mutated_main",
    ] as const) {
      const { db, releases } = fixture();
      let sourceCalls = 0;
      let mainCalls = 0;
      let mainSha = mode === "mutated_main" ? "f".repeat(40) : merge;
      let inFlight = 0;
      let maxInFlight = 0;
      const api = async (path: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        try {
          if (path === "pulls/353") {
            return {
              number: 353,
              state: "closed",
              merged: true,
              merge_commit_sha: merge,
              base: { repo: dest, ref: "main" },
              head: { repo: dest, ref: "release/old", sha },
            };
          }
          if (path === "actions/runs?event=push&head_sha=" + merge + "&per_page=100") {
            sourceCalls++;
            const attempt = mode === "mutated_source" && sourceCalls > 1 ? 2 : 1;
            return {
              total_count: 2,
              workflow_runs: [
                {
                  id: 10,
                  run_attempt: attempt,
                  path: ".github/workflows/checks.yml",
                  head_branch: "main",
                  head_sha: merge,
                  event: "push",
                  head_repository: dest,
                  actor,
                  triggering_actor: actor,
                  status: "completed",
                  conclusion: "failure",
                },
                {
                  id: 11,
                  run_attempt: 1,
                  path: ".github/workflows/post-deploy-smoke.yml",
                  head_branch: "main",
                  head_sha: merge,
                  event: "push",
                  head_repository: dest,
                  actor,
                  triggering_actor: actor,
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            };
          }
          if (path.startsWith("actions/runs/10/attempts/")) {
            if (mode === "main_advances_during_revalidation" && sourceCalls === 2) {
              mainSha = "e".repeat(40);
            }
            const attempt = path.includes("/attempts/2/") ? 2 : 1;
            return {
              total_count: 4,
              jobs: ["Verify", "Security audit", "Integration tests", "Container image"].map(
                (name, i) => ({
                  id: 100 + i,
                  name,
                  run_id: 10,
                  run_attempt: attempt,
                  head_sha: merge,
                  status: "completed",
                  conclusion: "failure",
                  runner_id: 0,
                  runner_name: "",
                  steps: [],
                  labels: ["ubuntu-latest"],
                  check_run_url:
                    "https://api.github.com/repos/franprince/asaichi-coffee/check-runs/" +
                    (100 + i),
                }),
              ),
            };
          }
          if (path === "actions/runs/11/attempts/1/jobs?per_page=100") {
            return {
              total_count: 1,
              jobs: [
                {
                  id: 200,
                  name: "Post-deploy smoke",
                  run_id: 11,
                  run_attempt: 1,
                  head_sha: merge,
                  status: "completed",
                  conclusion: "failure",
                  runner_id: 0,
                  runner_name: "",
                  steps: [],
                  labels: ["ubuntu-latest"],
                  check_run_url:
                    "https://api.github.com/repos/franprince/asaichi-coffee/check-runs/200",
                },
              ],
            };
          }
          if (path === "contents/.github/workflows/checks.yml?ref=" + head) {
            return { content: Buffer.from(workflowText).toString("base64") };
          }
          if (path === "actions/runs/99/attempts/1/jobs?per_page=100") {
            return {
              total_count: 5,
              jobs: Object.entries(suites).map(([name, steps], i) => ({
                name,
                runner_id: i + 1,
                runner_name: "stitch-" + String(i).repeat(16),
                run_id: 99,
                run_attempt: 1,
                head_sha: head,
                labels: ["stitch-pc-99"],
                status: "completed",
                conclusion: "success",
                steps: ["Run actions/checkout@pinned", ...steps].map((s) => ({
                  name: s,
                  conclusion: "success",
                })),
              })),
            };
          }
          if (path === "actions/runs?event=push&head_sha=" + head + "&per_page=100") {
            return {
              total_count: 1,
              workflow_runs: [
                {
                  id: 99,
                  run_attempt: 1,
                  path: ".github/workflows/checks.yml",
                  head_branch: branch,
                  head_sha: head,
                  event: "push",
                  head_repository: dest,
                  actor,
                  triggering_actor: actor,
                  status: "completed",
                  conclusion: "success",
                },
              ],
            };
          }
          if (path === "branches/" + branch) {
            return { commit: { sha: head, parents: [{ sha: merge }] } };
          }
          if (path === "branches/main") {
            mainCalls++;
            return {
              commit: {
                sha: mainSha,
                parents: [{ sha: main }, { sha }],
              },
            };
          }
          throw Error("unexpected " + path);
        } finally {
          inFlight--;
        }
      };

      if (mode === "ok") {
        await complete(db, [repo], [repo], merge, head, 99, api);
        expect(maxInFlight).toBeGreaterThanOrEqual(4);
        expect(sourceCalls).toBe(2);
        expect(mainCalls).toBe(1);
        expect(releases.list()[0].state).toBe("done");
        expect(releases.list()[0].ciUrl).toBe(
          "https://github.com/franprince/asaichi-coffee/actions/runs/99",
        );
      } else {
        await expect(complete(db, [repo], [repo], merge, head, 99, api)).rejects.toThrow(
          "Unverified",
        );
        expect(maxInFlight).toBeGreaterThanOrEqual(4);
        expect(sourceCalls).toBe(2);
        expect(mainCalls).toBe(mode === "mutated_source" ? 0 : 1);
        expect(releases.list()[0].state).toBe("failed");
      }
    }
  } finally {
    digestSpy.mockRestore();
  }
});
