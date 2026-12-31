import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dashboard } from "./dashboard";
import { Dependencies } from "./dependabot";
import { registeredProject } from "./fixtures/project";
import { confirmChecks, pendingChecks, requestChecks } from "./loop-checks";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import { productionRequest, releaseGroup, snapshot } from "./pc-queue";
import { reserveProject } from "./project-planner";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { pcReviewBlocked } from "./repo-turns";
import { integrationPrefix } from "./review/contract";
import { LoopEffects } from "./review/receipts";
import { completeCodex } from "./review/workstation";
import { rolloutPhase } from "./rollout-guard";
import { Worker } from "./worker";
import { serveRollout, WorkerRollout } from "./worker-rollout";

const live = "a".repeat(40),
  head = "b".repeat(40),
  next = "c".repeat(40),
  token = "1".repeat(32);
const minute = 60000;
function setup() {
  const worker = new Worker(new Queue());
  const db = worker.q.db;
  const clock = { now: Date.now(), busy: false };
  const gate = new WorkerRollout(
    db,
    () => clock.busy,
    () => clock.now,
  );
  const stage = (sha = head, n = "1") => gate.command(["stage", sha, live, n]);
  const lock = (sha = head) => gate.command(["lock", sha, token]);
  return { worker, gate, clock, db, stage, lock };
}

test("new revisions retain the original deadline and manual deferral without stale decisions", () => {
  const { gate, clock, stage, lock } = setup();
  const start = clock.now;
  expect(stage()).toBe("staged");
  clock.now += 29 * minute;
  expect(gate.snapshot()?.phase).toBe("offline");
  stage(next, "5");
  expect(gate.snapshot()).toMatchObject({ since: start, sha: next, count: 5, phase: "pending" });
  expect(gate.decide(head, "drain")).toBeFalse();
  clock.now += minute;
  expect(gate.draining).toBeTrue();
  expect(gate.decide(next, "postpone")).toBeTrue();
  stage(head, "6");
  expect(lock()).toBe("busy");
  expect(gate.snapshot()?.phase).toBe("postponed");
  clock.now += 60 * minute;
  expect(gate.draining).toBeFalse();
  expect(lock()).toBe("busy");
  stage();
  expect(gate.draining).toBeTrue();
  clock.now += 6 * minute;
  expect(gate.draining).toBeFalse();
  expect(gate.command(["clear", live])).toBe("cleared");
  expect(gate.snapshot()).toBeUndefined();
});

test("a heartbeat keeps the drain and the verified candidate while a newer build is pending", () => {
  const { gate, clock, stage, lock } = setup();
  const start = clock.now;
  stage(head, "2");
  expect(gate.decide(head, "drain")).toBeTrue();
  const drain = gate.snapshot()?.drain;
  for (let i = 0; i < 8; i++) {
    clock.now += minute;
    expect(gate.command(["seen", head, live])).toBe("seen");
    expect(gate.draining).toBeTrue();
  }
  expect(gate.snapshot()).toMatchObject({ sha: head, count: 2, since: start, drain });
  expect(() => gate.command(["seen", next, live])).toThrow();
  expect(() => gate.command(["seen", head, next])).toThrow();
  expect(() => gate.command(["seen", head, token])).toThrow();
  expect(() => gate.command(["seen", head])).toThrow();
  clock.now += 6 * minute;
  expect(gate.snapshot()?.phase).toBe("offline");
  expect(gate.command(["seen", head, live])).toBe("seen");
  expect(gate.snapshot()).toMatchObject({ phase: "draining", drain: clock.now });
  expect(lock()).toBe("locked");
  expect(() => gate.command(["seen", head, live])).toThrow();
  expect(gate.command(["abort", head, token])).toBe("abort");
  for (let i = 0; i < 60; i++) {
    expect(gate.draining).toBeTrue();
    clock.now += minute;
    gate.command(["seen", head, live]);
  }
  expect(gate.snapshot()).toMatchObject({ phase: "pending", drain: clock.now + 30 * minute });
});

