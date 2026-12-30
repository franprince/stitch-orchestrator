import { expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checks, workflows } from "./ci-config";
import { registeredProject } from "./fixtures/project";
import { type API, GitHubError } from "./github";
import { disconnectRequest, requests } from "./pc-queue";
import { fullName, Queue } from "./queue";
import { defaultPolicy, nightly } from "./release-policy";
import {
  digest,
  matchesCandidateDigest,
  matchesCandidateTitle,
  type Release,
  reconcile,
  releaseBranch,
  releaseTitle,
} from "./release-recovery";
import { gate, Releases } from "./releases";
import { WorkerRollout } from "./worker-rollout";

const repo = "nihongo-renshuu",
  owner = { full_name: fullName(repo), private: true };
const start = Date.parse("2026-12-23T18:00:00Z"),
  main = "a".repeat(40),
  before = "b".repeat(40),
  dev = "c".repeat(40),
  synced = "d".repeat(40),
  merged = "e".repeat(40);
const minute = 60000;
const form = (extra = {}) =>
  new URLSearchParams({
    mode: "scheduled",
    days: "3",
    time: "23:45",
    timeoutMinutes: "30",
    retries: "2",
    retryMinutes: "2",
    revision: "0",
    ...extra,
  });

test("a long reservation catches only the latest scheduled version and respects manual mode", () => {
  const db = new Queue().db;
  const scheduler = new Releases(db);
  expect(scheduler.policies.change(repo, form())).toBe("saved");
  expect(scheduler.policies.change("asaichi-coffee", form({ mode: "manual" }))).toBe("saved");
  const since = Date.parse("2026-12-15T16:00:00-03:00");
  const now = new Date("2027-01-05T10:00:00-03:00");
  scheduler.enqueueNightlies([repo, "asaichi-coffee"], now, since);
  expect(scheduler.list()).toMatchObject([{ repo, version: "nightly-2026-12-30" }]);
});

test("per-project scheduling spans midnight once, respects weekdays and persists manual-only mode", async () => {
  const db = new Queue().db;
  const scheduler = new Releases(
    db,
    () => async (path) =>
      path.startsWith("branches") ? { commit: { sha: main } } : { ahead_by: 0 },
  );
  const p = scheduler.policies;
  expect(p.get(repo)).toEqual(defaultPolicy);
  expect(p.change(repo, form())).toBe("saved");
  expect(p.change(repo, form())).toBe("stale");
  for (const bad of [
    { days: "1,1" },
    { days: "7" },
    { time: "24:00" },
    { time: "8:00" },
    { timeoutMinutes: "0" },
    { retries: "11" },
    { retryMinutes: "-1" },
    { mode: "all" },
  ])
    expect(p.change(repo, form(bad))).toBe("invalid");
  const at = Date.parse("2026-12-24T02:45:00Z");
  expect(p.view([repo], new Date(at - 1))[repo].nextAt).toBe(at);
  expect(nightly(new Date(at - 1), p.get(repo))).toBeNull();
  expect(nightly(new Date(at + 59 * minute), p.get(repo))).toBe("nightly-2026-12-23");
  expect(nightly(new Date(at + 60 * minute), p.get(repo))).toBeNull();
  expect(nightly(new Date(at + 86400000), p.get(repo))).toBeNull();
  await scheduler.tick([repo], new Date(at));
  await scheduler.tick([repo], new Date(at + 50 * minute));
  expect(scheduler.list()).toHaveLength(1);
  expect(p.view([repo], new Date(at))[repo].nextAt).toBe(at + 7 * 86400000);
  expect(p.change(repo, form({ revision: "1", mode: "manual" }))).toBe("saved");
  const reboot = new Releases(db);
  expect(reboot.policies.view([repo])[repo].nextAt).toBeNull();
  expect(reboot.policies.get("spoty-stats")).toEqual(defaultPolicy);
  await reboot.tick([repo], new Date(at + 7 * 86400000));
  expect(reboot.list()).toHaveLength(1);
  expect(reboot.enqueue(repo, "manual")).toBeTrue();
});

test("read retries and timeout are pinned at enqueue and survive restarts", async () => {
  const db = new Queue().db;
  let calls = 0;
  const make = () =>
    new Releases(db, () => async () => {
      calls++;
      throw new GitHubError(503, "GET", "branches/main");
    });
  const r = make();
  r.policies.change(repo, form());
  r.enqueue(repo, "recover", new Date(start));
  r.policies.change(repo, form({ retryMinutes: "20", revision: "1" }));
  const tick = (minutes: number) => make().tick([repo], new Date(start + minutes * minute));
  await tick(0);
  await tick(1);
  expect(calls).toBe(1);
  expect(r.list()[0]).toMatchObject({ failures: 1, retryAt: start + 2 * minute });
  await tick(2);
  await tick(5);
  expect(calls).toBe(2);
  expect(r.list()[0].retryAt).toBe(start + 6 * minute);
  await tick(6);
  expect(r.list()[0]).toMatchObject({ state: "blocked", reason: { code: "retry_exhausted" } });
  expect(r.retry(repo, "recover", start + 7 * minute)).toBeTrue();
  expect(r.retry(repo, "recover")).toBeFalse();
  await tick(38);
  expect(r.list()[0].reason?.code).toBe("timeout");
});

const change = (sha: string, parent: string) => ({
  sha,
  parents: [{ sha: parent }],
  commit: { message: "feat: " + sha.slice(0, 5) },
});
function fixture(repo = "nihongo-renshuu") {
  const owner = { full_name: fullName(repo), private: true };
  const db = new Queue().db;
  const writes: string[] = [];
  const old = change(before, main);
  const pr = {
    number: 353,
    base: { ref: "main", sha: main, repo: owner },
    head: { ref: "release/original", sha: before, repo: owner },
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    title: "Release original",
    body: "",
    merge_commit_sha: merged,
  };
  const run = {
    id: 32,
    actor: { login: "franprince" },
    run_attempt: 1,
    head_repository: owner,
    head_sha: synced,
    head_branch: pr.head.ref,
    path: ".github/workflows/" + workflows[repo],
    event: "pull_request",
    created_at: new Date(start + 2 * minute).toISOString(),
    pull_requests: [
      { number: 353, head: { ref: pr.head.ref, sha: synced }, base: { ref: "main", sha: main } },
    ],
    status: "completed",
    conclusion: "success",
  };
  const control = {
    head: before,
    open: false,
    requested: false,
    lost: "",
    extra: false,
    ref: "",
    forward: true,
    job: "success",
    behind: false,
    fastForward: false,
    pc: false,
  };
  const api: API = async (path, method, body) => {
    const write = (v: unknown) => {
      writes.push(path);
      if (path === control.lost) throw Error("Response lost");
      return v;
    };
    if (path === "branches/develop") return { commit: { sha: control.head } };
    if (path === "branches/main") return { commit: { sha: main } };
    if (path === "branches/release/original") return { commit: { sha: control.ref } };
    if (path.startsWith("git/matching-refs")) return [];
    if (path.startsWith("compare/") && path.endsWith("?per_page=1"))
      return {
        base_commit: { sha: before },
        merge_base_commit: { sha: before },
        status: control.forward ? "ahead" : "diverged",
        ahead_by: 1,
        behind_by: 0,
      };
    if (path.startsWith("compare/")) {
      const newer =
        path.includes("..." + synced) || (control.fastForward && path.includes("..." + dev));
      const commits = newer ? [old, change(dev, before), change(synced, before)] : [old];
      return {
        ahead_by: commits.length,
        behind_by: control.behind && !newer ? 1 : 0,
        files: [],
        commits,
      };
    }
    if (path.startsWith("pulls?"))
      return control.open ? [pr, ...(control.extra ? [{ ...pr, number: 354 }] : [])] : [];
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") {
      control.ref = before;
      return write({ object: { sha: before } });
    }
    if (path === "pulls") {
      control.open = true;
      pr.body = (body as { body: string }).body;
      pr.head.sha = control.ref;
      return write(pr);
    }
    if (path === "pulls/353" && method === "PATCH") {
      pr.body = (body as { body: string }).body;
      return write(pr);
    }
    if (path === "pulls/353") return pr;
    if (path.includes("reviews?"))
      return control.requested
        ? [
            {
              id: 1,
              state: "CHANGES_REQUESTED",
              author_association: "OWNER",
              user: { id: 1, login: "owner" },
            },
          ]
        : [];
    if (path === "merges") {
      if (control.fastForward) {
        control.ref = dev;
        pr.head.sha = dev;
        return write({ sha: dev, parents: [{ sha: before }] });
      }
      control.ref = synced;
      pr.head.sha = synced;
      return write({
        sha: synced,
        parents: [{ sha: before }, { sha: control.behind ? main : dev }],
      });
    }
    if (path === "commits/" + synced)
      return { sha: synced, parents: [{ sha: before }, { sha: control.behind ? main : dev }] };
    if (path === "commits/" + merged)
      return { sha: merged, parents: [{ sha: main }, { sha: synced }] };
    if (path === "pulls/353/merge") {
      pr.merged = true;
      pr.state = "closed";
      return write({ merged: true, sha: merged });
    }
    if (path.startsWith("actions/runs?")) return { workflow_runs: [run] };
    if (path.endsWith("jobs?per_page=100"))
      return {
        total_count: checks[repo].length,
        jobs: checks[repo].map((name, i) => ({
          id: 17 + i,
          run_id: run.id,
          run_attempt: 1,
          name,
          head_sha: run.head_sha,
          conclusion: control.job,
          steps: control.pc ? [{ conclusion: "success" }] : [],
          labels: [control.pc ? "stitch-pc-" + run.id : "ubuntu-latest"],
          runner_id: control.pc ? 500 + i : 0,
          runner_name: "",
          check_run_url:
            "https://api.github.com/repos/" + fullName(repo) + "/check-runs/" + (17 + i),
        })),
      };
    throw Error("Unexpected " + path);
  };
  const boot = () => new Releases(db, () => api);
  const r = boot();
  r.enqueue(repo, "original", new Date(start));
  const tick = (n: number) => boot().tick([repo], new Date(start + n * minute));
  const latest = () => r.list()[0];
  const stale = async (onlyPR?: number) => {
    await tick(0);
    r.save(latest(), "failed");
    control.head = dev;
    r.enqueue(repo, "later", new Date(start + minute), onlyPR);
    await tick(1);
  };
  return { db, r, control, pr, run, writes, api, tick, latest, stale };
}

