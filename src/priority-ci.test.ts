import { expect, test } from "bun:test";
import { ActionsPriority, successfulActions } from "./priority-ci";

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
  const check = (api: ReturnType<typeof actions>) => successfulActions(api, target, true, {});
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
    expect(
      await successfulActions(actions([run()]), { ...target, ...change }, true, {}),
    ).toBeFalse();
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
    successfulActions(actions(runs, jobs), { ...target, repo }, false, {});
  expect(await check([verify])).toBeFalse();
  expect(await check([build, verify])).toBeTrue();
  jobs[1].conclusion = "skipped";
  expect(await check([build, verify])).toBeFalse();
});

test("optional skipped jobs in a different workflow preserve CI priority", async () => {
  const runs = [run(), run(43, "preview.yml")];
  const optional = { ...job(43, "Stitch verify"), conclusion: "skipped" };
  const check = (jobs: ReturnType<typeof job>[]) =>
    successfulActions(actions(runs, jobs), target, true, {});
  expect(await check([job(), job(43, "Preview"), optional])).toBeTrue();
  expect(await check([job(), optional])).toBeTrue();
  expect(await check([{ ...job(), conclusion: "skipped" }, job(43)])).toBeFalse();
  expect(await check([job(), { ...optional, conclusion: "failure" }])).toBeFalse();
  expect(await check([job(), { ...optional, status: "queued" }])).toBeFalse();
  runs[1].conclusion = "skipped";
  expect(await check([job(), optional])).toBeTrue();
  expect(await check([job(), job(43, "Preview")])).toBeFalse();
  runs[0].conclusion = "skipped";
  expect(await check([job(), optional])).toBeFalse();
});

test("an import without a CI policy cannot earn priority from the runs it happens to have", async () => {
  const repo = "unconfigured-import";
  const x = { ...target, repo };
  const lint = run(42, "lint.yml", repo);
  const onlyLint = actions([lint], [job(42, "lint")]);
  const skipped = actions(
    [lint],
    [job(42, "lint"), { ...job(42, "tests"), conclusion: "skipped" }],
  );
  for (const api of [onlyLint, skipped, actions([run(42, "stitch-ci.yml", repo)])])
    expect(await successfulActions(api, x, false, {})).toBeFalse();
  const env = {
    UNCONFIGURED_IMPORT_CI_WORKFLOW: "lint.yml",
    UNCONFIGURED_IMPORT_CI_JOBS: "lint,tests",
  };
  expect(await successfulActions(skipped, x, false, env)).toBeFalse();
  expect(await successfulActions(onlyLint, x, false, env)).toBeFalse();
  expect(
    await successfulActions(actions([lint], [job(42, "lint"), job(42, "tests")]), x, false, env),
  ).toBeTrue();
});

test("setting only the CI gate or workflow does not declare the default Verify job", async () => {
  const repo = "partial-import";
  const x = { ...target, repo };
  const api = actions(
    [run(42, "ci.yml", repo)],
    [job(42, "Verify"), { ...job(42, "Tests"), conclusion: "skipped" }],
  );
  for (const env of [
    { PARTIAL_IMPORT_CI_GATE: "actions" },
    { PARTIAL_IMPORT_CI_WORKFLOW: "ci.yml" },
    { PARTIAL_IMPORT_CI_GATE: "checks", PARTIAL_IMPORT_CI_WORKFLOW: "ci.yml" },
  ])
    expect(await successfulActions(api, x, false, env)).toBeFalse();
  expect(
    await successfulActions(api, x, false, { PARTIAL_IMPORT_CI_JOBS: "Verify,Tests" }),
  ).toBeFalse();
  expect(await successfulActions(api, x, false, { PARTIAL_IMPORT_CI_JOBS: "Verify" })).toBeTrue();
});

test("a timeout rotates the first Actions reads per project across reordered inventories", async () => {
  const priority = new ActionsPriority();
  const env = { GITHUB_TOKEN: "test-priority" };
  const poll = async (repo: string, prs: number[]) => {
    const controller = new AbortController();
    const seen: number[] = [];
    const targets = prs.map((pr) => ({
      ...target,
      repo,
      pr,
      head: pr.toString(16).padStart(40, "0"),
    }));
    const request = (async (url: string, init: RequestInit) => {
      const sha = new URL(url).searchParams.get("head_sha");
      if (sha) {
        const pr = Number.parseInt(sha, 16);
        seen.push(pr);
        if (pr <= 3) {
          // Simulate three concurrent requests that use up the entire budget.
          await new Promise((_, reject) => {
            init.signal!.addEventListener("abort", () => reject(Error("timeout")), { once: true });
            if (seen.filter((n) => n <= 3).length === 3) controller.abort();
          });
        }
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              ...run(pr, "stitch-ci.yml", repo),
              head_sha: sha,
              pull_requests: [{ number: pr, head: { sha }, base: { ref: "develop", sha: base } }],
            },
          ],
        });
      }
      const id = Number(url.match(/runs\/(\d+)\/jobs/)?.[1]);
      return Response.json({
        total_count: 1,
        jobs: [{ ...job(id), head_sha: targets.find((t) => t.pr === id)!.head }],
      });
    }) as typeof fetch;
    const hints = await priority.hints({
      repo,
      targets,
      managed: true,
      request,
      stopped: () => false,
      env,
      signal: controller.signal,
    });
    return { seen, green: [...hints.keys()] };
  };
  const first = { seen: [1, 2, 3], green: [] };
  expect(await poll("one", [1, 2, 3, 4])).toEqual(first);
  expect(await poll("two", [4, 3, 2, 1])).toEqual(first);
  expect(await poll("one", [2, 1, 4, 3])).toEqual({ seen: [4, 1, 2, 3], green: [4] });
  expect(await poll("two", [1, 2, 3, 5])).toEqual({ seen: [5, 1, 2, 3], green: [5] });
  expect(await poll("one", [1, 2, 3, 4])).toEqual({ seen: [3, 4, 1, 2], green: [4] });
});
