import { expect, test } from "bun:test";
import { projects } from "./dependency-review";
import { LoopApps } from "./loop-apps";
import { occupiedSlots, projectUsage, reserveProject } from "./project-planner";
import { fullName, Queue } from "./queue";

const names = [
  "nihongo-renshuu",
  "spoty-stats",
  "asaichi-coffee",
  "brave-video-downloader",
  "stitch-orchestrator",
  "bookmark-save",
];
const extra = "new-import";
const ws = (repo: string) => "ws-" + repo;
async function fixture() {
  const q = new Queue();
  const { db } = q;
  db.run("CREATE TABLE loop_imports(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL UNIQUE)");
  db.run("INSERT INTO loop_imports VALUES(?,?)", [names[5], ws(names[5])]);
  const catalog = [...names, extra].map((repo) => ({
    name: "workspaces/" + ws(repo),
    repositories: [{ url: fullName(repo), config: { baseBranch: "develop" } }],
  }));
  const boot = (old: string[] = []) => {
    const apps = new LoopApps(
      db,
      old,
      (r) => (old.includes(r) ? ws(r) : ""),
      () => false,
      "test",
    );
    apps.api.workspaces = async () => catalog;
    apps.api.workspaceBranch = async (r, w) => (ws(r) === w ? "develop" : "");
    return apps;
  };
  const apps = boot(names.slice(0, 4));
  await apps.migrate();
  return { apps, db, catalog, boot, q };
}
test("four old projects, self and one saved import become six unique verified imports", async () => {
  const { apps, db, boot, catalog } = await fixture();
  expect(new Set(apps.repos)).toEqual(new Set(names));
  expect(projects(db, [])).toEqual(new Set(names));
  expect(new Set(apps.projects.keys())).toEqual(new Set(names));
  const restart = boot();
  await restart.migrate();
  expect(new Set(restart.projects.keys())).toEqual(new Set(names));
  expect(db.query("select repo from loop_imports").all()).toHaveLength(6);
  expect(restart.removeSelected([names[0], names[4]], () => true)).toBe("removed");
  const again = boot(names.slice(0, 4));
  await again.migrate();
  expect(projects(db, names)).toEqual(new Set([names[1], names[2], names[3], names[5]]));
  const picks = (await again.list()).filter((a) => a.key).map((a) => a.key!);
  expect(await again.importSelected(picks, () => true)).toBe("imported");
  expect(projects(db, [])).toEqual(new Set([...names, extra]));
  catalog.push({ ...catalog[2], name: "workspaces/conflict" });
  await again.migrate();
  expect(projects(db, []).has(names[2])).toBe(false);
  expect(projects(db, []).size).toBe(6);
});
test("two Loop tasks leave all four turns for other projects preparing PRs", async () => {
  const { db } = await fixture();
  const prs = names.flatMap((repo, i) =>
    Array.from({ length: [2, 1, 4, 0, 17, 15][i] }, (_, pr) => ({ repo, pr })),
  );
  expect(prs).toHaveLength(39);
  db.run("UPDATE project_registry SET tasks=2,task_pr=8 WHERE repo=?", [names[5]]);
  expect(occupiedSlots(projectUsage(db))).toBe(0);
  expect(reserveProject(db, names[5], "batch", 4)).toBeUndefined();
  const calls = [];
  for (const repo of [names[4], names[0], names[1], names[2]]) {
    const release = reserveProject(db, repo, "loop", 4);
    if (!release) continue;
    calls.push(repo);
    db.run("UPDATE project_registry SET ci_pr=1,ci_at=? WHERE repo=?", [Date.now(), repo]);
    release();
  }
  expect(calls).toEqual([names[4], names[0], names[1], names[2]]);
  expect(projectUsage(db).active).toHaveLength(4);
  expect(reserveProject(db, names[3], "loop", 2)).toBeUndefined();
  const submit = reserveProject(db, names[3], "task", 4);
  expect(submit).toBeFunction();
  expect(occupiedSlots(projectUsage(db))).toBe(4);
  submit?.();
  db.run("UPDATE project_registry SET ci_pr=NULL,ci_at=NULL WHERE repo=?", [names[2]]);
  const done = reserveProject(db, names[2], "loop", 4);
  expect(done).toBeFunction();
  expect(projectUsage(db).reserved).toEqual([names[2]]);
  expect(reserveProject(db, names[3], "batch", 4)).toBeUndefined();
  done?.();
  expect(reserveProject(db, names[3], "batch", 4)).toBeFunction();
});