const store = "asaichi-coffee";
async function storeRelease() {
  const s = fixture(store);
  s.db.run("CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  await s.stale(353);
  await s.tick(2);
  await s.tick(3);
  s.run.conclusion = "failure";
  s.control.job = "failure";
  return s;
}

test("a verified private release survives restarts and needs a newer PC run with all checks", async () => {
  const s = await storeRelease();
  await Promise.all([s.tick(4), s.tick(4)]);
  await s.tick(5);
  expect(s.latest().state).toBe("checking");
  expect(requests(s.db, [store])).toEqual([]);
  const queued = () => requests(s.db, [], [store]);
  expect(queued()).toEqual([
    {
      repo: fullName(store),
      pr: 353,
      head: synced,
      base: main,
      releaseDevelop: dev,
      branch: "release/original",
      workflow: ".github/workflows/checks.yml",
      jobs: checks[store],
      run: 32,
      attempt: 1,
      checkIds: [17, 18, 19, 20],
    },
  ]);
  s.run.id++;
  s.run.status = "queued";
  await s.tick(6);
  expect(queued()).toHaveLength(1);
  s.run.status = "completed";
  s.run.conclusion = "success";
  s.control.job = "success";
  expect((await gate(s.latest(), s.api)).state).toBe("blocked");
  s.control.pc = true;
  s.run.run_attempt = 2;
  expect((await gate(s.latest(), s.api)).state).toBe("blocked");
  s.run.run_attempt = 1;
  s.run.pull_requests[0].base.sha = before;
  expect((await gate(s.latest(), s.api)).state).toBe("waiting");
  s.run.pull_requests[0].base.sha = main;
  await s.tick(7);
  expect(s.latest().reason?.code).toBe("prepared");
  expect(queued()).toEqual([]);
  expect(s.writes).not.toContain("pulls/353/merge");
});

test("a confirmed PC job failure releases the project while other release jobs are queued", async () => {
  for (const status of ["queued", "in_progress"]) {
    const s = await storeRelease();
    await s.tick(4);
    const request = requests(s.db, [], [store]);
    expect(request).toHaveLength(1);
    const writes = [...s.writes];
    s.run.id++;
    const jobs = checks[store].map((name, i) => {
      const failed = name === "Container image";
      return {
        id: 30 + i,
        name,
        run_id: s.run.id,
        run_attempt: 1,
        head_sha: synced,
        labels: ["stitch-pc-" + s.run.id],
        status: failed ? "completed" : "queued",
        conclusion: failed ? "failure" : null,
        runner_id: failed ? 501 : 0,
        steps: failed ? [{ name: "Build", conclusion: "cancelled" }] : [],
      };
    });
    const payload = { total_count: jobs.length, jobs };
    const api: API = async (path, ...args) => {
      if (path.startsWith("actions/runs?"))
        return { total_count: 1, workflow_runs: [{ ...s.run, status, conclusion: null }] };
      if (path === "actions/runs/33/attempts/1/jobs?per_page=100") return payload;
      return s.api(path, ...args);
    };
    for (const invalid of [
      jobs.slice(1),
      jobs.map((j, i) => (i ? j : { ...j, labels: ["ubuntu-latest"] })),
      jobs.map((j) => ({ ...j, runner_id: 0 })),
      jobs.map((j) => ({ ...j, steps: [] })),
      jobs.map((j) => ({ ...j, conclusion: null })),
    ]) {
      payload.jobs = invalid;
      expect((await gate(s.latest(), api)).state).toBe("waiting");
    }
    payload.jobs = jobs;
    s.run.pull_requests[0].base.sha = before;
    expect((await gate(s.latest(), api)).state).toBe("waiting");
    s.run.pull_requests[0].base.sha = main;
    expect(requests(s.db, [], [store])).toEqual(request);
    await new Releases(s.db, () => api).tick([store], new Date(start + 5 * minute));
    expect(s.latest()).toMatchObject({
      state: "failed",
      reason: { code: "release_ci" },
      pc: { run: 32 },
    });
    expect(s.r.listActive([store])).toEqual([]);
    expect(requests(s.db, [], [store])).toEqual([]);
    expect(s.writes).toEqual(writes);
  }
});

async function disconnectedRelease() {
  const s = fixture(store);
  // The nightly window picks up the last tracked release PR and refreshes it.
  expect(s.r.policies.change(store, form({ time: "15:01" }))).toBe("saved");
  await s.tick(0);
  s.r.save(s.latest(), "failed");
  s.control.head = dev;
  for (const n of [1, 2, 3]) await s.tick(n);
  s.run.conclusion = "failure";
  s.control.job = "failure";
  await s.tick(4);
  const queue = () => requests(s.db, [], [store]);
  const [hosted] = queue();
  if (!hosted || !("releaseDevelop" in hosted)) throw Error("Expected the release PC request");
  expect(hosted).toMatchObject({ run: 32, attempt: 1, pr: 353, head: synced });
  const run = { ...structuredClone(s.run), id: 33, triggering_actor: { ...s.run.actor } };
  const jobs = checks[store].map((name, i) => ({
    name,
    id: 40 + i,
    run_id: run.id,
    run_attempt: 1,
    head_sha: synced,
    status: "completed",
    conclusion: i ? "success" : "failure",
    labels: ["stitch-pc-33"],
    runner_id: 500 + i,
    runner_name: "stitch-" + String(i).padStart(16, "0"),
    check_run_url: `https://api.github.com/repos/${fullName(store)}/check-runs/${40 + i}`,
    steps: [
      {
        name: "Run checks",
        status: "completed",
        conclusion: (i ? "success" : "cancelled") as string | null,
      },
    ],
  }));
  const api: API = async (path, ...args) => {
    if (path.startsWith("actions/runs?")) return { total_count: 2, workflow_runs: [run, s.run] };
    if (path === "actions/runs/33") return run;
    if (path === "actions/runs/32") return s.run;
    if (
      path === "actions/runs/33/jobs?per_page=100" ||
      path === `actions/runs/33/attempts/${run.run_attempt}/jobs?per_page=100`
    )
      return { total_count: jobs.length, jobs };
    return s.api(path, ...args);
  };
  const boot = () => new Releases(s.db, () => api);
  const tick = (n: number) => boot().tick([store], new Date(start + n * minute));
  await tick(5);
  expect(s.latest()).toMatchObject({
    version: "nightly-2026-12-23",
    state: "failed",
    reason: { code: "release_ci" },
    pc: { run: 32 },
  });
  const now = start + 6 * minute;
  const disconnect = () => disconnectRequest(s.db, [store], [store], now);
  const recover = () => boot().recoverRunner(32, 33, () => now);
  const secondAttempt = () => {
    run.run_attempt = 2;
    run.conclusion = "success";
    for (const job of jobs) {
      job.run_attempt = 2;
      job.conclusion = "success";
      job.steps[0].conclusion = "success";
    }
  };
  return {
    ...s,
    api,
    r: boot(),
    tick,
    hosted,
    queue,
    now,
    run,
    jobs,
    disconnect,
    recover,
    secondAttempt,
  };
}

test("manual retries and runner recovery wait while a worker update closes admissions", async () => {
  const s = await disconnectedRelease();
  registeredProject(s.db, store);
  const prior = s.latest();
  const writes = [...s.writes];
  const local = new Releases(s.db, () => s.api);
  local.draining = () => true;
  expect(local.retry(store, prior.version, s.now)).toBeFalse();
  const rollout = new WorkerRollout(
    s.db,
    () => false,
    () => s.now,
  );
  rollout.command(["stage", dev, main, "1"]);
  expect(rollout.decide(dev, "drain")).toBeTrue();
  expect(s.r.retry(store, prior.version, s.now)).toBeFalse();
  expect(await s.recover()).toBeFalse();
  expect(s.latest()).toEqual(prior);
  expect(s.writes).toEqual(writes);
  expect(rollout.decide(dev, "postpone")).toBeTrue();
  expect(s.r.retry(store, prior.version, s.now)).toBeTrue();
  expect(s.latest().state).not.toBe("failed");
});

test("runner recovery rechecks admission and expiry after GitHub reads", async () => {
  for (const change of ["manual", "scheduled", "expiry"]) {
    const s = await disconnectedRelease();
    registeredProject(s.db, store);
    const prior = s.latest();
    try {
      // Run the separate PC acknowledgement with its default clock.
      setSystemTime(new Date(s.now - 30 * minute + 1000));
      const rollout = new WorkerRollout(s.db, () => false);
      rollout.command(["stage", dev, main, "1"]);
      setSystemTime(new Date(s.now));
      rollout.command(["seen", dev, main]);
      expect(rollout.draining).toBeFalse();
      const inFlight = s.r.recoverRunner(32, 33);
      setSystemTime(new Date(s.now + (change === "expiry" ? 31 * minute : 1500)));
      if (change === "manual") rollout.decide(dev, "drain");
      expect(rollout.draining).toBe(change !== "expiry");
      expect(await inFlight).toBeFalse();
      expect(s.latest()).toEqual(prior);
      if (change !== "expiry") {
        rollout.decide(dev, "postpone");
        expect(await s.r.recoverRunner(32, 33)).toBeTrue();
      }
    } finally {
      setSystemTime();
    }
  }
});

test("a rollout rejects both new recovery offers and one already verifying the runner", async () => {
  const s = await disconnectedRelease();
  registeredProject(s.db, store);
  const rollout = new WorkerRollout(s.db, () => false);
  const token = "1".repeat(32);
  rollout.command(["stage", dev, main, "1"]);
  expect(s.disconnect()?.disconnectRun).toBe(33);
  const inFlight = s.recover();
  expect(rollout.command(["lock", dev, token])).toBe("locked");
  expect(await inFlight).toBeFalse();
  expect(s.disconnect()).toBeUndefined();
  expect(await s.recover()).toBeFalse();
  expect(s.latest().state).toBe("failed");
  expect(rollout.command(["done", dev, token])).toBe("done");
  expect(await s.recover()).toBeTrue();
});

test("a scheduled release reserves one runner recovery and waits for the exact second attempt", async () => {
  const s = await disconnectedRelease();
  const writes = [...s.writes];
  expect(s.queue()).toEqual([]);
  expect(s.disconnect()).toEqual({ ...s.hosted, disconnectRun: 33 });
  expect((await Promise.all([s.recover(), s.recover()])).sort()).toEqual([false, true]);
  expect(s.disconnect()).toBeUndefined();
  expect(s.queue()).toEqual([{ ...s.hosted, recoveryRun: 33 }]);
  await s.tick(7);
  expect(s.latest()).toMatchObject({ state: "checking", recoveryRun: 33, pc: { run: 32 } });
  s.secondAttempt();
  s.run.status = "in_progress";
  await s.tick(8);
  expect(s.latest().state).toBe("checking");
  expect(s.writes).toEqual(writes);
  s.run.status = "completed";
  await s.tick(9);
  expect(s.latest()).toMatchObject({ state: "monitoring", merge: merged });
  expect(s.writes).toEqual([...writes, "pulls/353/merge"]);
  expect(s.queue()).toEqual([]);
});

test("an interrupted sibling can accompany runner loss only on the reported first attempt", async () => {
  for (const conclusion of ["failure", "cancelled"]) {
    const s = await disconnectedRelease();
    s.run.conclusion = conclusion;
    const job = s.jobs[1];
    job.conclusion = "cancelled";
    job.steps.push({ name: "Run verify", status: "in_progress", conclusion: null });
    job.steps.push({ name: "Cleanup", status: "pending", conclusion: null });
    job.steps[0].conclusion = "failure";
    expect(await s.recover()).toBeFalse();
    job.steps[0].conclusion = "success";
    s.jobs[0].conclusion = "success";
    expect(await s.recover()).toBeFalse();
    s.jobs[0].conclusion = "failure";
    expect(await s.recover()).toBeTrue();
    expect(s.latest().state).toBe("checking");
    expect(s.writes).not.toContain("pulls/353/merge");
  }
  const s = await disconnectedRelease();
  s.run.conclusion = "cancelled";
  expect(await s.recover()).toBeFalse();
});

test("runner recovery rejects mismatches, invalidated reviews, pauses and expired releases", async () => {
  const s = await disconnectedRelease();
  const prior = s.latest();
  const writes = [...s.writes];
  expect(disconnectRequest(s.db, [], [store], s.now)).toBeUndefined();
  expect(disconnectRequest(s.db, [store], [], s.now)).toBeUndefined();
  expect(disconnectRequest(s.db, [store], [store], s.now + 31 * minute)).toBeUndefined();
  expect(await s.r.recoverRunner(32, 33, () => s.now + 31 * minute)).toBeFalse();
  expect(await s.r.recoverRunner(31, 33, () => s.now)).toBeFalse();
  expect(await s.r.recoverRunner(32, 34, () => s.now)).toBeFalse();
  for (const invalid of [
    { runner_id: 0 },
    { status: "queued" },
    { labels: ["ubuntu-latest"] },
    { head_sha: dev },
    { run_attempt: 2 },
    { steps: [{ name: "Run checks", status: "completed", conclusion: "failure" }] },
  ]) {
    const original = s.jobs[0];
    s.jobs[0] = { ...original, ...invalid };
    expect(await s.recover()).toBeFalse();
    s.jobs[0] = original;
  }
  s.control.requested = true;
  expect(await s.recover()).toBeFalse();
  s.control.requested = false;
  const originalBody = s.pr.body;
  s.pr.body = "edited";
  expect(await s.recover()).toBeFalse();
  s.pr.body = originalBody;
  s.run.pull_requests[0].base.sha = before;
  expect(await s.recover()).toBeFalse();
  s.run.pull_requests[0].base.sha = main;
  s.r.controls.change(
    new URLSearchParams({ action: "stop", scope: store, revision: "0" }),
    [store],
    [store],
    s.now,
  );
  expect(s.disconnect()).toBeUndefined();
  expect(await s.recover()).toBeFalse();
  expect(s.latest()).toEqual(prior);
  expect(s.writes).toEqual(writes);
});

test("only a current scheduled release failure can request a runner diagnosis", async () => {
  const s = await disconnectedRelease();
  const original = s.latest();
  for (const fields of [
    { onlyPR: 353 },
    { merge: merged },
    { pc: undefined },
    { ciUrl: original.ciUrl?.replace("/33", "/32") },
    { ciUrl: "https://github.com/other/other/actions/runs/33" },
    { write: { op: "merge" as const, at: s.now } },
  ]) {
    s.r.save({ ...original, ...fields }, "failed", original.message, original.reason);
    expect(s.disconnect()).toBeUndefined();
  }
  s.r.save({ ...original }, "blocked", "Timeout", { code: "timeout" });
  expect(s.disconnect()).toBeUndefined();
  s.r.save(original, "failed", original.message, original.reason);
  expect(s.disconnect()).toBeDefined();
  expect(s.r.policies.change(store, form({ mode: "manual", revision: "1" }))).toBe("saved");
  expect(s.disconnect()).toBeUndefined();
  expect(await s.recover()).toBeFalse();
});

test("a recovery cannot accept missing, stale or unexecuted jobs or recover twice", async () => {
  const s = await disconnectedRelease();
  expect(await s.recover()).toBeTrue();
  s.secondAttempt();
  const verdict = async () => (await gate(s.latest(), s.api)).state;
  expect(await verdict()).toBe("green");
  const [first] = s.jobs;
  s.jobs.shift();
  expect(await verdict()).not.toBe("green");
  s.jobs.unshift(first);
  for (const invalid of [
    { runner_id: 0 },
    { status: "queued" },
    { labels: ["stitch-pc-32"] },
    { head_sha: dev },
    { run_attempt: 1 },
    { run_id: 32 },
    { conclusion: "skipped" },
    { steps: [] },
    { steps: [{ name: "Set up job", status: "completed", conclusion: "success" }] },
  ]) {
    s.jobs[0] = { ...first, ...invalid };
    expect(await verdict()).not.toBe("green");
  }
  s.jobs[0] = first;
  s.run.id = 34;
  expect(await verdict()).not.toBe("green");
  s.run.id = 33;
  s.run.triggering_actor.login = "other";
  expect(await verdict()).not.toBe("green");
  s.run.triggering_actor.login = s.run.actor.login;
  s.run.run_attempt = 3;
  expect(await verdict()).not.toBe("green");
  s.run.run_attempt = 2;
  s.run.conclusion = "failure";
  first.conclusion = "failure";
  first.steps[0].conclusion = "cancelled";
  await s.tick(7);
  expect(s.latest().state).toBe("failed");
  expect(s.queue()).toEqual([]);
  expect(s.disconnect()).toBeUndefined();
  expect(await s.recover()).toBeFalse();
  expect(s.writes).not.toContain("pulls/353/merge");
});

test("a changed develop requires a normal refresh and retires the disconnected PC run", async () => {
  const s = await disconnectedRelease();
  const next = "f".repeat(40);
  const refreshed = "9".repeat(40);
  Object.assign(s.run, { status: "queued", conclusion: null });
  Object.assign(s.jobs[1], {
    status: "queued",
    conclusion: null,
    runner_id: 0,
    runner_name: "",
    steps: [],
  });
  // An incomplete attempt cannot be rerun on the same candidate.
  expect(await s.recover()).toBeFalse();
  s.control.head = next;
  expect(await s.recover()).toBeTrue();
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (path === `compare/${dev}...${next}?per_page=1`)
      return {
        base_commit: { sha: dev },
        merge_base_commit: { sha: dev },
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
      };
    if (path === "merges" && method === "POST") {
      expect(body).toMatchObject({ base: s.pr.head.ref, head: next });
      return { sha: refreshed, parents: [{ sha: synced }, { sha: next }] };
    }
    return s.api(path, method, body);
  });
  await runner.tick([store], new Date(s.now + minute));
  expect(s.latest()).toMatchObject({ state: "checking", dev: next, sha: refreshed, refreshed: 2 });
  expect(s.latest().pc).toBeUndefined();
  expect(s.latest().recoveryRun).toBeUndefined();
  expect(s.queue()).toEqual([]);
  expect(s.writes).not.toContain("pulls/353/merge");
});