test("an operator update retires the old candidate and refuses stale decisions", () => {
  const { gate, stage, lock } = setup();
  stage();
  expect(lock()).toBe("locked");
  expect(() => gate.command(["clear", next])).toThrow("Deployment active");
  gate.command(["abort", head, token]);
  expect(gate.command(["clear", next])).toBe("cleared");
  expect(gate.snapshot()).toBeUndefined();
  expect(gate.decide(head, "postpone")).toBeFalse();
  stage();
  lock();
  gate.command(["reverted", head, token]);
  gate.command(["clear", live]);
  expect(gate.snapshot()?.phase).toBe("reverted");
  gate.command(["clear", next]);
  expect(gate.snapshot()).toBeUndefined();
});

test("reserve once across restart, reject late PC work, release only the matching deployment", () => {
  const { gate, db, clock, stage, lock } = setup();
  registeredProject(db, "demo");
  expect(pcReviewBlocked(db, "demo")).toBeFalse();
  stage();
  expect(gate.decide(head, "drain")).toBeTrue();
  expect(pcReviewBlocked(db, "demo")).toBeTrue();
  clock.busy = true;
  expect(lock()).toBe("busy");
  clock.busy = false;
  expect(lock()).toBe("locked");
  expect(gate.decide(head, "postpone")).toBeFalse();
  expect(() => stage(next)).toThrow();
  const restarted = new WorkerRollout(db, () => false);
  expect(restarted.locked).toBeTrue();
  expect(pcReviewBlocked(db, "demo")).toBeTrue();
  expect(() => restarted.command(["done", head, "2".repeat(32)])).toThrow();
  expect(restarted.command(["reverted", head, token])).toBe("reverted");
  expect(restarted.locked).toBeFalse();
  expect(stage()).toBe("reverted");
  expect(stage(next)).toBe("staged");
  expect(lock(next)).toBe("locked");
  expect(gate.command(["done", next, token])).toBe("done");
  expect(gate.snapshot()).toBeUndefined();
});

test("a delayed Codex reply cannot write during a reservation and can retry after release", () => {
  const { db, gate, stage, lock } = setup();
  registeredProject(db, "garden");
  new LoopEffects(db);
  const id = "d".repeat(64);
  const claim = "e".repeat(32);
  db.run(
    "INSERT INTO loop_effects VALUES(?,'garden','routine-selection','garden/1',?,1,'sent',?)",
    [
      id,
      Date.now() - 61 * minute,
      JSON.stringify({ provider: "codex", purpose: "selection", count: 1, claim }),
    ],
  );
  const answer = {
    id,
    claim,
    review: JSON.stringify({ action: "defer", choice: 0, reason: "Check again." }),
  };
  stage();
  expect(lock()).toBe("locked");
  expect(completeCodex(db, answer)).toBeFalse();
  expect(completeCodex(db, { ...answer, review: null })).toBeFalse();
  gate.command(["abort", head, token]);
  expect(completeCodex(db, answer)).toBeTrue();
  expect(lock()).toBe("locked");
  expect(completeCodex(db, answer)).toBeTrue();
  expect(db.query("SELECT completed FROM project_registry").get()).toEqual({ completed: 1 });
});

test("an expired group claim cannot wake a reserved worker", () => {
  const { db, gate, stage, lock } = setup();
  registeredProject(db, "garden");
  db.run("CREATE TABLE pc_group_claims(repo TEXT PRIMARY KEY,token TEXT UNIQUE,expires INTEGER)");
  db.run("INSERT INTO pc_group_claims VALUES('garden','expired',0)");
  stage();
  expect(lock()).toBe("locked");
  expect(releaseGroup(db, "expired")).toBeFalse();
  expect(db.query("SELECT completed FROM project_registry").get()).toEqual({ completed: 0 });
  gate.command(["abort", head, token]);
  expect(releaseGroup(db, "expired")).toBeTrue();
});