import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { recordTasks } from "./project-planner";
import { Releases } from "./releases";
import { RepoTurns } from "./repo-turns";
import { LoopEffects } from "./review/receipts";
import { claimCodex, completeCodex } from "./review/workstation";
import { Worker } from "./worker";

async function dashboardFixture(limit = 4) {
  const { q, apps, db } = await fixture();
  const worker = new Worker(q);
  worker.turns.planner = { db, limit: () => limit };
  const panel = new Dashboard(
    worker,
    new Releases(db),
    apps.repos,
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [...apps.projects.keys()],
  );
  panel.loopApps = apps;
  const snapshot = () => panel.snapshot("test");
  return { db, worker, apps, panel, snapshot };
}

test("the initial dashboard counts only PR work while task locks remain local", async () => {
  const { db, panel, snapshot } = await dashboardFixture();
  recordTasks(db, names[1], [{ state: "ACTIVE" }]);
  recordTasks(db, names[4], [{ state: "ACTIVE", pr: 2 }, { state: "ACTIVE" }]);
  db.run("CREATE TABLE loop_orders(repo TEXT, state TEXT)");
  db.run("INSERT INTO loop_orders VALUES(?, 'UNKNOWN')", [names[3]]);
  expect(snapshot().quota).toMatchObject({ activeRepos: [], usedTurns: 0, reservedRepos: [] });
  expect(snapshot().projectMap.total).toBe(0);
  expect(reserveProject(db, names[3], "batch", 4)).toBeUndefined();
  db.run("UPDATE project_registry SET ci_pr=463,ci_at=? WHERE repo=?", [Date.now(), names[0]]);
  expect(snapshot().quota).toMatchObject({ activeRepos: [names[0]], usedTurns: 1 });
  expect(snapshot().projectMap.total).toBe(1);
  expect(panel.activitySnapshot().usage?.active).toEqual([
    { repo: names[0], stage: "CI", pr: 463 },
  ]);
  db.run("UPDATE project_registry SET ci_at=0");
  expect(snapshot().quota.usedTurns).toBe(0);
});

test("a task review and post-merge monitoring lock their projects without using PR turns", async () => {
  const { db } = await fixture();
  new LoopEffects(db);
  new Releases(db);
  db.run("INSERT INTO loop_effects VALUES('id',?,'review','task',?,1,'sent',?)", [
    names[0],
    Date.now(),
    JSON.stringify({ claim: "claimed", purpose: "task" }),
  ]);
  db.run("INSERT INTO releases VALUES(?, 'v1', ?)", [
    names[1],
    JSON.stringify({ state: "checking", pr: 7 }),
  ]);
  expect(occupiedSlots(projectUsage(db))).toBe(1);
  db.run("UPDATE releases SET data=json_set(data,'$.state','monitoring')");
  const usage = projectUsage(db);
  expect(occupiedSlots(usage)).toBe(0);
  expect(usage.background.map((w) => w.repo)).toEqual([names[0], names[1]]);
  for (const repo of names.slice(0, 2))
    expect(reserveProject(db, repo, "batch", 1)).toBeUndefined();
  expect(reserveProject(db, names[2], "batch", 1)).toBeFunction();
  expect(reserveProject(db, names[1], "release", 1)).toBeFunction();
});