test("recovery cannot re-use a successful retry when develop diverges", async () => {
  const s = await disconnectedRelease();
  expect(await s.recover()).toBeTrue();
  s.secondAttempt();
  s.control.head = "f".repeat(40);
  s.control.forward = false;
  await s.tick(7);
  expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "develop_changed" } });
  expect(s.writes).not.toContain("pulls/353/merge");
});

test("release fallback respects pauses, actual job failures and candidate identity", async () => {
  for (const scenario of [
    "public",
    "edited",
    "review",
    "runner",
    "another actor",
    "pause",
    "second failure",
  ]) {
    const s = await storeRelease();
    if (scenario === "public") s.run.head_repository.private = false;
    if (scenario === "edited") s.pr.body += "extra";
    if (scenario === "review") s.control.requested = true;
    if (scenario === "runner") s.control.pc = true;
    if (scenario === "another actor") s.run.actor.login = "other";
    await s.tick(4);
    if (scenario === "pause")
      s.r.controls.change(
        new URLSearchParams({ action: "stop", scope: store, revision: "0" }),
        [store],
        [store],
        start + 5 * minute,
      );
    if (scenario === "second failure") {
      s.run.id++;
      await s.tick(5);
      expect(s.latest().state).toBe("failed");
    }
    expect(requests(s.db, [], [store])).toEqual([]);
    expect(s.writes).not.toContain("pulls/353/merge");
  }
});

