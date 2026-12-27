import { expect, test } from "bun:test";
import { inspectConcurrency } from "./batch-limits";
import { checks } from "./ci";
import { retryRun, retryWait } from "./ci-retry";
import { Dashboard } from "./dashboard";
import { GitHubError } from "./github";
import { GitHubLogin } from "./oauth";
import { inspectWorkflow } from "./onboard";
import { approvedBatch, batchBranch, pcTarget, pcWait, unstarted } from "./pc-ci";
import { requests } from "./pc-queue";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { type Batch, Worker } from "./worker";

const repo = "asaichi-coffee";
const dest = { full_name: "franprince/asaichi-coffee", private: true };
const base = "a".repeat(40),
  head = "b".repeat(40);
function make(manual = false) {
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
    status: "completed",
    runner_name: "",
    runner_id: 0,
    steps: [],
    labels: ["ubuntu-latest"],
    conclusion: "failure",
    check_run_url: "https://api.github.com/repos/" + dest.full_name + "/check-runs/" + (i + 10),
  }));
  let merges = 0;
  const writes: string[] = [];
  const options = { lost: false, review: false, refused: false, unavailable: false };
  const boot = () =>
    new Worker(
      q,
      () => async (path, method, body) => {
        if (options.unavailable && path.includes("/jobs?")) throw new GitHubError(503, "GET", path);
        if (manual) {
          if (path.startsWith("contents/.github/workflows/checks.yml?ref=" + base)) {
            const guard =
              "!startsWith(github.head_ref, 'stitch/') || (github.event.action == 'labeled' && github.event.label.name == 'stitch-ci' && github.base_ref == 'develop' && github.event.pull_request.head.repo.full_name == github.repository)";
            const config = {
              on: {
                pull_request: {
                  branches: ["develop"],
                  types: ["opened", "synchronize", "reopened", "labeled"],
                },
              },
              jobs: Object.fromEntries(
                checks[repo].map((name, index) => ["job" + index, { name, if: guard }]),
              ),
            };
            return {
              encoding: "base64",
              content: Buffer.from(JSON.stringify(config)).toString("base64"),
            };
          }
          if (path.includes("/reviews?"))
            return options.review ? [{ state: "CHANGES_REQUESTED" }] : [];
          if (path === "labels/stitch-ci") return {};
          if (method === "POST" && path === "issues/" + candidate.number + "/labels") {
            writes.push(JSON.stringify(body));
            if (options.refused) throw new GitHubError(403, "POST", path);
            if (options.lost) throw Error("disconnected");
            return [{ name: "stitch-ci" }];
          }
          if (path === "git/commits/" + "f".repeat(40))
            return {
              sha: "f".repeat(40),
              parents: [{ sha: base }, { sha: head }],
              tree: { sha: "c".repeat(40) },
            };
          if (path === "pulls/" + candidate.number) return candidate;
        }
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
          path.startsWith("actions/runs/" + run.id + "/attempts/1/jobs?") ||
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
  return {
    b,
    q,
    boot,
    worker,
    run,
    jobs,
    candidate,
    writes,
    options,
    merges: () => merges,
  };
}
test("only the authenticated dashboard may retry the current reviewed head once", async () => {
  const s = make(true);
  const panel = new Dashboard(
    s.worker,
    new Releases(s.q.db),
    [repo],
    [],
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
  );
  const origin = "https://stitch.franprince.dev";
  const sid = "e".repeat(64),
    csrf = "x".repeat(64);
  panel.sessions.set(sid, { csrf, expires: Date.now() + 60000 });
  const submit = (from: string, token: string, sha = head, cookie = "__Host-stitch=" + sid) =>
    panel.handle(
      new Request(origin + "/dashboard/retry-ci", {
        method: "POST",
        headers: { cookie, origin: from },
        body: new URLSearchParams({ batch: s.b.id, head: sha, csrf: token }),
      }),
    );
  expect(panel.snapshot(csrf).currentBatches[0].retryHead).toBeUndefined();
  await s.worker.step(s.b);
  expect(panel.snapshot(csrf).currentBatches[0].retryHead).toBe(head);
  expect((await submit(origin, csrf, head, "")).status).toBe(403);
  expect((await submit("https://invalid.test", csrf)).status).toBe(403);
  expect((await submit(origin, "bad")).status).toBe(403);
  expect((await submit(origin, csrf, base)).status).toBe(409);
  expect(s.writes).toEqual([]);
  const result = await submit(origin, csrf);
  expect(result.status).toBe(200);
  const body = await result.json();
  expect(body.result).toBe("sent");
  expect(body.csrf).not.toBe(csrf);
  expect((await submit(origin, csrf)).status).toBe(403);
  expect((await submit(origin, body.csrf)).status).toBe(409);
  expect(s.writes).toHaveLength(1);
  expect(panel.snapshot(body.csrf).currentBatches[0].retryHead).toBeUndefined();
});
test("a definite label refusal preserves a reviewed public batch for a later retry", async () => {
  const s = make(true);
  const publicRepo = { ...dest, private: false };
  s.run.head_repository = publicRepo;
  s.candidate.head.repo = s.candidate.base.repo = publicRepo;
  s.worker.save(s.b, "waiting", "Required CI unavailable");
  s.options.refused = true;
  const retry = () => s.worker.retryCI(s.b.id, head, [repo], () => true);
  expect(await retry()).toBe("refused");
  expect(s.worker.all()[0]).toEqual(s.b);
  s.options.refused = false;
  expect(await retry()).toBe("sent");
  expect(requests(s.q.db, [repo])).toEqual([]);
});
test("manual CI retry reserves one new GitHub run and still allows a new billing fallback", async () => {
  const s = make(true);
  await s.worker.step(s.b);
  const send = () => s.worker.retryCI(s.b.id, head, [repo], () => true);
  expect(await Promise.all([send(), send()])).toEqual(["sent", "stale"]);
  expect(s.writes).toEqual([JSON.stringify({ labels: ["stitch-ci"] })]);
  const w = s.boot();
  const b = w.all()[0];
  expect(b).toMatchObject({
    message: retryWait,
    retryAfter: 15,
    started: s.b.started,
    session: s.b.session,
  });
  expect(requests(s.q.db, [repo])).toEqual([]);
  await w.step(b, false);
  expect(b.message).toBe(retryWait);
  s.run.id = 16;
  for (const j of s.jobs) j.run_id = 16;
  await w.step(b, false);
  expect(requests(s.q.db, [repo])).toMatchObject([{ run: 16 }]);
  expect(s.merges()).toBe(0);
});
test("lost manual response on a one-PR batch cannot trigger another POST or accept old CI", async () => {
  const s = make(true);
  s.b.items = s.b.items.slice(0, 1);
  s.b.pr = s.candidate.number = 1;
  s.run.head_branch = s.candidate.head.ref = "stitch/test";
  Object.assign(s.candidate, { merge_commit_sha: "f".repeat(40) });
  s.b.direct = {
    tree: "c".repeat(40),
    result: head,
    branch: "stitch/test",
    ci: { after: 4, start: Date.now() },
  };
  s.worker.save(s.b, "waiting", "Required CI unavailable");
  s.options.lost = true;
  const send = () => s.boot().retryCI(s.b.id, head, [repo], () => true);
  expect(await send()).toBe("unknown");
  expect(await send()).toBe("stale");
  const b = s.worker.all()[0];
  expect(b.direct?.ci?.after).toBe(15);
  await s.worker.step(b, false);
  expect(b.message).toBe(retryWait);
  expect(s.writes).toHaveLength(1);
  expect(s.merges()).toBe(0);
});
test("manual CI rejects active, stale, paused, superseded or unapproved requests", async () => {
  for (const reason of [
    "running",
    "green",
    "paused",
    "stale",
    "base",
    "review",
    "unapproved",
    "new",
    "expired",
    "disabled",
  ]) {
    const s = make(true);
    await s.worker.step(s.b);
    if (reason === "running") s.run.status = "in_progress";
    if (reason === "green") s.run.conclusion = "success";
    if (reason === "review") s.options.review = true;
    if (reason === "base") s.candidate.base.sha = "c".repeat(40);
    if (reason === "unapproved")
      s.worker.save({ ...s.b, reviewVerdict: "blocked" }, "waiting", pcWait);
    if (reason === "new") s.worker.save({ ...s.b, id: "next" }, "awaiting");
    if (reason === "paused")
      s.q.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [repo, Date.now()]);
    expect(
      await s.worker.retryCI(
        s.b.id,
        reason === "stale" ? base : head,
        reason === "disabled" ? [] : [repo],
        () => reason !== "expired",
      ),
    ).toBe("stale");
    expect(s.writes).toEqual([]);
  }
});
test("integration fallback suspends planning until the candidate finishes, unrelated integrations still block", async () => {
  const s = make();
  await s.worker.step(s.b);
  s.b.recoveryChecked = Date.now();
  s.worker.save(s.b, "waiting", pcWait);
  let planned = 0;
  const worker = new Worker(s.q, () => async (path) => {
    if (path.startsWith("pulls?state=open")) {
      planned++;
      return [{ ...s.candidate, number: 77 }];
    }
    throw Error("Unexpected lookup " + path);
  });
  await worker.tick([repo]);
  expect(planned).toBe(0);
  expect(worker.projectCIWait(repo)?.pr).toBe(3);
  s.worker.save(s.b, "done");
  await worker.tick([repo]);
  expect(planned).toBe(1);
  expect(worker.planningNote(repo)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("#77"),
  });
});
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
    expect(await unstarted(s.worker.client(repo), repo, head, s.run)).toBeUndefined();
  }
  const s = make();
  s.jobs.pop();
  expect(await unstarted(s.worker.client(repo), repo, head, s.run)).toBeUndefined();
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
  s.q.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [repo, Date.now()]);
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
    expect(() => inspectWorkflow(workflow.replace(term, "true"), ["Verify"])).toThrow();
});