test("a reservation suspends managed production and rejects late Loop receipts until release", () => {
  const { db, gate, stage, lock } = setup();
  const repo = "asaichi-coffee";
  registeredProject(db, repo);
  const releases = new Releases(db);
  releases.enqueue(repo, "nightly");
  const release = releases.list()[0];
  Object.assign(release, { merge: next, main: live, sha: head, pr: 12 });
  releases.save(release, "failed", "", {
    code: "production_workflow_failed",
    params: { workflow: "checks.yml", conclusion: "failure" },
  });
  const production = () => productionRequest(db, [repo], [repo]);
  requestChecks(
    db,
    { repo, pr: 10, branch: "stitch/test", head, base: live },
    { run: 42, job: 43, original: { run: 41, attempt: 1, checkIds: [40] } },
  );
  const [receipt] = pendingChecks(db, [repo]);
  const poll = () => snapshot(db, [repo], [repo], [repo]);
  expect(poll()).toMatchObject({ production: { pr: 12 }, loopChecks: [receipt] });
  expect(production()?.pr).toBe(12);
  stage();
  expect(lock()).toBe("locked");
  expect(poll()).toEqual({ unavailable: true, fallback: [], requests: [] });
  expect(production()).toBeUndefined();
  expect(pendingChecks(db, [repo])).toEqual([]);
  expect(confirmChecks(db, receipt.id)).toBeFalse();
  gate.command(["abort", head, token]);
  expect(poll()).toMatchObject({ production: { pr: 12 }, loopChecks: [receipt] });
  expect(production()?.pr).toBe(12);
  expect(confirmChecks(db, receipt.id)).toBeTrue();
});

test("a reserved restart recovers the missed nightly once on every path back to service", async () => {
  const repo = "nihongo-renshuu";
  for (const action of ["done", "reverted", "abort"]) {
    const { db, clock, stage, lock } = setup();
    clock.now = Date.parse("2026-12-30T22:59:00-03:00");
    stage();
    expect(lock()).toBe("locked");
    clock.now += 62 * minute;
    const releases = new Releases(
      db,
      () => async (path) =>
        path.startsWith("branches/") ? { commit: { sha: live } } : { ahead_by: 0 },
    );
    let releasesSeen = 0;
    const replacement = new WorkerRollout(
      db,
      () => false,
      () => clock.now,
      undefined,
      (since, now) => {
        releasesSeen++;
        releases.enqueueNightlies([repo], new Date(now), since);
      },
    );
    expect(replacement.locked).toBeTrue();
    expect(releases.list()).toEqual([]);
    for (let i = 0; i < 2; i++) expect(replacement.command([action, head, token])).toBe(action);
    expect(releasesSeen).toBe(1);
    expect(releases.list()).toMatchObject([
      { version: "nightly-2026-12-30", state: "queued", deferredByRollout: true },
    ]);
    const admitted = clock.now + 181 * minute;
    await releases.tick([repo], new Date(admitted));
    expect(releases.list()).toMatchObject([
      { version: "nightly-2026-12-30", state: "skipped", start: admitted },
    ]);
  }
});

test("a release queued just before a reservation gets the reserved time back", async () => {
  const repo = "nihongo-renshuu";
  const { db, clock, stage, lock } = setup();
  const releases = new Releases(
    db,
    () => async (path) =>
      path.startsWith("branches/") ? { commit: { sha: live } } : { ahead_by: 0 },
  );
  const queued = clock.now;
  expect(releases.enqueue(repo, "manual-1", new Date(queued))).toBeTrue();
  stage();
  clock.now += 2 * minute;
  expect(lock()).toBe("locked");
  clock.now += 200 * minute;
  const replacement = new WorkerRollout(
    db,
    () => false,
    () => clock.now,
    undefined,
    (since) => releases.hold(since),
  );
  expect(replacement.command(["done", head, token])).toBe("done");
  await releases.tick([repo], new Date(clock.now + minute));
  expect(releases.list()).toMatchObject([
    { version: "manual-1", state: "skipped", start: queued + 201 * minute },
  ]);
});

test("missed nightlies use the actual reservation interval and roll back with a failed unlock", () => {
  const { db, clock, stage, lock } = setup();
  const repo = "nihongo-renshuu";
  const releases = new Releases(db);
  clock.now = Date.parse("2026-12-30T23:59:00-03:00");
  stage();
  clock.now += 2 * minute;
  const lockedAt = clock.now;
  expect(lock()).toBe("locked");
  clock.now += 3 * minute;
  expect(lock()).toBe("locked");
  const replacement = new WorkerRollout(
    db,
    () => false,
    () => clock.now,
    undefined,
    (since, now) => {
      expect(since).toBe(lockedAt);
      releases.enqueueNightlies([repo], new Date(now), since);
      expect(releases.list()).toHaveLength(0);
      throw Error("interrupted");
    },
  );
  expect(() => replacement.command(["done", head, token])).toThrow("interrupted");
  expect(replacement.locked).toBeTrue();
});