test("resume one known PR, regenerate notes, never accept the old run and require fresh jobs", async () => {
  const s = fixture();
  await s.stale();
  expect(releaseBranch(s.latest())).toBe("release/original");
  const original = s.pr.body;
  await Promise.all([s.tick(2), s.tick(2)]);
  expect(s.latest()).toMatchObject({ state: "checking", sha: synced, dev, pr: 353, refreshed: 1 });
  await s.tick(3);
  expect(s.pr.body).not.toBe(original);
  expect(s.pr.body).toContain(synced);
  s.run.head_sha = before;
  await s.tick(4);
  s.run.head_sha = synced;
  s.run.pull_requests[0].base.sha = before;
  await s.tick(5);
  s.run.pull_requests[0].base.sha = main;
  s.run.created_at = new Date(start).toISOString();
  await s.tick(6);
  expect(s.writes).toEqual(["git/refs", "pulls", "merges", "pulls/353"]);
  s.run.created_at = new Date(start + 2 * minute).toISOString();
  s.control.job = "skipped";
  await s.tick(7);
  expect(s.latest().state).toBe("blocked");
  expect(s.r.retry(repo, "later", start + 8 * minute)).toBeTrue();
  s.control.job = "success";
  await Promise.all([s.tick(8), s.tick(8)]);
  expect(s.writes).toEqual(["git/refs", "pulls", "merges", "pulls/353", "pulls/353/merge"]);
  expect(s.latest()).toMatchObject({ state: "monitoring", merge: merged });
  s.r.save(s.latest(), "failed");
  expect(s.r.retry(repo, "later")).toBeTrue();
  expect(s.latest()).toMatchObject({ state: "monitoring", merge: merged });
});

test("a refresh-only request never publishes to main even when the run is green", async () => {
  const s = fixture();
  await s.stale(353);
  await s.tick(2);
  await s.tick(3);
  await s.tick(4);
  expect(s.latest().reason?.code).toBe("prepared");
  expect(s.writes).not.toContain("pulls/353/merge");
});

test("stop on a foreign edit, moved base, changed PR, second PR, rewrite or requested changes", async () => {
  for (const change of ["body", "base", "head", "other", "rewrite", "review", "draft", "fork"]) {
    const s = fixture();
    await s.stale();
    if (change === "body") s.pr.body += " edited";
    if (change === "base") s.pr.base.sha = dev;
    if (change === "head") s.pr.head.sha = dev;
    if (change === "other") s.control.extra = true;
    if (change === "review") s.control.requested = true;
    if (change === "rewrite") s.control.forward = false;
    if (change === "draft") s.pr.draft = true;
    if (change === "fork") s.pr.head.repo = { ...owner, full_name: "other/repo" };
    await s.tick(2);
    expect(s.latest().state).toBe("blocked");
    expect(s.writes).toEqual(["git/refs", "pulls"]);
  }
});

test("an unstarted run stays failed and actionable", async () => {
  const s = fixture();
  await s.stale();
  await s.tick(2);
  await s.tick(3);
  s.run.conclusion = "failure";
  s.control.job = "failure";
  const result = await gate(s.latest(), s.api);
  expect(result.state).toBe("failed");
  expect(result.detail).toContain("no inició");
});

test("a lost write response can be confirmed but never sent twice across restarts", async () => {
  for (const lost of ["git/refs", "sync", "pulls", "merges", "pulls/353", "pulls/353/merge"]) {
    const s = fixture();
    s.control.behind = lost === "sync";
    s.control.lost = lost === "sync" ? "merges" : lost;
    if (["sync", "pulls", "git/refs"].includes(lost)) {
      await Promise.all([s.tick(0), s.tick(0)]);
      await s.tick(1);
      if (lost !== "pulls") await s.tick(2);
      expect(s.latest()).toMatchObject({ state: "checking", pr: 353 });
    } else {
      await s.stale();
      for (let i = 2; i < 8 && s.latest().state !== "monitoring"; i++) await s.tick(i);
      expect(s.latest()).toMatchObject({ state: "monitoring", merge: merged });
    }
    expect(s.writes.filter((w) => w === s.control.lost)).toHaveLength(1);
  }
});
test("an uncertain merge that cannot be proven remains reserved", async () => {
  const s = fixture();
  await s.stale();
  await s.tick(2);
  await s.tick(3);
  s.control.lost = "pulls/353/merge";
  await s.tick(4);
  s.pr.merged = false;
  s.pr.state = "open";
  await s.tick(5);
  expect(s.latest().reason?.code).toBe("write_unconfirmed");
  s.r.retry(repo, "later", start + 6 * minute);
  await s.tick(6);
  expect(s.writes.filter((w) => w === s.control.lost)).toHaveLength(1);
});

test("fast-forwarding to a previously checked SHA needs a newer workflow run, even in the same second", async () => {
  const s = fixture();
  await s.stale();
  s.control.fastForward = true;
  s.run.head_sha = dev;
  s.run.pull_requests[0].head.sha = dev;
  await s.tick(2);
  expect(s.latest()).toMatchObject({ ciAfter: 32, sha: dev });
  await s.tick(3);
  await s.tick(4);
  expect(s.latest().state).toBe("checking");
  s.run.id++;
  await s.tick(5);
  expect(s.latest().state).toBe("monitoring");
});
test("an ongoing release refreshes when develop advances during checks, respecting a project pause", async () => {
  const s = fixture();
  await s.tick(0);
  s.control.head = dev;
  s.r.controls.change(
    new URLSearchParams({ action: "stop", scope: repo, revision: "0" }),
    [repo],
    [repo],
    start + minute,
  );
  await s.tick(2);
  expect(s.writes).toEqual(["git/refs", "pulls"]);
  s.r.controls.change(
    new URLSearchParams({ action: "start", scope: repo, revision: "1" }),
    [repo],
    [repo],
    start + 3 * minute,
  );
  await s.tick(4);
  expect(s.writes).toEqual(["git/refs", "pulls", "merges"]);
  expect(s.latest().sha).toBe(synced);
});

test("maintenance coalesces develop changes and checks the existing release without publishing", async () => {
  const s = fixture();
  await s.tick(0);
  s.r.save(s.latest(), "skipped", "verified", { code: "prepared" });
  const poll = (n: number) => s.r.maintain(repo, new Date(start + n * minute));
  expect(await poll(1)).toBeFalse();
  s.control.head = dev;
  expect(await poll(2)).toBeFalse();
  expect(await poll(16)).toBeFalse();
  s.control.requested = true;
  expect(await poll(17)).toBeFalse();
  s.control.requested = false;
  expect(await poll(18)).toBeTrue();
  expect(await poll(19)).toBeFalse();
  expect(s.latest().onlyPR).toBe(353);
  s.run.created_at = new Date(start + 21 * minute).toISOString();
  for (const n of [19, 20, 21, 22]) await s.tick(n);
  expect(s.latest()).toMatchObject({ state: "skipped", reason: { code: "prepared" }, sha: synced });
  expect(s.writes).not.toContain("pulls/353/merge");
  expect(await poll(45)).toBeFalse();
});

test("release maintenance respects a pause, manual scheduling, changed heads and uncertain writes", async () => {
  for (const issue of ["paused", "manual", "head", "write", "blocked", "schedule"]) {
    const s = fixture();
    await s.tick(0);
    const old = s.latest();
    if (issue === "write") old.write = { op: "merge", at: start };
    s.r.save(old, issue === "blocked" ? "blocked" : "skipped", "verified", { code: "prepared" });
    if (issue === "paused")
      s.db.run("INSERT INTO pauses(scope,started) VALUES(?,?)", [repo, start]);
    if (issue === "manual") s.r.policies.change(repo, form({ mode: "manual" }));
    if (issue === "head") s.pr.head.sha = synced;
    const time = issue === "schedule" ? Date.parse("2026-12-24T01:30:00Z") : start;
    s.control.head = dev;
    for (const n of [1, 20])
      expect(await s.r.maintain(repo, new Date(time + n * minute))).toBeFalse();
    expect(s.r.list()).toHaveLength(1);
  }
});

test("releaseTitle, matchesCandidateTitle and matchesCandidateDigest validate title and body digest", () => {
  const baseRelease: Release = {
    repo,
    version: "v2",
    state: "checking",
    start,
    main,
    dev,
    sha: before,
    pr: 353,
  };
  const resumedRelease: Release = { ...baseRelease, sourceVersion: "original" };
  expect(releaseTitle(baseRelease)).toBe("Release v2");
  expect(releaseTitle(resumedRelease)).toBe("Release original");

  const body = "Release notes body";
  const bodyDigest = digest(body);
  const candidate = {
    number: 353,
    base: { ref: "main", sha: main, repo: owner },
    head: { ref: "release/original", sha: before, repo: owner },
    state: "open",
    draft: false,
    merged: false,
    title: "Release original",
    body,
  };

  expect(matchesCandidateTitle(resumedRelease, candidate)).toBeTrue();
  expect(matchesCandidateTitle(resumedRelease, { ...candidate, title: "Release v2" })).toBeFalse();
  expect(matchesCandidateTitle(resumedRelease, { ...candidate, draft: true })).toBeFalse();
  expect(matchesCandidateTitle(resumedRelease, null)).toBeFalse();

  expect(matchesCandidateDigest(resumedRelease, candidate, bodyDigest)).toBeTrue();
  expect(matchesCandidateDigest(resumedRelease, candidate, digest("other"))).toBeFalse();
  expect(matchesCandidateDigest(resumedRelease, candidate, undefined)).toBeFalse();
  expect(
    matchesCandidateDigest(resumedRelease, { ...candidate, title: "Release other" }, bodyDigest),
  ).toBeFalse();
  expect(
    matchesCandidateDigest(resumedRelease, { ...candidate, body: null }, bodyDigest),
  ).toBeFalse();
  expect(
    matchesCandidateDigest(resumedRelease, { ...candidate, body: undefined }, bodyDigest),
  ).toBeFalse();
  expect(
    matchesCandidateDigest(resumedRelease, { ...candidate, body: 123 }, bodyDigest),
  ).toBeFalse();
});