test("approvedBatch, batchBranch and pcTarget enforce batch approval and run PR matching", () => {
  const s = make();
  expect(approvedBatch(s.b)).toBeTrue();
  expect(batchBranch(s.b)).toBe("claude/stitch-batch");
  expect(
    batchBranch({
      ...s.b,
      direct: { branch: "stitch/direct-1", result: head, tree: "c".repeat(40) },
    }),
  ).toBe("stitch/direct-1");
  for (const invalid of [
    { reviewVerdict: "blocked" as const },
    { session: undefined },
    { items: [] },
    { pr: undefined },
    { head: undefined },
  ]) {
    expect(approvedBatch({ ...s.b, ...invalid })).toBeFalse();
    expect(pcTarget({ ...s.b, ...invalid }, s.candidate, s.run)).toBeFalse();
  }
  expect(pcTarget(s.b, s.candidate, s.run)).toBeTrue();
  for (const badRun of [
    { pull_requests: [] },
    { pull_requests: undefined },
    { pull_requests: [{ ...s.candidate, number: 999 }] },
    { pull_requests: [{ ...s.candidate, base: { ...s.candidate.base, ref: "main" } }] },
    { pull_requests: [{ ...s.candidate, base: { ...s.candidate.base, sha: "9".repeat(40) } }] },
    { pull_requests: [{ ...s.candidate, head: { ...s.candidate.head, sha: "9".repeat(40) } }] },
  ]) {
    expect(pcTarget(s.b, s.candidate, { ...s.run, ...badRun })).toBeFalse();
  }
});

