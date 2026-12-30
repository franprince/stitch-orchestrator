import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dashboard } from "./dashboard";
import { Dependencies } from "./dependabot";
import { registeredProject } from "./fixtures/project";
import { GitHubLogin } from "./oauth";
import { reserveProject } from "./project-planner";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { pcReviewBlocked } from "./repo-turns";
import { integrationPrefix } from "./review/contract";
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
    expect(await (await send("lock " + head + " " + token)).text()).toBe("locked");
    expect(JSON.stringify(gate.snapshot())).not.toContain(token);
    expect((await send("abort " + head + " " + token)).ok).toBeTrue();
    expect(wakes).toBe(1);
  } finally {
    await control.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only authenticated current worker update controls can drain or postpone", async () => {
  const { worker, db } = setup();
  const panel = new Dashboard(
    worker,
    new Releases(db),
    [],
    [],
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