test("refresh, checking->merging, reconcile, and multi-repo maintainRepos run independent reads concurrently", async () => {
  const measure = (handler: API, delayMs = 8) => {
    let active = 0;
    let peak = 0;
    const api: API = async (path, method, body) => {
      active++;
      peak = Math.max(peak, active);
      try {
        await Bun.sleep(delayMs);
        return await handler(path, method, body);
      } finally {
        active--;
      }
    };
    return { api, peak: () => peak };
  };

  // 1. refresh() runs independent checks in parallel within configured concurrency bound
  {
    const s = fixture();
    await s.tick(0);
    s.db.run("DELETE FROM release_notes");
    s.control.head = dev;
    const m = measure(s.api);
    const runner = new Releases(s.db, () => m.api, 3);
    await runner.tick([repo], new Date(start + 2 * minute));
    expect(m.peak()).toBe(2);
    expect(s.latest()).toMatchObject({ state: "checking", sha: synced, refreshed: 1 });
  }

  // 2. checking -> merging validates PR, develop, reviews, and branches sequentially
  {
    const s = fixture();
    await s.stale();
    await s.tick(2);
    await s.tick(3);
    const m = measure(s.api);
    const runner = new Releases(s.db, () => m.api, 4);
    await runner.tick([repo], new Date(start + 4 * minute));
    expect(m.peak()).toBe(1);
    expect(s.latest()).toMatchObject({ state: "monitoring", merge: merged });
  }

  // 3. reconcile() validates branch lookups sequentially for op="pull"
  {
    const s = fixture();
    await s.tick(0);
    const x: Release = {
      repo,
      version: "original",
      state: "creating",
      start,
      main,
      dev: before,
      sha: before,
      write: { op: "pull", at: start, body: digest(s.pr.body) },
    };
    const m = measure(s.api);
    expect(await reconcile(x, m.api)).toBe("checking");
    expect(m.peak()).toBe(1);
    expect(x.pr).toBe(353);
  }

  // 4. multi-repo maintainRepos() checks repos concurrently within configured bound
  {
    const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
    const fixtures = Object.fromEntries(repos.map((r) => [r, fixture(r)]));
    const db = new Queue().db;
    const r = new Releases(db, (name) => fixtures[name].api, 2);
    for (const name of repos) {
      r.enqueue(name, "original", new Date(start));
      await r.tick([name], new Date(start));
      const latest = r.list().find((item) => item.repo === name)!;
      r.save(latest, "skipped", "verified", { code: "prepared" });
      fixtures[name].control.head = dev;
      expect(await r.maintain(name, new Date(start + minute))).toBeFalse();
    }
    const activeRepos = new Map<string, number>();
    let peakRepos = 0;
    let peakCalls = 0;
    let activeCalls = 0;
    r.client = (name) =>
      r.controls.guard(name, async (path, method, body) => {
        activeCalls++;
        peakCalls = Math.max(peakCalls, activeCalls);
        activeRepos.set(name, (activeRepos.get(name) ?? 0) + 1);
        peakRepos = Math.max(peakRepos, activeRepos.size);
        try {
          await Bun.sleep(10);
          return await fixtures[name].api(path, method, body);
        } finally {
          activeCalls--;
          const left = (activeRepos.get(name) ?? 1) - 1;
          if (left <= 0) activeRepos.delete(name);
          else activeRepos.set(name, left);
        }
      });
    const enqueued: string[] = [];
    await r.maintainRepos(repos, {
      now: new Date(start + 17 * minute),
      concurrency: 2,
      onEnqueued: (name) => enqueued.push(name),
    });
    expect(peakRepos).toBe(2);
    expect(peakCalls).toBe(2);
    expect(enqueued.sort()).toEqual([...repos].sort());
  }
});

test("refresh and checking->merging preserve exact guard priority when multiple parallel checks fail", async () => {
  // refresh(): develop_changed > open_release > ci_disabled > review_requested > candidate_changed
  {
    const s = fixture();
    await s.stale();
    s.control.forward = false;
    s.control.extra = true;
    s.control.requested = true;
    s.pr.body += " edited";
    await s.tick(2);
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "develop_changed" } });
  }
  {
    const s = fixture();
    await s.stale();
    s.control.extra = true;
    s.control.requested = true;
    s.pr.body += " edited";
    await s.tick(2);
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "open_release" } });
  }
  {
    const s = fixture();
    await s.stale();
    s.control.requested = true;
    s.pr.body += " edited";
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path.startsWith("actions/workflows/")) return { state: "disabled_manually" };
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 2 * minute));
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "ci_disabled" } });
  }
  {
    const s = fixture();
    await s.stale();
    s.control.requested = true;
    s.pr.body += " edited";
    await s.tick(2);
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "review_requested" } });
  }

  // checking -> merging: review_requested > branches_moved > candidate_changed
  {
    const s = fixture();
    await s.stale();
    await s.tick(2);
    await s.tick(3);
    s.control.requested = true;
    let pullCalls = 0;
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      if (path === "pulls/353") {
        pullCalls++;
        if (pullCalls >= 2) return { ...s.pr, mergeable: false };
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 4 * minute));
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "review_requested" } });
  }
  {
    const s = fixture();
    await s.stale();
    await s.tick(2);
    await s.tick(3);
    let pullCalls = 0;
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      if (path === "pulls/353") {
        pullCalls++;
        if (pullCalls >= 2) return { ...s.pr, mergeable: false };
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 4 * minute));
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "branches_moved" } });
  }
});

test("refresh and pre-merge preserve higher-priority blocks when secondary parallel reads fail with 502", async () => {
  // 1. checking -> merging: review_requested prevails when branch lookups fail with 502
  {
    const s = fixture();
    await s.stale();
    await s.tick(2);
    await s.tick(3);
    s.control.requested = true;
    let devReads = 0;
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") throw new GitHubError(502, "GET", path);
      if (path === "branches/develop") {
        devReads++;
        if (devReads >= 2) throw new GitHubError(502, "GET", path);
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 4 * minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "review_requested" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
  }

  // 2. checking -> merging: branches_moved on main prevails when develop/pull reads fail with 502
  {
    const s = fixture();
    await s.stale();
    await s.tick(2);
    await s.tick(3);
    let devReads = 0;
    let pullReads = 0;
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      if (path === "branches/develop") {
        devReads++;
        if (devReads >= 2) throw new GitHubError(502, "GET", path);
      }
      if (path === "pulls/353") {
        pullReads++;
        if (pullReads >= 2) throw new GitHubError(502, "GET", path);
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 4 * minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "branches_moved" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
  }

  // 3. refresh(): review_requested prevails when secondary reads (latestRun / pulls) fail with 502
  {
    const s = fixture();
    await s.stale();
    s.control.requested = true;
    let pullReads = 0;
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path.startsWith("actions/runs?")) throw new GitHubError(502, "GET", path);
      if (path === "pulls/353") {
        pullReads++;
        if (pullReads >= 2) throw new GitHubError(502, "GET", path);
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 2 * minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "review_requested" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
  }

  // 4. refresh(): develop_changed prevails when secondary reads (openReleases / workflows) fail with 502
  {
    const s = fixture();
    await s.stale();
    s.control.forward = false;
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path.startsWith("pulls?") || path.startsWith("actions/workflows/"))
        throw new GitHubError(502, "GET", path);
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 2 * minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "develop_changed" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
  }
});

test("reconcile blocks with write_unconfirmed without retries when main changed and secondary parallel reads fail with 502", async () => {
  // 1. op="pull": main moved while openReleases (pulls?...) fails with 502 -> write_unconfirmed, no retries
  {
    const s = fixture();
    s.control.lost = "pulls";
    await s.tick(0);
    expect(s.latest().write?.op).toBe("pull");
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      if (path.startsWith("pulls?")) throw new GitHubError(502, "GET", path);
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "write_unconfirmed" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
    expect(s.writes.filter((w) => w === "pulls")).toHaveLength(1);
  }

  // 2. op="refresh": main moved while pulls/<pr> fails with 502 -> write_unconfirmed, no retries
  {
    const s = fixture();
    await s.stale();
    s.control.lost = "merges";
    await s.tick(2);
    expect(s.latest().write?.op).toBe("refresh");
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      if (path === "pulls/353") throw new GitHubError(502, "GET", path);
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 3 * minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "write_unconfirmed" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
    expect(s.writes.filter((w) => w === "merges")).toHaveLength(1);
  }

  // 3. op="ref": main moved while branches/develop fails with 502 -> write_unconfirmed, no retries
  {
    const s = fixture();
    s.control.lost = "git/refs";
    await s.tick(0);
    expect(s.latest().write?.op).toBe("ref");
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      if (path === "branches/develop") throw new GitHubError(502, "GET", path);
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + minute));
    const latest = s.latest();
    expect(latest).toMatchObject({ state: "blocked", reason: { code: "write_unconfirmed" } });
    expect(latest.failures).toBeUndefined();
    expect(latest.retryAt).toBeUndefined();
    expect(s.writes.filter((w) => w === "git/refs")).toHaveLength(1);
  }
});

test("maintainRepos reports shouldSkip errors via onError and continues maintaining remaining repos", async () => {
  const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
  const fixtures = Object.fromEntries(repos.map((name) => [name, fixture(name)]));
  const db = new Queue().db;
  const runner = new Releases(db, (name) => fixtures[name].api, 2);
  for (const name of repos) {
    runner.enqueue(name, "original", new Date(start));
    await runner.tick([name], new Date(start));
    const latest = runner.list().find((item) => item.repo === name)!;
    runner.save(latest, "skipped", "verified", { code: "prepared" });
    fixtures[name].control.head = dev;
    expect(await runner.maintain(name, new Date(start + minute))).toBeFalse();
  }
  const skipFailure = new Error("exclusion check failed");
  const errors: Array<{ repo: string; error: unknown }> = [];
  const enqueued: string[] = [];
  await runner.maintainRepos(repos, {
    now: new Date(start + 17 * minute),
    concurrency: 2,
    shouldSkip: (name) => {
      if (name === "nihongo-renshuu") throw skipFailure;
      return name === "asaichi-coffee";
    },
    onEnqueued: (name) => enqueued.push(name),
    onError: (name, error) => errors.push({ repo: name, error }),
  });
  expect(errors).toEqual([{ repo: "nihongo-renshuu", error: skipFailure }]);
  expect(enqueued.sort()).toEqual(["brave-video-downloader", "spoty-stats"]);
});