test("retryRun enforces run PR matching and site-specific PR guards", async () => {
  const cases: Array<() => ReturnType<typeof make>> = [
    () => {
      const s = make(true);
      s.run.pull_requests = [
        { ...s.candidate, base: { ...s.candidate.base, sha: "9".repeat(40) } },
      ];
      return s;
    },
    () => {
      const s = make(true);
      s.candidate.mergeable = false;
      return s;
    },
    () => {
      const s = make(true);
      Object.assign(s.candidate, { auto_merge: { enabled_by: { login: "owner" } } });
      return s;
    },
    () => {
      const s = make(true);
      Object.assign(s.candidate, { labels: [{ name: "rejected" }] });
      return s;
    },
    () => {
      const s = make(true);
      s.candidate.base.repo = { full_name: "other/asaichi-coffee", private: true };
      return s;
    },
    () => {
      const s = make(true);
      s.candidate.base.sha = "9".repeat(40);
      return s;
    },
  ];
  for (const setup of cases) {
    const s = setup();
    const res = await retryRun(
      s.b,
      s.worker.client(repo),
      () => true,
      () => () => {},
    );
    expect(res).toBe("stale");
    expect(s.writes).toEqual([]);
  }
});

test("a stranded queued PC run returns to the original request only after matching its approved inputs", async () => {
  for (const issue of ["ok", "actor", "label", "base", "review", "attempt", "auto", "fork"]) {
    const s = make(true);
    await s.worker.step(s.b);
    const pc = s.b.pc;
    Object.assign(s.run, {
      id: 16,
      status: "queued",
      conclusion: null,
      actor: { login: issue === "actor" ? "other" : "franprince" },
    });
    Object.assign(s.candidate, {
      labels: issue === "label" ? [] : [{ name: "stitch-ci-pc" }],
      auto_merge: issue === "auto" ? {} : null,
    });
    if (issue === "review") s.options.review = true;
    if (issue === "base") s.candidate.base.sha = "d".repeat(40);
    if (issue === "attempt") s.run.run_attempt = 2;
    if (issue === "fork") s.run.head_repository = { ...dest, full_name: "other/repo" };
    s.worker.save(s.b, "waiting", "CI changed", { code: "ci_state_changed" });
    const w = s.boot();
    await w.step(w.all()[0], false);
    const queued = requests(s.q.db, [repo]);
    if (issue === "ok") expect(queued).toMatchObject([{ ...pc, pr: 3, head, base }]);
    else expect(queued).toEqual([]);
    expect(s.writes).toEqual([]);
    expect(s.merges()).toBe(0);
  }
});