test("PC task selection scans past blocked offers even when the only PR turn is reserved", async () => {
  const { db, worker, apps, panel, snapshot } = await dashboardFixture(1);
  new LoopEffects(db);
  const env: Record<string, string> = {};
  const settings = worker.controls.read();
  settings.parallelBatches = 1;
  settings.projects = {};
  for (const [i, repo] of names.entries()) {
    settings.projects[repo] = { selection: "codex", ci: "auto" };
    const key = repo.toUpperCase().replaceAll("-", "_") + "_LOOP_REVIEW_ROUTINE_";
    env[key + "ID"] = "trig_test" + i;
    env[key + "TOKEN"] = "test";
  }
  db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(settings)]);
  const offers = [
    ...Array<string>(15).fill(names[5]),
    ...Array<string>(17).fill(names[4]),
    names[1],
    names[0],
    names[0],
    ...Array<string>(4).fill(names[2]),
  ];
  expect(offers.length).toBe(39);
  for (const [i, repo] of offers.entries()) {
    const offer = {
      provider: "codex",
      purpose: "selection",
      input: { repo, options: [{ title: "Change " + i }] },
      count: 1,
    };
    db.run("INSERT INTO loop_effects VALUES(?,?,'routine-selection',?,?,1,'retry',?)", [
      i.toString().padStart(64, "0"),
      repo,
      repo + "/" + i,
      Date.now(),
      JSON.stringify(offer),
    ]);
  }
  expect(snapshot().projectMap.total).toBe(0);
  recordTasks(db, names[5], [{ state: "ACTIVE", pr: 2 }, { state: "ACTIVE" }]);
  expect(snapshot().quota).toMatchObject({ activeRepos: [], usedTurns: 0 });
  expect(snapshot().projectMap.total).toBe(0);
  expect(panel.activitySnapshot().usage?.background).toMatchObject([{ repo: names[5], tasks: 2 }]);
  const timer = worker.turns.claim(names[3], "dependency")!;
  const picked = await Promise.all(Array.from({ length: 2 }, () => claimCodex(db, env)));
  expect(picked.filter(Boolean)).toHaveLength(2);
  expect(snapshot().projectMap.total).toBe(0);
  expect(snapshot().quota.reservedRepos).toEqual([names[3]]);
  const last = await claimCodex(db, env);
  expect(last).toBeTruthy();
  expect(new Set(projectUsage(db).background.map((p) => p.repo))).toEqual(
    new Set([names[5], names[4], names[0], names[1]]),
  );
  const current = snapshot();
  expect(current.projectMap.total).toBe(0);
  expect(current.quota.usedTurns).toBe(0);
  expect(current.turns).toHaveLength(6);
  expect(current.turns.filter((t) => t.status === "active")).toHaveLength(0);
  expect((await claimCodex(db, env))?.change.repo).toBe(names[2]);
  expect(await claimCodex(db, env)).toBeNull();
  timer();
  const finish = worker.turns.claim(names[3], "batch");
  expect(finish).toBeFunction();
  finish?.();
  if (!last) throw Error("Missing claim");
  expect(
    completeCodex(db, {
      id: last.id,
      claim: last.claim,
      review: JSON.stringify({ action: "defer", choice: 0, reason: "Check again." }),
    }),
  ).toBeTrue();
  expect(projectUsage(db).background.some((p) => p.repo === last.change.repo)).toBeFalse();
  expect(apps.removeSelected([names[2]], () => true)).toBe("removed");
  expect(projectUsage(db).background.some((p) => p.repo === names[2])).toBeFalse();
  expect(worker.turns.claim(names[2], "batch")).toBeUndefined();
});
test("refill a waiting project as soon as a temporary claim yields", async () => {
  const { db } = await fixture();
  const turns = new RepoTurns();
  turns.planner = { db, limit: () => 2 };
  const slow = turns.claim(names[0], "loop")!;
  const fast = turns.claim(names[1], "batch")!;
  const waiting = turns.acquire(names[2], "loop", () => true);
  fast();
  const done = await waiting;
  expect(done).toBeFunction();
  expect(projectUsage(db).reserved).toEqual([names[0], names[2]]);
  done?.();
  slow();
});

test("only dispatched Loop work occupies the four turns and a yielded turn is reusable", async () => {
  const { db } = await fixture();
  const turns = new RepoTurns();
  let limit = 4;
  turns.planner = { db, limit: () => limit };
  let current = true;
  const scans = await Promise.all(names.map((repo) => turns.acquire(repo, "scan", () => current)));
  const start = (repo: string) => turns.reserveLoop(repo, "loop");
  expect(occupiedSlots(projectUsage(db))).toBe(0);
  const running = names.slice(0, 4).map(start);
  expect(projectUsage(db).reserved).toEqual(names.slice(0, 4));
  expect(start(names[0])).toBeUndefined();
  expect(start(names[4])).toBeUndefined();
  limit = 3;
  running[1]?.();
  expect(start(names[4])).toBeUndefined();
  limit = 4;
  const next = start(names[4]);
  expect(next).toBeFunction();
  expect(projectUsage(db).reserved).toEqual([names[0], names[2], names[3], names[4]]);
  next?.();
  current = false;
  expect(start(names[5])).toBeUndefined();
  running[0]?.();
  running[2]?.();
  running[3]?.();
  expect(occupiedSlots(projectUsage(db))).toBe(0);
  for (const done of scans) done?.();
});