test("checking->merging revalidates final candidate PR after the branch verification wave", async () => {
  const s = fixture();
  await s.stale();
  await s.tick(2);
  await s.tick(3);
  let devReads = 0;
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (path === "branches/develop") {
      devReads++;
      if (devReads === 2) {
        await Bun.sleep(10);
        s.pr.base.sha = "f".repeat(40);
      }
    }
    const res = await s.api(path, method, body);
    return path === "pulls/353" ? structuredClone(res) : res;
  });
  await runner.tick([repo], new Date(start + 4 * minute));
  expect(s.writes).not.toContain("pulls/353/merge");
  expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "candidate_changed" } });
});

test("creating checks openReleases after the pre-PR branch verification wave", async () => {
  const s = fixture();
  let otherOpened = false;
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (path === "branches/release/original") {
      await Bun.sleep(10);
      otherOpened = true;
    }
    if (path.startsWith("pulls?") && otherOpened) {
      return [
        {
          ...s.pr,
          number: 999,
          head: { ref: "release/other", sha: dev, repo: owner },
        },
      ];
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start));
  expect(s.writes).not.toContain("pulls");
  expect(s.latest()).toMatchObject({
    state: "blocked",
    blocker: 999,
    reason: { code: "open_release" },
  });
});

test("creating checks the release branch after main and develop before opening the PR", async () => {
  const s = fixture();
  let developReads = 0;
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "branches/develop") {
      developReads++;
      if (developReads === 2) {
        await Bun.sleep(10);
        s.control.ref = "c".repeat(40);
      }
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start));
  expect(s.writes).toContain("git/refs");
  expect(s.writes).not.toContain("pulls");
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "branches_moved_preparing_notes" },
  });
});

test("checking->merging checks branches after changesRequested completes", async () => {
  const s = fixture();
  await s.stale();
  await s.tick(2);
  await s.tick(3);
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (path.includes("reviews?")) {
      await Bun.sleep(10);
      s.control.head = "f".repeat(40);
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 4 * minute));
  expect(s.writes).not.toContain("pulls/353/merge");
  expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "branches_moved" } });
});

test("refresh re-reads the PR after release notes and latestRun complete", async () => {
  // 1. PR body edited while release notes generation (compare/...) is delayed
  {
    const s = fixture();
    await s.stale();
    s.db.run("DELETE FROM release_notes");
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path.startsWith("compare/") && !path.endsWith("?per_page=1")) {
        await Bun.sleep(10);
        s.pr.body += "\n\nManual edit during notes";
      }
      const res = await s.api(path, method, body);
      return path === "pulls/353" ? structuredClone(res) : res;
    });
    await runner.tick([repo], new Date(start + 2 * minute));
    expect(s.writes).not.toContain("merges");
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "candidate_changed" } });
  }

  // 2. PR body edited while latestRun (actions/runs?...) is delayed
  {
    const s = fixture();
    await s.stale();
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (path.startsWith("actions/runs?")) {
        await Bun.sleep(10);
        s.pr.body += "\n\nManual edit during runs";
      }
      const res = await s.api(path, method, body);
      return path === "pulls/353" ? structuredClone(res) : res;
    });
    await runner.tick([repo], new Date(start + 2 * minute));
    expect(s.writes).not.toContain("merges");
    expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "candidate_changed" } });
  }
});

test("refresh queries latestRun after release notes complete so a run started during notes does not enable merge", async () => {
  const s = fixture();
  s.control.fastForward = true;
  await s.stale();
  s.db.run("DELETE FROM release_notes");
  s.run.id = 41;
  s.run.head_sha = dev;
  s.run.pull_requests = [
    { number: 353, head: { ref: s.pr.head.ref, sha: dev }, base: { ref: "main", sha: main } },
  ];
  let runStartedDuringNotes = false;
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (path.startsWith("compare/") && !path.endsWith("?per_page=1")) {
      await Bun.sleep(10);
      runStartedDuringNotes = true;
    }
    if (path.startsWith("actions/runs?")) {
      return {
        total_count: runStartedDuringNotes ? 1 : 0,
        workflow_runs: runStartedDuringNotes ? [s.run] : [],
      };
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(s.latest()).toMatchObject({ state: "checking", sha: dev, refreshed: 1 });
  await runner.tick([repo], new Date(start + 3 * minute));
  await runner.tick([repo], new Date(start + 4 * minute));
  expect(s.writes).not.toContain("pulls/353/merge");
  expect(s.latest()).toMatchObject({ state: "checking", sha: dev, ciAfter: 41 });
});

test("refresh checks the release branch after main and develop before merging", async () => {
  const s = fixture();
  await s.stale();
  let developReads = 0;
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "branches/develop") {
      developReads++;
      if (developReads === 2) {
        await Bun.sleep(10);
        s.control.ref = "c".repeat(40);
      }
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(s.writes).not.toContain("merges");
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "branches_moved" },
  });
});

test("resuming creation pending sync checks the release branch after develop and main before merging", async () => {
  const s = fixture();
  s.control.ref = before;
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "branches/develop") {
      await Bun.sleep(10);
      s.control.ref = dev;
    }
    return s.api(path, method, body);
  });
  runner.save(
    {
      ...s.latest(),
      state: "creating",
      dev: before,
      main,
      sha: before,
      resumeCreation: "sync",
    },
    "creating",
  );
  await runner.tick([repo], new Date(start + minute));
  expect(s.writes).not.toContain("merges");
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "branches_moved_during_pause" },
  });
});

test("checking->merging checks develop after main before merging", async () => {
  const s = fixture();
  await s.stale();
  await s.tick(2);
  await s.tick(3);
  let afterReviews = false;
  const branchOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path.includes("reviews?")) afterReviews = true;
    if (!method && afterReviews && path === "branches/main") {
      branchOrder.push("main:start");
      await Bun.sleep(10);
      s.control.head = "f".repeat(40);
      branchOrder.push("main:end");
    }
    if (!method && afterReviews && path === "branches/develop") {
      branchOrder.push("develop:start");
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 4 * minute));
  expect(branchOrder).toEqual(["main:start", "main:end", "develop:start"]);
  expect(s.writes).not.toContain("pulls/353/merge");
  expect(s.latest()).toMatchObject({ state: "blocked", reason: { code: "branches_moved" } });
});

test("creating checks develop after main before opening the PR", async () => {
  const s = fixture();
  let createdRef = false;
  const prePrBranchOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (method === "POST" && path === "git/refs") {
      createdRef = true;
    }
    if (!method && createdRef && path === "branches/main") {
      prePrBranchOrder.push("main:start");
      await Bun.sleep(10);
      s.control.head = "f".repeat(40);
      prePrBranchOrder.push("main:end");
    }
    if (!method && createdRef && path === "branches/develop") {
      prePrBranchOrder.push("develop:start");
    }
    if (!method && createdRef && path === "branches/release/original") {
      prePrBranchOrder.push("release:start");
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start));
  expect(prePrBranchOrder).toEqual(["main:start", "main:end", "develop:start"]);
  expect(s.writes).toEqual(["git/refs"]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "branches_moved_preparing_notes" },
  });
});

test("refresh checks develop after main before merging", async () => {
  const s = fixture();
  await s.stale();
  const priorWrites = s.writes.length;
  let developReads = 0;
  const refreshBranchOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "branches/main") {
      refreshBranchOrder.push("main:start");
      await Bun.sleep(10);
      s.control.head = "f".repeat(40);
      refreshBranchOrder.push("main:end");
    }
    if (!method && path === "branches/develop") {
      developReads++;
      if (developReads === 2) {
        refreshBranchOrder.push("develop:start");
      }
    }
    if (!method && path === "branches/release/original") {
      refreshBranchOrder.push("release:start");
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(refreshBranchOrder).toEqual(["main:start", "main:end", "develop:start"]);
  expect(s.writes.slice(priorWrites)).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "branches_moved" },
  });
});

test("resuming creation pending sync checks main after develop before merging", async () => {
  const s = fixture();
  s.control.ref = before;
  let mainSha = main;
  const resumeBranchOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "branches/develop") {
      resumeBranchOrder.push("develop:start");
      await Bun.sleep(10);
      mainSha = "e".repeat(40);
      resumeBranchOrder.push("develop:end");
    }
    if (!method && path === "branches/main") {
      resumeBranchOrder.push("main:start");
      return { commit: { sha: mainSha } };
    }
    if (!method && path === "branches/release/original") {
      resumeBranchOrder.push("release:start");
    }
    return s.api(path, method, body);
  });
  runner.save(
    {
      ...s.latest(),
      state: "creating",
      dev: before,
      main,
      sha: before,
      resumeCreation: "sync",
    },
    "creating",
  );
  await runner.tick([repo], new Date(start + minute));
  expect(resumeBranchOrder).toEqual(["develop:start", "develop:end", "main:start"]);
  expect(s.writes).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "branches_moved_during_pause" },
  });
});