test("interrupted integration CI retries once, requires a new run and preserves the review", async () => {
  for (const conclusion of ["cancelled", "timed_out", "startup_failure"]) {
    const s = make(true);
    s.run.conclusion = conclusion;
    for (const job of s.jobs) job.conclusion = conclusion;
    await s.worker.step(s.b);
    expect(s.writes).toHaveLength(1);
    const w = s.boot();
    const b = w.all()[0];
    expect(b).toMatchObject({
      state: "waiting",
      message: retryWait,
      retryAfter: 15,
      session: "session",
    });
    s.run.conclusion = "success";
    await w.step(b);
    expect(s.merges()).toBe(0);
    s.run.id = 16;
    for (const job of s.jobs)
      Object.assign(job, {
        run_id: 16,
        conclusion: "success",
        runner_id: 22,
        steps: [{ name: "Test", conclusion: "success" }],
      });
    for (const invalid of [
      { run_id: 15 },
      { run_attempt: 2 },
      { head_sha: base },
      { runner_id: 0 },
      { conclusion: "skipped" },
      {
        steps: [
          { name: "Set up job", conclusion: "success" },
          { name: "Test", conclusion: "skipped" },
        ],
      },
    ]) {
      const previous = { ...s.jobs[0] };
      Object.assign(s.jobs[0], invalid);
      await w.step(b);
      expect(s.merges()).toBe(0);
      Object.assign(s.jobs[0], previous);
    }
    await w.step(b);
    expect(s.merges()).toBe(1);
    expect(s.writes).toHaveLength(1);
  }
});

test("lost or refused automatic retry cannot replay the label or start a new review", async () => {
  for (const outcome of ["lost", "refused"] as const) {
    const s = make(true);
    s.run.conclusion = "cancelled";
    for (const job of s.jobs) job.conclusion = "cancelled";
    s.options[outcome] = true;
    await s.worker.step(s.b);
    const w = s.boot();
    await w.step(w.all()[0]);
    s.run.id = 16;
    await w.step(w.all()[0]);
    expect(s.writes).toHaveLength(1);
    expect(s.merges()).toBe(0);
    expect(w.all()).toHaveLength(1);
    expect(w.canRetryCI(w.all()[0])).toBeTrue();
  }
});