test("draining keeps PC reviews for work in flight and refuses other projects", () => {
  const { gate, db, stage, lock } = setup();
  registeredProject(db, "garden");
  registeredProject(db, "demo", "other");
  new Dependencies(db, []);
  stage();
  expect(gate.decide(head, "drain")).toBeTrue();
  expect(pcReviewBlocked(db, "garden")).toBeTrue();
  const now = Date.now();
  db.run(
    "INSERT INTO dependency_prs VALUES('garden',7,'dependabot/bun','b','h','review',?,?,NULL)",
    [now, now],
  );
  expect(gate.snapshot()?.projects).toEqual(["garden"]);
  expect(lock()).toBe("busy");
  expect(pcReviewBlocked(db, "garden")).toBeFalse();
  expect(pcReviewBlocked(db, "demo")).toBeTrue();
  db.run("UPDATE dependency_prs SET updated=?", [now - 4 * minute]);
  expect(pcReviewBlocked(db, "garden")).toBeTrue();
  expect(lock()).toBe("locked");
  db.run("UPDATE dependency_prs SET updated=?", [now]);
  expect(pcReviewBlocked(db, "garden")).toBeTrue();
});

test("Dependabot and rollout reservations agree on active PRs and expiry", () => {
  const { db, gate, clock, stage, lock } = setup();
  const dependencies = new Dependencies(db, []);
  stage();
  for (const status of ["sync", "review", "waiting", "diagnosing", "blocked", "merged"]) {
    db.run(
      "INSERT OR REPLACE INTO dependency_prs VALUES('garden',7,'dependabot/bun','b','h',?,?,?,NULL)",
      [status, clock.now, clock.now],
    );
    const active = !["blocked", "merged"].includes(status);
    expect(dependencies.busy("garden")).toBe(active);
    expect(gate.snapshot()?.projects).toEqual(active ? ["garden"] : []);
  }
  db.run("UPDATE dependency_prs SET status='review',updated=?", [clock.now - 3 * minute]);
  expect(dependencies.busy("garden")).toBeFalse();
  expect(lock()).toBe("locked");
});

test("PC admission and the dashboard use the same five-minute cutoff", () => {
  const { gate, clock, db, stage } = setup();
  stage();
  gate.decide(head, "drain");
  clock.now += 5 * minute;
  expect(rolloutPhase(db, clock.now)).toBe("draining");
  expect(gate.draining).toBeTrue();
  clock.now++;
  expect(rolloutPhase(db, clock.now)).toBe("offline");
  expect(gate.draining).toBeFalse();
});

test("the socket rejects malformed arguments without changing the reservation", () => {
  const { gate, stage, lock } = setup();
  stage();
  expect(() => gate.command(["stage", next, live, "0x1"])).toThrow();
  expect(() => gate.command(["clear", live, token])).toThrow();
  expect(() => gate.command(["lock", head, live])).toThrow();
  expect(lock()).toBe("locked");
  expect(() => gate.command(["done", head, token, "extra"])).toThrow();
  expect(gate.locked).toBeTrue();
});