test("service release maintenance keeps explicit concurrency cap of 3 repositories", async () => {
  const serviceSource = readFileSync(join(import.meta.dir, "service.ts"), "utf8");
  const maintainCall = serviceSource.match(
    /releases\.maintainRepos\(\s*releaseRepos\s*,\s*\{([\s\S]*?)\}\s*\)/,
  );
  expect(maintainCall).not.toBeNull();
  const concurrencyMatch = maintainCall?.[1].match(/\bconcurrency\s*:\s*(\d+)\b/);
  const serviceConcurrency = concurrencyMatch ? Number(concurrencyMatch[1]) : undefined;

  const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
  const fixtures = Object.fromEntries(repos.map((name) => [name, fixture(name)]));
  const db = new Queue().db;
  const runner = new Releases(db, (name) => fixtures[name].api);
  for (const name of repos) {
    runner.enqueue(name, "original", new Date(start));
    await runner.tick([name], new Date(start));
    const latest = runner.list().find((item) => item.repo === name)!;
    runner.save(latest, "skipped", "verified", { code: "prepared" });
    fixtures[name].control.head = dev;
    expect(await runner.maintain(name, new Date(start + minute))).toBeFalse();
  }
  const activeRepos = new Map<string, number>();
  let peakRepos = 0;
  runner.client = (name) =>
    runner.controls.guard(name, async (path, method, body) => {
      activeRepos.set(name, (activeRepos.get(name) ?? 0) + 1);
      peakRepos = Math.max(peakRepos, activeRepos.size);
      try {
        await Bun.sleep(10);
        return await fixtures[name].api(path, method, body);
      } finally {
        const left = (activeRepos.get(name) ?? 1) - 1;
        if (left <= 0) activeRepos.delete(name);
        else activeRepos.set(name, left);
      }
    });
  const enqueued: string[] = [];
  await runner.maintainRepos(repos, {
    now: new Date(start + 17 * minute),
    ...(serviceConcurrency === undefined ? {} : { concurrency: serviceConcurrency }),
    onEnqueued: (name) => enqueued.push(name),
  });
  expect(peakRepos).toBeLessThanOrEqual(3);
  expect(peakRepos).toBe(3);
  expect(serviceConcurrency).toBe(3);
  expect(enqueued.sort()).toEqual([...repos].sort());
});

test("refresh checks reviews after validating develop advance before merging", async () => {
  const s = fixture();
  await s.stale();
  const priorWrites = s.writes.length;
  const refreshReviewOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path.startsWith("compare/") && path.endsWith("?per_page=1")) {
      refreshReviewOrder.push("forward:start");
      await Bun.sleep(10);
      s.control.requested = true;
      refreshReviewOrder.push("forward:end");
    }
    if (!method && path.startsWith("pulls/353/reviews?")) {
      refreshReviewOrder.push("reviews:start");
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(refreshReviewOrder).toEqual(["forward:start", "forward:end", "reviews:start"]);
  expect(s.writes.slice(priorWrites)).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "review_requested" },
  });
});

test("refresh checks open releases after validating develop advance before merging", async () => {
  const s = fixture();
  await s.stale();
  const priorWrites = s.writes.length;
  const refreshOpenOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path.startsWith("compare/") && path.endsWith("?per_page=1")) {
      refreshOpenOrder.push("forward:start");
      await Bun.sleep(10);
      s.control.extra = true;
      refreshOpenOrder.push("forward:end");
    }
    if (!method && path.startsWith("pulls?")) {
      refreshOpenOrder.push("open:start");
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(refreshOpenOrder).toEqual(["forward:start", "forward:end", "open:start"]);
  expect(s.writes.slice(priorWrites)).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "open_release" },
  });
});

test("reconcile checks open releases after validating branches for pull and notes writes", async () => {
  // 1. op="pull": delaying branches/develop while another release PR opens blocks with write_unconfirmed
  {
    const s = fixture();
    s.control.lost = "pulls";
    await s.tick(0);
    expect(s.latest().write?.op).toBe("pull");
    const priorWrites = s.writes.length;
    const pullReconcileOrder: string[] = [];
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (!method && path === "branches/develop") {
        pullReconcileOrder.push("develop:start");
        await Bun.sleep(10);
        s.control.extra = true;
        pullReconcileOrder.push("develop:end");
      }
      if (!method && path.startsWith("pulls?")) {
        pullReconcileOrder.push("open:start");
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + minute));
    expect(pullReconcileOrder).toEqual(["develop:start", "develop:end", "open:start"]);
    expect(s.writes.slice(priorWrites)).toEqual([]);
    expect(s.latest()).toMatchObject({
      state: "blocked",
      reason: { code: "write_unconfirmed" },
    });
  }

  // 2. op="notes": delaying branches/develop while another release PR opens blocks with write_unconfirmed
  {
    const s = fixture();
    await s.stale();
    await s.tick(2);
    s.control.lost = "pulls/353";
    await s.tick(3);
    expect(s.latest().write?.op).toBe("notes");
    const priorWrites = s.writes.length;
    const notesReconcileOrder: string[] = [];
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (!method && path === "branches/develop") {
        notesReconcileOrder.push("develop:start");
        await Bun.sleep(10);
        s.control.extra = true;
        notesReconcileOrder.push("develop:end");
      }
      if (!method && path.startsWith("pulls?")) {
        notesReconcileOrder.push("open:start");
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 4 * minute));
    expect(notesReconcileOrder).toEqual(["develop:start", "develop:end", "open:start"]);
    expect(s.writes.slice(priorWrites)).toEqual([]);
    expect(s.latest()).toMatchObject({
      state: "blocked",
      reason: { code: "write_unconfirmed" },
    });
  }
});

test("reconcile checks the PR after validating commit and forward advance for refresh writes", async () => {
  // 1. Merge-commit refresh: delaying commits/<synced> while the PR closes blocks with write_unconfirmed and no new writes
  {
    const s = fixture();
    await s.stale();
    s.control.lost = "merges";
    await s.tick(2);
    expect(s.latest().write?.op).toBe("refresh");
    const priorWrites = s.writes.length;
    const refreshCommitOrder: string[] = [];
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (!method && path === "commits/" + synced) {
        refreshCommitOrder.push("commit:start");
        await Bun.sleep(10);
        s.pr.state = "closed";
        refreshCommitOrder.push("commit:end");
      }
      if (!method && path === "pulls/353") {
        refreshCommitOrder.push("pull:start");
        return structuredClone(await s.api(path, method, body));
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 3 * minute));
    expect(s.latest()).toMatchObject({
      state: "blocked",
      reason: { code: "write_unconfirmed" },
    });
    expect(s.writes.slice(priorWrites)).toEqual([]);
    expect(refreshCommitOrder).toEqual(["commit:start", "commit:end", "pull:start"]);
  }

  // 2. Fast-forward refresh: delaying compare/...?per_page=1 while the PR closes blocks with write_unconfirmed and no new writes
  {
    const s = fixture();
    s.control.fastForward = true;
    await s.stale();
    s.control.lost = "merges";
    await s.tick(2);
    expect(s.latest().write?.op).toBe("refresh");
    const priorWrites = s.writes.length;
    const refreshForwardOrder: string[] = [];
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (!method && path.startsWith("compare/") && path.endsWith("?per_page=1")) {
        refreshForwardOrder.push("forward:start");
        await Bun.sleep(10);
        s.pr.state = "closed";
        refreshForwardOrder.push("forward:end");
      }
      if (!method && path === "pulls/353") {
        refreshForwardOrder.push("pull:start");
        return structuredClone(await s.api(path, method, body));
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + 3 * minute));
    expect(s.latest()).toMatchObject({
      state: "blocked",
      reason: { code: "write_unconfirmed" },
    });
    expect(s.writes.slice(priorWrites)).toEqual([]);
    expect(refreshForwardOrder).toEqual(["forward:start", "forward:end", "pull:start"]);
  }
});

test("maintain checks reviews after validating the candidate PR", async () => {
  const s = fixture();
  await s.tick(0);
  s.r.save(s.latest(), "skipped", "verified", { code: "prepared" });
  s.control.head = dev;
  const maintainReviewOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "pulls/353") {
      maintainReviewOrder.push("pull:start");
      await Bun.sleep(10);
      s.control.requested = true;
      maintainReviewOrder.push("pull:end");
    }
    if (!method && path.startsWith("pulls/353/reviews")) {
      maintainReviewOrder.push("reviews:start");
    }
    return s.api(path, method, body);
  });
  expect(await runner.maintain(repo, new Date(start + 2 * minute))).toBeFalse();
  const enqueued = await runner.maintain(repo, new Date(start + 17 * minute));
  expect(enqueued).toBeFalse();
  expect(maintainReviewOrder).toEqual(["pull:start", "pull:end", "reviews:start"]);
  expect(runner.list()).toHaveLength(1);
  expect(runner.listActive([repo])).toEqual([]);
});

test("refresh checks workflow state after validating open releases before merging", async () => {
  const s = fixture();
  await s.stale();
  const priorWrites = s.writes.length;
  let workflowState = "active";
  const refreshWorkflowOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path.startsWith("pulls?")) {
      refreshWorkflowOrder.push("open:start");
      await Bun.sleep(10);
      workflowState = "disabled_manually";
      refreshWorkflowOrder.push("open:end");
    }
    if (!method && path.startsWith("actions/workflows/")) {
      refreshWorkflowOrder.push("workflow:start");
      return { state: workflowState };
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(refreshWorkflowOrder).toEqual(["open:start", "open:end", "workflow:start"]);
  expect(s.writes.slice(priorWrites)).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "ci_disabled" },
  });
});

test("queued creation checks workflow state after validating open releases before creating the branch", async () => {
  const s = fixture();
  let workflowState = "active";
  const queuedWorkflowOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path.startsWith("pulls?")) {
      queuedWorkflowOrder.push("open:start");
      await Bun.sleep(10);
      workflowState = "disabled_manually";
      queuedWorkflowOrder.push("open:end");
    }
    if (!method && path.startsWith("actions/workflows/")) {
      queuedWorkflowOrder.push("workflow:start");
      return { state: workflowState };
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start));
  expect(queuedWorkflowOrder).toEqual(["open:start", "open:end", "workflow:start"]);
  expect(s.writes).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "ci_disabled" },
  });
});

test("queued creation checks matching refs after validating CI workflow before creating the branch", async () => {
  const s = fixture();
  let branchCreated = false;
  const queuedRefsOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path.startsWith("actions/workflows/")) {
      queuedRefsOrder.push("workflow:start");
      await Bun.sleep(10);
      branchCreated = true;
      queuedRefsOrder.push("workflow:end");
      return { state: "active" };
    }
    if (!method && path.startsWith("git/matching-refs/heads/")) {
      queuedRefsOrder.push("refs:start");
      return branchCreated ? [{ ref: "refs/heads/release/original" }] : [];
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start));
  expect(queuedRefsOrder).toEqual(["workflow:start", "workflow:end", "refs:start"]);
  expect(s.writes).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "blocked",
    reason: { code: "existing_branch" },
  });
});