test("automatic CI retry rejects unapproved, stale, opposed, paused or reserved work", async () => {
  for (const kind of [
    "review",
    "stale",
    "paused",
    "pc",
    "manual",
    "blocked",
    "skipped",
    "invalid",
    "failed job",
    "failed step",
  ]) {
    const s = make(true);
    s.run.conclusion = kind === "skipped" ? "skipped" : "timed_out";
    for (const job of s.jobs) job.conclusion = s.run.conclusion;
    if (kind === "failed job") s.jobs[0].conclusion = "failure";
    if (kind === "failed step") Object.assign(s.jobs[0], { steps: [{ conclusion: "failure" }] });
    if (kind === "review") s.options.review = true;
    if (kind === "stale") s.candidate.base.sha = "d".repeat(40);
    if (kind === "invalid") s.run.run_attempt = 0;
    if (kind === "blocked") s.b.reviewVerdict = "blocked";
    if (kind === "pc") s.b.pc = { run: 14, attempt: 1, checkIds: [1] };
    if (kind === "manual") s.worker.requests.enqueue({ repo, num: 1, sha: s.b.items[0].head_sha });
    if (kind === "paused")
      s.q.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [repo, Date.now()]);
    s.worker.save(s.b, "checking");
    await s.worker.step(s.b);
    expect(s.writes).toEqual([]);
    expect(s.merges()).toBe(0);
  }
});

test("a job read outage defers the candidate without manufacturing a repair or a PC request", async () => {
  const s = make(true);
  s.options.unavailable = true;
  await s.worker.tick([repo]);
  expect(s.worker.all()[0]).toMatchObject({ state: "checking", session: s.b.session });
  expect(s.writes).toEqual([]);
  expect(requests(s.q.db, [repo])).toEqual([]);
  s.options.unavailable = false;
  await s.boot().tick([repo]);
  expect(requests(s.q.db, [repo])).toMatchObject([{ run: 15, pr: 3, base, head }]);
  expect(s.merges()).toBe(0);
});

test("automatic retry cannot post after Actions starts a different attempt", async () => {
  const s = make(true);
  const api = s.worker.client(repo);
  s.run.conclusion = "cancelled";
  for (const job of s.jobs) job.conclusion = "cancelled";
  const result = await retryRun(
    s.b,
    async (path, method, body) => {
      if (path === "labels/stitch-ci") s.run.run_attempt++;
      return structuredClone(await api(path, method, body));
    },
    () => true,
    () => {
      throw Error("unexpected reservation");
    },
    true,
  );
  expect(result).toBe("stale");
  expect(s.writes).toEqual([]);
});

function createBarrier(expected: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    if (++arrived >= expected) release();
    await gate;
  };
}

test("retryRun runs pre-label validation reads concurrently, checks reviews after them, and runs post-label checks in TOCTOU order", async () => {
  const s = make(true);
  const api = s.worker.client(repo);
  const preWave = createBarrier(3);
  const reviewWave = createBarrier(3);
  let afterLabel = false;
  let preCompleted = 0;
  let preCount = 0;
  let reviewCount = 0;
  let reviewsAfterPre = true;
  const postOrder: string[] = [];
  const result = await retryRun(
    s.b,
    async (path, method, body) => {
      if (path === "labels/stitch-ci") {
        afterLabel = true;
        return api(path, method, body);
      }
      if (!afterLabel) {
        if (
          path.startsWith("actions/runs?") ||
          path === "pulls/3" ||
          path.startsWith("contents/.github/workflows/checks.yml?ref=")
        ) {
          preCount++;
          await preWave();
          const res = await api(path, method, body);
          preCompleted++;
          return res;
        }
        if (path.includes("/reviews?")) {
          if (preCompleted < 3) reviewsAfterPre = false;
          reviewCount++;
          await reviewWave();
        }
      } else if (path.startsWith("actions/runs?")) {
        postOrder.push("runs:start");
        const res = await api(path, method, body);
        postOrder.push("runs:end");
        return res;
      } else if (path === "pulls/3") {
        postOrder.push("pr:start");
        const res = await api(path, method, body);
        postOrder.push("pr:end");
        return res;
      } else if (path === "branches/develop") {
        postOrder.push("develop:start");
        const res = await api(path, method, body);
        postOrder.push("develop:end");
        return res;
      }
      return api(path, method, body);
    },
    () => true,
    () => () => {},
  );
  expect(result).toBe("sent");
  expect(preCount).toBe(3);
  expect(reviewCount).toBe(3);
  expect(reviewsAfterPre).toBe(true);
  expect(postOrder).toEqual([
    "runs:start",
    "runs:end",
    "pr:start",
    "pr:end",
    "develop:start",
    "develop:end",
  ]);
  expect(s.writes).toHaveLength(1);
});