test("closed admissions reopen after an hour without a reservation", () => {
  const { gate, db, clock, stage, lock } = setup();
  registeredProject(db, "garden");
  registeredProject(db, "demo", "other");
  // PC claims read the wall clock. Reach the limit at the present time.
  clock.now -= 90 * minute;
  const start = clock.now;
  const tick = (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      clock.now += minute;
      stage();
    }
  };
  stage();
  db.run("UPDATE project_registry SET tasks=1,observed=? WHERE repo='garden'", [start]);
  tick(30);
  expect(gate.snapshot()).toMatchObject({ phase: "draining", projects: ["garden"] });
  tick(59);
  expect(lock()).toBe("busy");
  expect(gate.draining).toBeTrue();
  expect(pcReviewBlocked(db, "demo")).toBeTrue();
  tick(1);
  expect(gate.snapshot()).toMatchObject({
    phase: "pending",
    since: start,
    drain: clock.now + 30 * minute,
  });
  expect(pcReviewBlocked(db, "demo")).toBeFalse();
  tick(30);
  expect(gate.draining).toBeTrue();
  expect(gate.decide(head, "postpone")).toBeTrue();
  tick(60);
  expect(gate.draining).toBeTrue();
  clock.now += 3 * 60 * minute;
  expect(gate.snapshot()?.phase).toBe("offline");
  stage();
  expect(gate.snapshot()).toMatchObject({ phase: "draining", drain: clock.now });
  tick(59);
  expect(gate.draining).toBeTrue();
  db.run("UPDATE project_registry SET tasks=0 WHERE repo='garden'");
  expect(lock()).toBe("locked");
});

test("batches, project leases, releases and external jobs delay the reservation", () => {
  const { db, stage, lock, gate } = setup();
  stage();
  registeredProject(db, "garden");
  const release = reserveProject(db, "garden", "loop", 1);
  expect(release).toBeDefined();
  expect(lock()).toBe("busy");
  release?.();
  db.run("INSERT INTO batches VALUES('a',?)", [
    JSON.stringify({ repo: "other", state: "merging" }),
  ]);
  expect(gate.snapshot()?.projects).toContain("other");
  expect(lock()).toBe("busy");
  db.run("DELETE FROM batches");
  new Releases(db);
  db.run("INSERT INTO releases(repo,data) VALUES('garden',?)", [
    JSON.stringify({ repo: "garden", state: "monitoring" }),
  ]);
  expect(lock()).toBe("busy");
  db.run("DELETE FROM releases");
  db.run("CREATE TABLE pc_group_claims(repo TEXT,expires INTEGER)");
  db.run("INSERT INTO pc_group_claims VALUES('other',?)", [Date.now() + minute]);
  expect(lock()).toBe("busy");
  db.run("DELETE FROM pc_group_claims");
  db.run(
    "CREATE TABLE loop_orders(repo TEXT,workspace TEXT,assessment TEXT,item TEXT,created INTEGER,state TEXT)",
  );
  db.run("INSERT INTO loop_orders VALUES('garden','w','a','{}',0,'ACCEPTED')");
  expect(gate.snapshot()?.projects).toContain("garden");
  expect(lock()).toBe("busy");
  db.run("UPDATE loop_orders SET state='SEEN'");
  expect(lock()).toBe("locked");
});

test("accepted Loop orders follow their workspace through removal and reimport", () => {
  const { db, stage, lock, gate } = setup();
  const apps = registeredProject(db, "garden");
  const loops = new Loops(db, apps.repos, apps.api, () => false);
  stage();
  db.run("INSERT INTO loop_orders VALUES('garden','w','a','{}',0,'ACCEPTED')");
  expect(lock()).toBe("busy");
  db.run("UPDATE project_registry SET status='conflict' WHERE repo='garden'");
  expect(lock()).toBe("busy");
  db.run("UPDATE project_registry SET tasks=1 WHERE repo='garden'");
  expect(apps.removeSelected(["garden"], () => true)).toBe("removed");
  loops.forgetRepo("garden");
  expect(gate.snapshot()?.projects).toEqual([]);
  db.run("UPDATE loop_orders SET state='UNKNOWN'");
  expect(lock()).toBe("busy");
  db.run("UPDATE loop_orders SET state='ACCEPTED'");
  // A response from an older worker may have left a repo-wide marker.
  db.run("INSERT INTO loop_busy VALUES('garden')");
  const other = registeredProject(db, "garden", "other");
  expect(lock()).toBe("locked");
  gate.command(["abort", head, token]);
  expect(other.removeSelected(["garden"], () => true)).toBe("removed");
  registeredProject(db, "garden", "w");
  expect(lock()).toBe("busy");
  db.run("UPDATE loop_orders SET state='SEEN'");
  expect(lock()).toBe("locked");
});