test("maintainRepos captures the current time when each repository starts unless now is explicit", async () => {
  const firstRepo = "nihongo-renshuu";
  const waitingRepo = "asaichi-coffee";
  const setup = () => {
    const fixtures: Record<string, ReturnType<typeof fixture>> = {
      [firstRepo]: fixture(firstRepo),
      [waitingRepo]: fixture(waitingRepo),
    };
    const db = new Queue().db;
    const runner = new Releases(db, (name) => fixtures[name].api, 1);
    return { fixtures, runner };
  };

  const t0 = start + minute;
  try {
    // 1. Without explicit `now`, a waiting repo must not inherit the batch start time.
    const { fixtures, runner } = setup();
    for (const name of [firstRepo, waitingRepo] as const) {
      runner.enqueue(name, "original", new Date(start));
      await runner.tick([name], new Date(start));
      const latest = runner.list().find((item) => item.repo === name)!;
      runner.save(latest, "skipped", "verified", { code: "prepared" });
      fixtures[name].control.head = dev;
    }

    let delayed = false;
    runner.client = (name) =>
      runner.controls.guard(name, async (path, method, body) => {
        if (!delayed && name === firstRepo && !method && path === "branches/develop") {
          delayed = true;
          await Bun.sleep(10);
          setSystemTime(new Date(t0 + 2 * minute));
        }
        return fixtures[name].api(path, method, body);
      });

    setSystemTime(new Date(t0));
    await runner.maintainRepos([firstRepo, waitingRepo], { concurrency: 1 });

    // 15 minutes after batch start, only 13 minutes have elapsed since waitingRepo started.
    const earlyWaitingEnqueue = await runner.maintain(waitingRepo, new Date(t0 + 15 * minute));
    expect(earlyWaitingEnqueue).toBeFalse();
    expect(runner.listActive([waitingRepo])).toEqual([]);

    // 15 minutes after waitingRepo actually started (t0 + 2m), it is eligible to enqueue.
    const readyWaitingEnqueue = await runner.maintain(waitingRepo, new Date(t0 + 17 * minute));
    expect(readyWaitingEnqueue).toBeTrue();
    expect(runner.listActive([waitingRepo])).toHaveLength(1);

    // 2. With explicit `now`, all repos in the batch use the caller-supplied timestamp.
    const explicit = setup();
    for (const name of [firstRepo, waitingRepo] as const) {
      explicit.runner.enqueue(name, "original", new Date(start));
      await explicit.runner.tick([name], new Date(start));
      const latest = explicit.runner.list().find((item) => item.repo === name)!;
      explicit.runner.save(latest, "skipped", "verified", { code: "prepared" });
      explicit.fixtures[name].control.head = dev;
    }
    let explicitDelayed = false;
    explicit.runner.client = (name) =>
      explicit.runner.controls.guard(name, async (path, method, body) => {
        if (!explicitDelayed && name === firstRepo && !method && path === "branches/develop") {
          explicitDelayed = true;
          await Bun.sleep(10);
          setSystemTime(new Date(t0 + 2 * minute));
        }
        return explicit.fixtures[name].api(path, method, body);
      });

    setSystemTime(new Date(t0));
    await explicit.runner.maintainRepos([firstRepo, waitingRepo], {
      concurrency: 1,
      now: new Date(t0),
    });
    const explicitWaitingEnqueue = await explicit.runner.maintain(
      waitingRepo,
      new Date(t0 + 15 * minute),
    );
    expect(explicitWaitingEnqueue).toBeTrue();
  } finally {
    setSystemTime();
  }
});

test("reconcile checks develop after validating main for ref, sync, pull, and notes writes", async () => {
  const cases = [
    {
      op: "ref" as const,
      setup: async () => {
        const s = fixture();
        s.control.lost = "git/refs";
        await s.tick(0);
        return { s, nextDev: dev, nextMinute: 1 };
      },
    },
    {
      op: "sync" as const,
      setup: async () => {
        const s = fixture();
        s.control.behind = true;
        s.control.lost = "merges";
        await s.tick(0);
        return { s, nextDev: dev, nextMinute: 1 };
      },
    },
    {
      op: "pull" as const,
      setup: async () => {
        const s = fixture();
        s.control.lost = "pulls";
        await s.tick(0);
        return { s, nextDev: dev, nextMinute: 1 };
      },
    },
    {
      op: "notes" as const,
      setup: async () => {
        const s = fixture();
        await s.stale();
        await s.tick(2);
        s.control.lost = "pulls/353";
        await s.tick(3);
        return { s, nextDev: "f".repeat(40), nextMinute: 4 };
      },
    },
  ];

  for (const { op, setup } of cases) {
    const { s, nextDev, nextMinute } = await setup();
    expect(s.latest().write?.op).toBe(op);
    const priorWrites = s.writes.length;
    const reconcileMainDevOrder: string[] = [];
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (!method && path === "branches/main") {
        reconcileMainDevOrder.push(`${op}:main:start`);
        await Bun.sleep(10);
        s.control.head = nextDev;
        reconcileMainDevOrder.push(`${op}:main:end`);
      }
      if (!method && path === "branches/develop") {
        reconcileMainDevOrder.push(`${op}:develop:start`);
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + nextMinute * minute));
    expect(reconcileMainDevOrder).toEqual([
      `${op}:main:start`,
      `${op}:main:end`,
      `${op}:develop:start`,
    ]);
    expect(s.writes.slice(priorWrites)).toEqual([]);
    expect(s.latest()).toMatchObject({
      state: "blocked",
      reason: { code: "write_unconfirmed" },
    });
  }
});

test("reconcile checks main after validating the release branch for non-merge writes", async () => {
  const nextMain = "9".repeat(40);
  const cases = [
    {
      op: "ref" as const,
      setup: async () => {
        const s = fixture();
        s.control.lost = "git/refs";
        await s.tick(0);
        return { s, nextMinute: 1 };
      },
    },
    {
      op: "sync" as const,
      setup: async () => {
        const s = fixture();
        s.control.behind = true;
        s.control.lost = "merges";
        await s.tick(0);
        return { s, nextMinute: 1 };
      },
    },
    {
      op: "pull" as const,
      setup: async () => {
        const s = fixture();
        s.control.lost = "pulls";
        await s.tick(0);
        return { s, nextMinute: 1 };
      },
    },
    {
      op: "notes" as const,
      setup: async () => {
        const s = fixture();
        await s.stale();
        await s.tick(2);
        s.control.lost = "pulls/353";
        await s.tick(3);
        return { s, nextMinute: 4 };
      },
    },
    {
      op: "refresh" as const,
      setup: async () => {
        const s = fixture();
        await s.stale();
        s.control.lost = "merges";
        await s.tick(2);
        return { s, nextMinute: 3 };
      },
    },
  ];

  for (const { op, setup } of cases) {
    const { s, nextMinute } = await setup();
    expect(s.latest().write?.op).toBe(op);
    const priorWrites = s.writes.length;
    let mainAdvanced = false;
    const reconcileReleaseMainOrder: string[] = [];
    const runner = new Releases(s.db, () => async (path, method, body) => {
      if (!method && path === "branches/release/original") {
        reconcileReleaseMainOrder.push(`${op}:release:start`);
        await Bun.sleep(10);
        mainAdvanced = true;
        reconcileReleaseMainOrder.push(`${op}:release:end`);
      }
      if (!method && path === "branches/main") {
        reconcileReleaseMainOrder.push(`${op}:main:start`);
        return { commit: { sha: mainAdvanced ? nextMain : main } };
      }
      return s.api(path, method, body);
    });
    await runner.tick([repo], new Date(start + nextMinute * minute));
    expect(reconcileReleaseMainOrder).toEqual([
      `${op}:release:start`,
      `${op}:release:end`,
      `${op}:main:start`,
    ]);
    expect(s.writes.slice(priorWrites)).toEqual([]);
    expect(s.latest()).toMatchObject({
      state: "blocked",
      reason: { code: "write_unconfirmed" },
    });
  }
});

test("queued creation queries main after develop so main catching up skips creation without writes", async () => {
  const s = fixture();
  s.r.enqueue(repo, "original", new Date(start));
  let mainSha = main;
  const queuedMainOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "branches/develop") {
      queuedMainOrder.push("develop:start");
      await Bun.sleep(10);
      mainSha = before;
      queuedMainOrder.push("develop:end");
      return { commit: { sha: before } };
    }
    if (!method && path === "branches/main") {
      queuedMainOrder.push("main:start");
      return { commit: { sha: mainSha } };
    }
    if (!method && path.startsWith("compare/" + before + "..." + before)) {
      return { ahead_by: 0, behind_by: 0, files: [], commits: [] };
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start));
  expect(queuedMainOrder).toEqual(["develop:start", "develop:end", "main:start"]);
  expect(s.writes).toEqual([]);
  expect(s.latest()).toMatchObject({
    state: "skipped",
    reason: { code: "no_changes" },
  });
});

test("checking queries develop after validating the PR so advancing develop refreshes instead of blocking", async () => {
  const s = fixture();
  await s.tick(0);
  s.run.head_sha = before;
  s.run.pull_requests[0].head.sha = before;
  const priorWrites = s.writes.length;
  let pullReads = 0;
  let devReads = 0;
  const checkingDevOrder: string[] = [];
  const runner = new Releases(s.db, () => async (path, method, body) => {
    if (!method && path === "pulls/353") {
      pullReads++;
      if (pullReads === 1) {
        checkingDevOrder.push("pull:start");
        await Bun.sleep(10);
        s.control.head = dev;
        checkingDevOrder.push("pull:end");
      }
    }
    if (!method && path === "branches/develop") {
      devReads++;
      if (devReads === 1) {
        checkingDevOrder.push("develop:start");
      }
    }
    return s.api(path, method, body);
  });
  await runner.tick([repo], new Date(start + 2 * minute));
  expect(checkingDevOrder).toEqual(["pull:start", "pull:end", "develop:start"]);
  expect(s.writes.slice(priorWrites)).toEqual(["merges"]);
  expect(s.latest()).toMatchObject({
    state: "checking",
    pr: 353,
    dev,
    sha: synced,
    refreshed: 1,
  });
});