test("retryRun checks branches/develop after post-label run and PR validations and aborts if develop advances", async () => {
  for (const delayedPath of ["actions/runs?", "pulls/3"] as const) {
    const s = make(true);
    const api = s.worker.client(repo);
    let afterLabel = false;
    let developSha = base;
    let postRunsCompleted = false;
    let postPRCompleted = false;
    let developCheckedAfterBoth = false;
    let reserved = false;
    let markDelayedStarted!: () => void;
    const delayedStarted = new Promise<void>((resolve) => {
      markDelayedStarted = resolve;
    });
    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });

    const resultPromise = retryRun(
      s.b,
      async (path, method, body) => {
        if (path === "labels/stitch-ci") {
          afterLabel = true;
          return api(path, method, body);
        }
        if (afterLabel) {
          if (path.startsWith("actions/runs?")) {
            if (delayedPath === "actions/runs?") {
              markDelayedStarted();
              await delayedGate;
            }
            const res = await api(path, method, body);
            postRunsCompleted = true;
            return res;
          }
          if (path === "pulls/3") {
            if (delayedPath === "pulls/3") {
              markDelayedStarted();
              await delayedGate;
            }
            const res = await api(path, method, body);
            postPRCompleted = true;
            return res;
          }
          if (path === "branches/develop") {
            developCheckedAfterBoth = postRunsCompleted && postPRCompleted;
            return { commit: { sha: developSha } };
          }
        }
        return api(path, method, body);
      },
      () => true,
      () => {
        reserved = true;
        return () => {};
      },
    );

    await delayedStarted;
    await Bun.sleep(0);
    developSha = "d".repeat(40);
    releaseDelayed();

    const result = await resultPromise;
    expect(result).toBe("stale");
    expect(developCheckedAfterBoth).toBe(true);
    expect(reserved).toBe(false);
    expect(s.writes).toEqual([]);
  }
});

test("retryRun checks the PR after post-label run validation and aborts if the PR head changes during the wait", async () => {
  const s = make(true);
  const api = s.worker.client(repo);
  let afterLabel = false;
  let prHeadSha = head;
  let postRunsCompleted = false;
  let prCheckedAfterRuns = false;
  let reserved = false;
  let markRunsStarted!: () => void;
  const runsStarted = new Promise<void>((resolve) => {
    markRunsStarted = resolve;
  });
  let releaseRuns!: () => void;
  const runsGate = new Promise<void>((resolve) => {
    releaseRuns = resolve;
  });

  const resultPromise = retryRun(
    s.b,
    async (path, method, body) => {
      if (path === "labels/stitch-ci") {
        afterLabel = true;
        return api(path, method, body);
      }
      if (path === "pulls/3") {
        if (afterLabel) prCheckedAfterRuns = postRunsCompleted;
        return {
          ...structuredClone(s.candidate),
          head: { ...s.candidate.head, sha: prHeadSha },
        };
      }
      if (afterLabel && path.startsWith("actions/runs?")) {
        markRunsStarted();
        await runsGate;
        const res = structuredClone(await api(path, method, body));
        postRunsCompleted = true;
        return res;
      }
      return structuredClone(await api(path, method, body));
    },
    () => true,
    () => {
      reserved = true;
      return () => {};
    },
  );

  await runsStarted;
  await Bun.sleep(0);
  prHeadSha = "e".repeat(40);
  releaseRuns();

  const result = await resultPromise;
  expect(result).toBe("stale");
  expect(prCheckedAfterRuns).toBe(true);
  expect(reserved).toBe(false);
  expect(s.writes).toEqual([]);
});