test("local control socket needs an exact candidate and never exposes the reservation token", async () => {
  const { gate } = setup();
  const directory = mkdtempSync(join(tmpdir(), "stitch-control-"));
  const unix = join(directory, "worker.sock");
  let wakes = 0;
  const control = serveRollout(gate, () => wakes++, unix);
  const send = (body: string) => fetch("http://localhost/", { unix, method: "POST", body });
  try {
    expect((await send("stage invalid")).status).toBe(409);
    expect(await (await send("stage " + head + " " + live + " 1")).text()).toBe("staged");
    expect(await (await send("seen " + head + " " + live)).text()).toBe("seen");
    expect((await send("seen " + next + " " + live)).status).toBe(409);
    expect(await (await send("lock " + head + " " + token)).text()).toBe("locked");
    expect(JSON.stringify(gate.snapshot())).not.toContain(token);
    expect((await send("abort " + head + " " + token)).ok).toBeTrue();
    expect(wakes).toBe(1);
  } finally {
    await control.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});

function rolloutPanel(publish: string[] = []) {
  const { worker, db } = setup();
  const panel = new Dashboard(
    worker,
    new Releases(db),
    publish,
    publish,
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
  );
  const id = "f".repeat(64);
  const origin = "https://stitch.franprince.dev";
  const send = (
    path: string,
    body?: Record<string, string>,
    from = origin,
    headers: Record<string, string> = {},
  ) =>
    panel.handle(
      new Request(origin + "/dashboard" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie: "__Host-stitch=" + id, origin: from, ...headers },
        body: body ? new URLSearchParams(body) : undefined,
      }),
    );
  const gate = new WorkerRollout(panel.worker.q.db, () => false);
  panel.rollout = gate;
  return { panel, gate, send, origin, id };
}

test("release retry explains a drain and stays available after reopening", async () => {
  const repo = "nihongo-renshuu";
  const { send, panel, gate, origin, id } = rolloutPanel([repo]);
  const csrf = "demo";
  panel.sessions.set(id, { csrf, expires: Date.now() + minute });
  panel.releases.enqueue(repo, "v1");
  panel.releases.save(panel.releases.list()[0], "failed");
  const sha = "a".repeat(40);
  gate.command(["stage", sha, "b".repeat(40), "1"]);
  gate.decide(sha, "drain");
  const retry = { repo, confirm: repo, csrf, retry: "v1" };
  const post = () => send("/release", retry, origin, { accept: "application/json" });
  const blocked = await post();
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({
    result: "blocked",
    error: expect.stringContaining("cuando se reabra la cola"),
  });
  expect(panel.releases.list()[0].state).toBe("failed");
  gate.decide(sha, "postpone");
  expect((await post()).status).toBe(200);
});

test("only authenticated current worker update controls can drain or postpone", async () => {
  const { panel, gate, send, origin, id } = rolloutPanel();
  const sha = "a".repeat(40);
  gate.command(["stage", sha, "b".repeat(40), "3"]);
  const action = { action: "drain", sha };
  expect((await send("/rollout", action)).ok).toBeFalse();
  panel.sessions.set(id, { csrf: "demo", expires: Date.now() + minute });
  const initial = await send("/data");
  const { csrf, rollout } = await initial.json();
  expect(rollout).toMatchObject({ sha, count: 3, phase: "pending" });
  expect((await send("/rollout", { ...action, csrf: "bad" })).status).toBe(403);
  expect(
    (
      await send("/rollout", { ...action, csrf, sha: "f".repeat(40) }, origin, {
        accept: "application/json",
      })
    ).status,
  ).toBe(409);
  const result = await send("/rollout", { ...action, csrf }, origin, {
    accept: "application/json",
  });
  expect(result.ok).toBeTrue();
  expect(gate.draining).toBeTrue();
  const current = await result.json();
  expect(current.snapshot.rollout.phase).toBe("draining");
  expect(
    (
      await send("/rollout", { action: "postpone", sha, csrf: current.snapshot.csrf }, origin, {
        accept: "application/json",
      })
    ).ok,
  ).toBeTrue();
  expect(gate.snapshot()?.phase).toBe("postponed");
  expect(
    (await send("/data", undefined, origin, { "if-none-match": initial.headers.get("etag")! }))
      .status,
  ).toBe(200);
});

