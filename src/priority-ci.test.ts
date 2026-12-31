import { expect, test } from "bun:test";
import { successfulActions } from "./priority-ci";

const head = "a".repeat(40),
  base = "b".repeat(40);
const target = { repo: "bookmark-save", pr: 107, branch: "stitch/pr-107", head, base };
function run(id = 42, file = "stitch-ci.yml", repo = target.repo) {
  return {
    id,
    run_attempt: 2,
    path: ".github/workflows/" + file,
    event: "pull_request",
    head_sha: head,
    head_branch: target.branch,
    head_repository: { full_name: "franprince/" + repo },
    status: "completed",
    conclusion: "success",
    pull_requests: [{ number: 107, base: { ref: "develop", sha: base }, head: { sha: head } }],
  };
}
function job(run_id = 42, name = "Stitch verify") {
  return {
    run_id,
    run_attempt: 2,
    head_sha: head,
    name,
    status: "completed",
    conclusion: "success",
  };
}
function actions(runs: ReturnType<typeof run>[], jobs = [job()]) {
  return {
    runs: async () => ({ total_count: runs.length, workflow_runs: runs }),
    jobs: async (id: number) => {
      const matching = jobs.filter((j) => j.run_id === id);
      return { total_count: matching.length, jobs: matching };
    },
  };
}

test("Actions priority requires the latest complete PR run on the exact revision and job attempt", async () => {
  const check = (api: ReturnType<typeof actions>) => successfulActions(api, target, true);
  expect(await check(actions([run(42, "other.yml")]))).toBeFalse();
  const previous = { ...run(41), conclusion: "failure" };
  expect(await check(actions([run(), previous]))).toBeTrue();
  for (const change of [
    { head_sha: base },
    { head_branch: "stitch/other" },
    { event: "push" },
    { head_repository: { full_name: "fork/bookmark-save" } },
    { status: "queued" },
    { conclusion: "skipped" },
    { pull_requests: [] },
  ])
    expect(await check(actions([run(), { ...run(43), ...change }], [job(), job(43)]))).toBeFalse();
  for (const change of [{ base: head }, { pr: 108 }, { head: base }])
    expect(await successfulActions(actions([run()]), { ...target, ...change }, true)).toBeFalse();
  for (const change of [
    { name: "Other" },
    { run_attempt: 1 },
    { head_sha: base },
    { status: "queued" },
    { conclusion: "skipped" },
    { conclusion: "failure" },
  ])
    expect(await check(actions([run()], [{ ...job(), ...change }]))).toBeFalse();
  expect(
    await check({
      ...actions([run()]),
      runs: async () => ({ total_count: 2, workflow_runs: [run()] }),
    }),
  ).toBeFalse();
  expect(
    await check({ ...actions([run()]), jobs: async () => ({ total_count: 2, jobs: [job()] }) }),
  ).toBeFalse();
});

test("maintainer priority needs both required jobs even when publish is skipped", async () => {
  const repo = "stitch-orchestrator";
  const verify = run(42, "ci.yml", repo);
  const build = run(43, "container-release.yml", repo);
  const jobs = [
    job(42, "Verify"),
    job(43, "Build and smoke test container"),
    { ...job(43, "Publish attested GHCR image"), conclusion: "skipped" },
  ];
  const check = (runs: ReturnType<typeof run>[]) =>
    successfulActions(actions(runs, jobs), { ...target, repo }, false);
  expect(await check([verify])).toBeFalse();
  expect(await check([build, verify])).toBeTrue();
  jobs[1].conclusion = "skipped";
  expect(await check([build, verify])).toBeFalse();
});