test("retryRun checks reviews after run and PR validations and aborts if changes are requested during the wait", async () => {
  for (const delayedPath of [
    "actions/runs?",
    "pulls/1",
    "contents/",
    "jobs?",
    "git/commits/",
  ] as const) {
    const s = make(true);
    s.b.items = s.b.items.slice(0, 1);
    s.b.pr = s.candidate.number = 1;
    s.run.head_branch = s.candidate.head.ref = "stitch/test";
    s.run.conclusion = "cancelled";
    for (const job of s.jobs) job.conclusion = "cancelled";
    Object.assign(s.candidate, { merge_commit_sha: "f".repeat(40) });
    s.b.direct = {
      tree: "c".repeat(40),
      result: head,
      branch: "stitch/test",
      ci: { after: 4, start: Date.now() },
    };
    const api = s.worker.client(repo);
    let validationCompleted = false;
    let reviewsCheckedAfterValidation = false;
    let changesRequestedDuringWait = false;
    let reserved = false;
    let markDelayedStarted!: () => void;
    const delayedStarted = new Promise<void>((resolve) => {
      markDelayedStarted = resolve;
    });
    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });

    const resultPromise = retryRun(
      s.b,
      async (path, method, body) => {
        if (
          (delayedPath === "actions/runs?" && path.startsWith("actions/runs?")) ||
          (delayedPath === "pulls/1" && path === "pulls/1") ||
          (delayedPath === "contents/" && path.startsWith("contents/")) ||
          (delayedPath === "jobs?" && path.includes("/jobs?")) ||
          (delayedPath === "git/commits/" && path.startsWith("git/commits/"))
        ) {
          markDelayedStarted();
          await delayedGate;
          const res = structuredClone(await api(path, method, body));
          validationCompleted = true;
          return res;
        }
        if (path.includes("/reviews?")) {
          reviewsCheckedAfterValidation = validationCompleted;
          if (changesRequestedDuringWait) {
            return [
              {
                id: 1,
                state: "CHANGES_REQUESTED",
                author_association: "OWNER",
                user: { id: 42, login: "owner" },
              },
            ];
          }
          return [];
        }
        return structuredClone(await api(path, method, body));
      },
      () => true,
      () => {
        reserved = true;
        return () => {};
      },
      true,
    );

    await delayedStarted;
    await Bun.sleep(0);
    changesRequestedDuringWait = true;
    releaseDelayed();

    const result = await resultPromise;
    expect(result).toBe("stale");
    expect(reviewsCheckedAfterValidation).toBe(true);
    expect(reserved).toBe(false);
    expect(s.writes).toEqual([]);
  }
});

