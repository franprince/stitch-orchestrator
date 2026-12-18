import { expect, test } from "bun:test";
import { checks } from "./ci";
import { inspectWorkflow } from "./onboard";
import { pcWait, unstarted } from "./pc-ci";
import { requests } from "./pc-queue";
import { Worker, type Batch } from "./worker";
import { Queue } from "./queue";

const repo = "asaichi-coffee";
const dest = { full_name: "franprince/asaichi-coffee", private: true };
const base = "a".repeat(40),
  head = "b".repeat(40);
function make() {
  const q = new Queue();
  const b: Batch = {
    id: "batch",
    repo,
    state: "checking",
    reviewVerdict: "ok",
    session: "session",
    items: [1, 2].map((pr) => ({
      pr,
      head_sha: String(pr).repeat(40),
      paths: ["apps/frontend/test.ts"],
      lines: 1,
    })),
    attempt: 1,
    started: Date.now(),
    base_sha: base,
    head,
    pr: 3,
  };
  const ref = "claude/stitch-batch";
  const candidate = {
    number: 3,
    state: "open",
    merged: false,
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    base: { repo: dest, sha: base, ref: "develop" },
    head: { repo: dest, ref, sha: head },
  };
  const run = {
    id: 15,
    run_attempt: 1,
    event: "pull_request",
    path: ".github/workflows/checks.yml",
    head_repository: dest,
    head_branch: ref,
    head_sha: head,
    status: "completed",
    conclusion: "failure",
    created_at: new Date().toISOString(),
    pull_requests: [candidate],
  };
  const jobs = checks[repo].map((name, i) => ({
    id: i + 10,
    name,
    run_id: 15,
    run_attempt: 1,
    head_sha: head,
    runner_name: "",
    runner_id: 0,
    steps: [],
    labels: ["ubuntu-latest"],
    conclusion: "failure",
    check_run_url:
      "https://api.github.com/repos/" +
      dest.full_name +
      "/check-runs/" +
      (i + 10),
  }));
  let merges = 0;
  const boot = () =>
    new Worker(
      q,
      () => async (path, method, body) => {
        if (path === "branches/develop") return { commit: { sha: base } };
        if (path === "pulls/3") return candidate;
        if (path === "pulls/1" || path === "pulls/2")
          return {
            ...candidate,
            number: +path.at(-1)!,
            head: {
              repo: dest,
              ref: "stitch/test",
              sha: path.at(-1)!.repeat(40),
            },
          };
        if (path.startsWith("pulls/3/reviews?")) return [];
        if (path.startsWith("actions/runs?"))
          return path.includes(head)
            ? { total_count: 1, workflow_runs: [run] }
            : { total_count: 0, workflow_runs: [] };
        if (
          path.startsWith("actions/runs/15/attempts/1/jobs?") ||
          path.startsWith("actions/runs/16/jobs?")
        )
          return { total_count: jobs.length, jobs };
        if (method === "PUT" && path === "pulls/3/merge") {
          expect(body).toEqual({ sha: head, merge_method: "squash" });
          merges++;
          return { merged: true };
        }
        throw Error("unexpected call " + path);
      },
      fetch,
      {},
    );
  const worker = boot();
  worker.save(b, "checking");
  return { b, q, boot, worker, run, jobs, candidate, merges: () => merges };
}
test("private unstarted jobs wait for the PC across restarts and a fresh run still needs every job", async () => {
  const s = make();
  await s.worker.step(s.b);
  expect(s.b.message).toBe(pcWait);
  expect(s.b.state).toBe("hold");
  expect(requests(s.q.db, [repo])).toMatchObject([
    { run: 15, pr: 3, base, head, jobs: checks[repo] },
  ]);
  const w = s.boot();
  const b = w.all()[0];
  b.state = "waiting";
  b.started -= 10_000_000;
  await w.step(b, false);
  expect(s.merges()).toBe(0);
  s.run.id = 16;
  s.run.conclusion = "success";
  for (const j of s.jobs) j.conclusion = "success";
  s.jobs.pop();
  await w.step(b, false);
  expect(s.merges()).toBe(0);
  expect(requests(s.q.db, [repo])).toEqual([]);
});
test("approved local CI can finish after the original timeout on the exact candidate", async () => {
  const s = make();
  await s.worker.step(s.b);
  s.b.state = "waiting";
  s.b.started -= 10_000_000;
  s.run.id = 16;
  s.run.conclusion = "success";
  for (const j of s.jobs) j.conclusion = "success";
  await s.boot().step(s.b, false);
  expect(s.merges()).toBe(1);
  expect(requests(s.q.db, [repo])).toEqual([]);
});
test("skip real job failures, mixed errors, incomplete jobs, local runs and public repositories", async () => {
  for (const change of [
    { runner_id: 1 },
    { steps: [{}] },
    { runner_name: "runner" },
    { labels: ["stitch-pc-15"] },
    { head_sha: "old" },
    { check_run_url: "wrong" },
    { run_attempt: 2 },
    { conclusion: "cancelled" },
  ]) {
    const s = make();
    Object.assign(s.jobs[0], change);
    expect(
      await unstarted(s.worker.client(repo), repo, head, s.run),
    ).toBeUndefined();
  }
  const s = make();
  s.jobs.pop();
  expect(
    await unstarted(s.worker.client(repo), repo, head, s.run),
  ).toBeUndefined();
  expect(
    await unstarted(s.worker.client(repo), repo, head, {
      ...s.run,
      head_repository: { ...dest, private: false },
    }),
  ).toBeUndefined();
});
test("paused, disabled and superseded requests never reach the runner", async () => {
  const s = make();
  await s.worker.step(s.b);
  expect(requests(s.q.db, [])).toEqual([]);
  s.q.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [
    repo,
    Date.now(),
  ]);
  expect(requests(s.q.db, [repo])).toEqual([]);
  s.q.db.run("UPDATE pauses SET ended=?", [Date.now()]);
  s.worker.save({ ...s.b, id: "new" }, "awaiting");
  expect(requests(s.q.db, [repo])).toEqual([]);
});
test("the extra label must require a private repo, owner, matching head and develop", () => {
  const workflow = `on:
  pull_request:
    branches: [develop, main]
    types: [opened, synchronize, reopened, labeled]
jobs:
  verify:
    if: >-
      \${{ !startsWith(github.head_ref, 'stitch/') || (github.event.action == 'labeled'
      && (github.event.label.name == 'stitch-ci' || (github.event.label.name == 'stitch-ci-pc' && github.event.repository.private == true && github.actor == github.repository_owner)) && github.base_ref == 'develop'
      && github.event.pull_request.head.repo.full_name == github.repository) }}
    name: "\${{ startsWith(github.head_ref, 'stitch/') && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc' && 'Await integration' || 'Verify' }}"
`;
  expect(inspectWorkflow(workflow, ["Verify"])).toBeTrue();
  for (const term of [
    "github.actor",
    "github.event.repository.private",
    "github.base_ref",
    "github.event.pull_request.head.repo.full_name",
  ])
    expect(() =>
      inspectWorkflow(workflow.replace(term, "true"), ["Verify"]),
    ).toThrow();
});