test("drain requested during planning stops the launch and postponement admits the same plan", async () => {
  const { worker, gate, stage } = setup();
  const repo = "nihongo-renshuu";
  let plans = 0;
  let launches = 0;
  stage();
  worker.draining = () => gate.draining;
  worker.plan = async () => {
    if (++plans === 1) gate.decide(head, "drain");
    return { repo, base_sha: live, items: [{ pr: 1, head_sha: head, paths: ["src/test.ts"] }] };
  };
  worker.launch = async () => {
    launches++;
  };
  await worker.tick([repo]);
  expect(plans).toBe(1);
  expect(launches).toBe(0);
  expect(gate.decide(head, "postpone")).toBeTrue();
  await worker.tick([repo]);
  expect(launches).toBe(1);
});

test("draining finishes a real integration without evaluating a second project", async () => {
  const repo = "nihongo-renshuu";
  let closes = 0;
  const calls: string[] = [];
  const worker = new Worker(new Queue(), (project) => async (path, method) => {
    calls.push(project);
    const source = path === "pulls/1";
    if (source && method === "PATCH") {
      closes++;
      return {};
    }
    return {
      merged: !source,
      state: source ? "open" : "closed",
      base: { ref: "develop" },
      head: {
        sha: source ? "original" : "result",
        ref: source ? "stitch/example" : integrationPrefix + "smoke",
        repo: { full_name: fullName(repo) },
      },
    };
  });
  const gate = new WorkerRollout(worker.q.db, () => worker.turns.busy);
  worker.draining = () => gate.draining;
  worker.save(
    {
      id: "smoke",
      repo,
      base_sha: "base",
      head: "result",
      pr: 2,
      attempt: 1,
      session: "review-1",
      started: Date.now(),
      state: "merging",
      items: [{ pr: 1, head_sha: "original", paths: ["src/example.ts"] }],
    },
    "merging",
  );
  gate.command(["stage", head, live, "1"]);
  gate.decide(head, "drain");
  expect(gate.command(["lock", head, token])).toBe("busy");
  await worker.tick([repo, "spoty-stats"]);
  expect(closes).toBe(1);
  expect(new Set(calls)).toEqual(new Set([repo]));
  expect(worker.findById("smoke")?.state).toBe("done");
  expect(gate.command(["lock", head, token])).toBe("locked");
});

test("no-op clear avoids SQLite IMMEDIATE write transactions", () => {
  const { gate, db, stage, lock } = setup();
  let transactions = 0;
  const originalTransaction = db.transaction.bind(db);
  db.transaction = ((fn: Parameters<typeof db.transaction>[0]) => {
    transactions++;
    return originalTransaction(fn);
  }) as typeof db.transaction;

  // Empty table: no-op clear without write transaction.
  expect(gate.command(["clear", live])).toBe("cleared");
  expect(transactions).toBe(0);

  // Staged row (result IS NULL): acquires write transaction and deletes row.
  stage();
  transactions = 0;
  expect(gate.command(["clear", live])).toBe("cleared");
  expect(transactions).toBe(1);
  expect(gate.snapshot()).toBeUndefined();

  // Active lock: rejects without opening a write transaction.
  stage();
  expect(lock()).toBe("locked");
  transactions = 0;
  expect(() => gate.command(["clear", live])).toThrow("Deployment active");
  expect(transactions).toBe(0);

  // Completed row (result = 'done'): no-op clear without write transaction.
  expect(gate.command(["done", head, token])).toBe("done");
  transactions = 0;
  expect(gate.command(["clear", live])).toBe("cleared");
  expect(transactions).toBe(0);

  // Reverted row for same live: no-op clear without write transaction, row preserved.
  stage(next);
  expect(lock(next)).toBe("locked");
  expect(gate.command(["reverted", next, token])).toBe("reverted");
  transactions = 0;
  expect(gate.command(["clear", live])).toBe("cleared");
  expect(transactions).toBe(0);
  expect(gate.snapshot()?.phase).toBe("reverted");

  // Reverted row for different live: acquires write transaction and deletes row.
  expect(gate.command(["clear", head])).toBe("cleared");
  expect(transactions).toBe(1);
  expect(gate.snapshot()).toBeUndefined();
});