test("retryRun bounds changesRequested to inspectConcurrency and stops queued reviews early", async () => {
  const makeLargeBatch = () => {
    const s = make(true);
    s.b.items = Array.from({ length: 10 }, (_, i) => ({
      pr: i + 10,
      head_sha: String(i % 10).repeat(40),
      paths: ["apps/frontend/test.ts"],
      lines: 1,
    }));
    return s;
  };

  // Bounded concurrency across 11 unique PRs (10 source + batch PR 3).
  const bounded = makeLargeBatch();
  const baseApi = bounded.worker.client(repo);
  let activeReviews = 0;
  let maxActiveReviews = 0;
  let totalReviews = 0;
  const boundedResult = await retryRun(
    bounded.b,
    async (path, method, body) => {
      if (path.includes("/reviews?")) {
        totalReviews++;
        maxActiveReviews = Math.max(maxActiveReviews, ++activeReviews);
        try {
          await Bun.sleep(5);
          return baseApi(path, method, body);
        } finally {
          activeReviews--;
        }
      }
      return baseApi(path, method, body);
    },
    () => true,
    () => () => {},
  );
  expect(boundedResult).toBe("sent");
  expect(totalReviews).toBe(11);
  expect(maxActiveReviews).toBe(inspectConcurrency);

  // Early stop when an earlier PR has changes requested.
  const opposed = makeLargeBatch();
  const opposedApi = opposed.worker.client(repo);
  const fetchedReviewPRs = new Set<number>();
  const opposedResult = await retryRun(
    opposed.b,
    async (path, method, body) => {
      const match = /^pulls\/(\d+)\/reviews\?/.exec(path);
      if (match) {
        const pr = Number(match[1]);
        fetchedReviewPRs.add(pr);
        if (pr === 10) {
          return [
            {
              id: 1,
              state: "CHANGES_REQUESTED",
              author_association: "OWNER",
              user: { id: 42, login: "owner" },
            },
          ];
        }
        await Bun.sleep(20);
        return [];
      }
      return opposedApi(path, method, body);
    },
    () => true,
    () => {
      throw Error("unexpected reservation");
    },
  );
  expect(opposedResult).toBe("stale");
  expect(opposed.writes).toEqual([]);
  expect(fetchedReviewPRs.size).toBeLessThan(11);

  // Early stop when current() flips to false mid-wave.
  const cancelled = makeLargeBatch();
  const cancelledApi = cancelled.worker.client(repo);
  const cancelledPRs = new Set<number>();
  let isCurrent = true;
  const cancelledResult = await retryRun(
    cancelled.b,
    async (path, method, body) => {
      const match = /^pulls\/(\d+)\/reviews\?/.exec(path);
      if (match) {
        const pr = Number(match[1]);
        cancelledPRs.add(pr);
        if (pr === 10) {
          isCurrent = false;
          return [];
        }
        await Bun.sleep(20);
        return [];
      }
      return cancelledApi(path, method, body);
    },
    () => isCurrent,
    () => {
      throw Error("unexpected reservation");
    },
  );
  expect(cancelledResult).toBe("stale");
  expect(cancelled.writes).toEqual([]);
  expect(cancelledPRs.size).toBeLessThan(11);

  // Zero API calls when current() is already false before Wave 1.
  const immediate = make(true);
  let calls = 0;
  const immediateResult = await retryRun(
    immediate.b,
    async () => {
      calls++;
      throw Error("unexpected API call");
    },
    () => false,
    () => {
      throw Error("unexpected reservation");
    },
  );
  expect(immediateResult).toBe("stale");
  expect(calls).toBe(0);
});

test("retryRun runs dependent Wave 2 checks only after Wave 1 passes and executes them concurrently", async () => {
  const setupDirectAuto = () => {
    const s = make(true);
    s.b.items = s.b.items.slice(0, 1);
    s.b.pr = s.candidate.number = 1;
    s.run.head_branch = s.candidate.head.ref = "stitch/test";
    s.run.conclusion = "cancelled";
    for (const job of s.jobs) job.conclusion = "cancelled";
    Object.assign(s.candidate, { merge_commit_sha: "f".repeat(40) });
    s.b.direct = {
      tree: "c".repeat(40),
      result: head,
      branch: "stitch/test",
      ci: { after: 4, start: Date.now() },
    };
    return s;
  };

  // Wave 1 failure skips Wave 2 (interruptedAttempt and mergeTree).
  const staleCase = setupDirectAuto();
  staleCase.candidate.mergeable = false;
  const staleApi = staleCase.worker.client(repo);
  const wave2Calls: string[] = [];
  const staleResult = await retryRun(
    staleCase.b,
    async (path, method, body) => {
      if (path.includes("/jobs?") || path.startsWith("git/commits/")) wave2Calls.push(path);
      return staleApi(path, method, body);
    },
    () => true,
    () => {
      throw Error("unexpected reservation");
    },
    true,
  );
  expect(staleResult).toBe("stale");
  expect(wave2Calls).toEqual([]);

  // Wave 1 success runs interruptedAttempt and mergeTree concurrently in Wave 2.
  const okCase = setupDirectAuto();
  const okApi = okCase.worker.client(repo);
  const wave2Barrier = createBarrier(2);
  let wave2Count = 0;
  const okResult = await retryRun(
    okCase.b,
    async (path, method, body) => {
      if (path.includes("/jobs?") || path.startsWith("git/commits/")) {
        wave2Count++;
        await wave2Barrier();
      }
      return okApi(path, method, body);
    },
    () => true,
    () => () => {},
    true,
  );
  expect(okResult).toBe("sent");
  expect(wave2Count).toBe(2);
  expect(okCase.writes).toHaveLength(1);
});
