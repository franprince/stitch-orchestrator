import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { projects } from "./dependency-review";
import { LoopApps } from "./loop-apps";
import {
  activeProjectBatch,
  activeProjectBatches,
  importedBatchState,
  liveSelection,
  runningRoutine,
  runningRoutines,
} from "./project-evidence";
import { busyProjects, occupiedSlots, projectUsage, reserveProject } from "./project-planner";
import { fullName, Queue } from "./queue";
import { tableNames } from "./schema";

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
import { pcReviewBlocked, RepoTurns } from "./repo-turns";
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

test("batched projectUsage and busyProjects match mixed states and degrade with missing optional tables", () => {
  const minimal = new Database(":memory:");
  expect(projectUsage(minimal)).toEqual({ active: [], reserved: [], background: [], locked: [] });
  expect(busyProjects(minimal, Date.now())).toEqual(new Set());
  minimal.run(
    "CREATE TABLE loop_imports(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL UNIQUE); CREATE TABLE project_registry(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL,status TEXT NOT NULL,last_turn INTEGER DEFAULT 0,tasks INTEGER DEFAULT 0,task_pr INTEGER,ci_at INTEGER,ci_pr INTEGER,observed INTEGER DEFAULT 0,lease INTEGER DEFAULT 0,flow TEXT,removed_at INTEGER);",
  );
  minimal.run("INSERT INTO loop_imports VALUES('solo','ws-solo')");
  minimal.run(
    "INSERT INTO project_registry(repo,workspace,status) VALUES('solo','ws-solo','ready')",
  );
  expect(projectUsage(minimal)).toEqual({ active: [], reserved: [], background: [], locked: [] });
  expect(busyProjects(minimal, Date.now())).toEqual(new Set());

  const q = new Queue();
  const { db } = q;
  new LoopEffects(db);
  new Releases(db);
  db.run(`
    CREATE TABLE IF NOT EXISTS loop_imports(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS project_registry(
      repo TEXT PRIMARY KEY,workspace TEXT NOT NULL,status TEXT NOT NULL,
      last_turn INTEGER DEFAULT 0,tasks INTEGER DEFAULT 0,task_pr INTEGER,
      ci_at INTEGER,ci_pr INTEGER,observed INTEGER DEFAULT 0,lease INTEGER DEFAULT 0,
      flow TEXT,removed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pauses(scope TEXT,ended INTEGER);
    CREATE TABLE IF NOT EXISTS project_batch_state(repo TEXT NOT NULL,workspace TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(repo,workspace));
    CREATE TABLE IF NOT EXISTS loop_orders(repo TEXT,workspace TEXT,state TEXT);
    CREATE TABLE IF NOT EXISTS loop_busy(repo TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS pc_group_claims(repo TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS loop_pc(repo TEXT,pr INTEGER,branch TEXT,head TEXT,base TEXT,pc TEXT,updated INTEGER,PRIMARY KEY(repo,pr));
  `);

  const now = Date.now();
  const repos = [
    "repo-paused",
    "repo-batch-checking",
    "repo-batch-awaiting",
    "repo-routine-multi",
    "repo-routine-task",
    "repo-group-active",
    "repo-group-queued",
    "repo-release-active",
    "repo-release-monitoring",
    "repo-release-done",
    "repo-stale-task",
    "repo-reserved-lease",
    "repo-unknown-order",
    "repo-busy",
    "repo-claimed",
    "repo-idle",
  ];
  for (const [i, repo] of repos.entries()) {
    db.run("INSERT INTO loop_imports VALUES(?,?)", [repo, `ws-${repo}`]);
    db.run(
      "INSERT INTO project_registry(repo,workspace,status,last_turn,observed) VALUES(?,?,'ready',?,?)",
      [repo, `ws-${repo}`, i, now],
    );
  }

  // Paused repo with active batch must be excluded from projectUsage
  db.run("INSERT INTO pauses(scope,started,ended) VALUES('repo-paused',?,NULL)", [now]);
  db.run("INSERT INTO batches VALUES('b-paused',?)", [
    JSON.stringify({ repo: "repo-paused", pr: 1, state: "checking", session: "s0" }),
  ]);

  // Active & awaiting batches
  db.run("INSERT INTO batches VALUES('b-check',?)", [
    JSON.stringify({ repo: "repo-batch-checking", pr: 10, state: "checking", session: "s1" }),
  ]);
  db.run("INSERT INTO batches VALUES('b-await',?)", [
    JSON.stringify({ repo: "repo-batch-awaiting", pr: 11, state: "awaiting" }),
  ]);

  // Multiple active loop_effects for repo-routine-multi: oldest (created, rowid) must win
  db.run(
    "INSERT INTO loop_effects VALUES('eff-newer','repo-routine-multi','routine-opinion','p2',?,1,'sent',?)",
    [now - 10_000, JSON.stringify({ session: "s-new", pr: 22 })],
  );
  db.run(
    "INSERT INTO loop_effects VALUES('eff-older','repo-routine-multi','routine-scope','p1',?,1,'sent',?)",
    [now - 20_000, JSON.stringify({ session: "s-old", pr: 21 })],
  );
  // Expired routine (>1h) should be ignored
  db.run(
    "INSERT INTO loop_effects VALUES('eff-expired','repo-idle','routine-scope','p9',?,1,'sent',?)",
    [now - 4_000_000, JSON.stringify({ session: "s-exp", pr: 99 })],
  );
  // Task routine
  db.run(
    "INSERT INTO loop_effects VALUES('eff-task','repo-routine-task','routine-selection','t1',?,1,'sent',?)",
    [now - 5_000, JSON.stringify({ claim: "c1" })],
  );

  // Active project batches (one running, one queued on PC)
  db.run("INSERT INTO project_batch_state VALUES('repo-group-active','ws-repo-group-active',?)", [
    JSON.stringify({
      active: {
        id: "g1",
        base: "develop",
        members: [{ pr: 30, sha: "aaa" }],
        created: now,
        pr: 31,
      },
    }),
  ]);
  db.run("INSERT INTO project_batch_state VALUES('repo-group-queued','ws-repo-group-queued',?)", [
    JSON.stringify({
      active: {
        id: "g2",
        base: "develop",
        members: [{ pr: 32, sha: "bbb" }],
        created: now,
        pr: 33,
        head: "head-g2",
        lastPCWait: now,
      },
    }),
  ]);
  db.run(
    "INSERT INTO loop_pc VALUES('repo-group-queued',33,'stitch/integration-g2','head-g2','develop',?,?)",
    [JSON.stringify({ inactive: false }), now],
  );

  // Releases: active, monitoring, and historical done
  db.run("INSERT INTO releases VALUES('repo-release-active','v1',?)", [
    JSON.stringify({ state: "creating" }),
  ]);
  db.run("INSERT INTO releases VALUES('repo-release-monitoring','v1',?)", [
    JSON.stringify({ state: "monitoring" }),
  ]);
  db.run("INSERT INTO releases VALUES('repo-release-done','v1',?)", [
    JSON.stringify({ state: "done" }),
  ]);

  // Stale task, active PR lease, unknown order, busy repo, claimed group + unbound claim
  db.run("UPDATE project_registry SET tasks=1,task_pr=40,observed=? WHERE repo='repo-stale-task'", [
    now - 200_000,
  ]);
  db.run("UPDATE project_registry SET lease=?,flow='batch' WHERE repo='repo-reserved-lease'", [
    now + 60_000,
  ]);
  db.run("INSERT INTO loop_orders VALUES('repo-unknown-order','ws-repo-unknown-order','UNKNOWN')");
  db.run("INSERT INTO loop_busy VALUES('repo-busy')");
  db.run("INSERT INTO pc_group_claims VALUES('repo-claimed',?)", [now + 60_000]);
  db.run("INSERT INTO pc_group_claims VALUES('repo-unbound',?)", [now + 60_000]);

  // Verify batched evidence helpers match single-repo helpers
  const batchedRoutines = runningRoutines(db, now);
  expect(batchedRoutines.get("repo-routine-multi")).toEqual(
    runningRoutine(db, "repo-routine-multi")!,
  );
  expect(batchedRoutines.get("repo-routine-multi")?.id).toBe("eff-older");
  expect(batchedRoutines.get("repo-idle")).toBeUndefined();

  const batchedGroups = activeProjectBatches(db);
  expect(batchedGroups.get("repo-group-active")).toEqual(
    activeProjectBatch(db, "repo-group-active")!,
  );
  expect(batchedGroups.get("repo-group-queued")).toEqual(
    activeProjectBatch(db, "repo-group-queued")!,
  );

  const usage = projectUsage(db, now);
  expect(usage.active).toEqual([
    { repo: "repo-batch-checking", stage: "CI", pr: 10 },
    { repo: "repo-routine-multi", stage: "Verificación de alcance", pr: 21 },
    { repo: "repo-group-active", stage: "Integración conjunta", pr: 31 },
    { repo: "repo-release-active", stage: "Publicación", pr: undefined },
  ]);
  expect(usage.reserved).toEqual([
    "repo-batch-awaiting",
    "repo-reserved-lease",
    "repo-claimed",
    "repo-unbound",
  ]);
  expect(usage.background).toEqual([
    { repo: "repo-routine-task", flow: "task", stage: "Selección de tarea" },
    { repo: "repo-release-monitoring", flow: "release", stage: "Publicación" },
    {
      repo: "repo-stale-task",
      flow: "task",
      stage: "Tarea de Stitch",
      tasks: 1,
      pr: 40,
      stale: true,
    },
  ]);
  expect(usage.locked).toEqual([
    "repo-group-queued",
    "repo-unknown-order",
    "repo-busy",
    "repo-claimed",
  ]);

  const busy = busyProjects(db, now);
  for (const r of [
    "repo-paused",
    "repo-batch-checking",
    "repo-batch-awaiting",
    "repo-routine-multi",
    "repo-routine-task",
    "repo-group-active",
    "repo-group-queued",
    "repo-release-active",
    "repo-release-monitoring",
    "repo-stale-task",
    "repo-reserved-lease",
    "repo-unknown-order",
    "repo-busy",
    "repo-claimed",
    "repo-unbound",
  ])
    expect(busy.has(r)).toBeTrue();
  expect(busy.has("repo-release-done")).toBeFalse();
  expect(busy.has("repo-idle")).toBeFalse();
});

test("projectUsage and busyProjects keep constant query count as repository count grows", () => {
  const measure = (repoCount: number) => {
    const q = new Queue();
    const { db } = q;
    new LoopEffects(db);
    new Releases(db);
    db.run(`
      CREATE TABLE IF NOT EXISTS loop_imports(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS project_registry(
        repo TEXT PRIMARY KEY,workspace TEXT NOT NULL,status TEXT NOT NULL,
        last_turn INTEGER DEFAULT 0,tasks INTEGER DEFAULT 0,task_pr INTEGER,
        ci_at INTEGER,ci_pr INTEGER,observed INTEGER DEFAULT 0,lease INTEGER DEFAULT 0,
        flow TEXT,removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS pauses(scope TEXT,ended INTEGER);
      CREATE TABLE IF NOT EXISTS project_batch_state(repo TEXT NOT NULL,workspace TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(repo,workspace));
      CREATE TABLE IF NOT EXISTS loop_orders(repo TEXT,workspace TEXT,state TEXT);
      CREATE TABLE IF NOT EXISTS loop_busy(repo TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pc_group_claims(repo TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    `);
    for (let i = 0; i < repoCount; i++) {
      const repo = `repo-${i}`;
      db.run("INSERT INTO loop_imports VALUES(?,?)", [repo, `ws-${i}`]);
      db.run(
        "INSERT INTO project_registry(repo,workspace,status,last_turn) VALUES(?,?,'ready',?)",
        [repo, `ws-${i}`, i],
      );
    }

    const origQuery = db.query.bind(db);
    let count = 0;
    db.query = ((sql: string) => {
      count++;
      return origQuery(sql);
    }) as typeof db.query;

    const now = Date.now();
    projectUsage(db, now);
    const usageQueries = count;

    count = 0;
    busyProjects(db, now);
    const busyQueries = count;

    db.query = origQuery;
    return { usageQueries, busyQueries };
  };

  const small = measure(5);
  const large = measure(20);
  expect(large.usageQueries).toBe(small.usageQueries);
  expect(large.usageQueries).toBeLessThanOrEqual(10);
  expect(large.busyQueries).toBe(small.busyQueries);
  expect(large.busyQueries).toBeLessThanOrEqual(10);
});

test("EXPLAIN QUERY PLAN uses idx_releases_active and idx_loop_effects_active_created", () => {
  const q = new Queue();
  const { db } = q;
  new LoopEffects(db);
  new Releases(db);
  for (let i = 0; i < 50; i++)
    db.run("INSERT INTO releases VALUES(?,?,?)", [
      "demo",
      `v${i}`,
      JSON.stringify({ state: "done" }),
    ]);
  db.run("INSERT INTO releases VALUES(?,?,?)", [
    "demo",
    "v99",
    JSON.stringify({ state: "creating" }),
  ]);
  db.run("ANALYZE");

  const plan = (sql: string, ...params: (string | number)[]) =>
    db
      .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => row.detail)
      .join("\n");

  const batchedReleasesPlan = plan(
    "SELECT repo,json_extract(data,'$.state') state FROM releases WHERE json_extract(data,'$.state') NOT IN ('done','skipped','failed','blocked') AND json_extract(data,'$.state') IN ('creating','checking','merging','monitoring')",
  );
  expect(batchedReleasesPlan).toContain("idx_releases_active");

  const singleRepoReleasesPlan = plan(
    "SELECT 1 FROM releases WHERE repo=? AND json_extract(data,'$.state') NOT IN ('done','skipped','failed','blocked') AND json_extract(data,'$.state') IN ('creating','checking','merging','monitoring') LIMIT 1",
    "demo",
  );
  expect(singleRepoReleasesPlan).toContain("idx_releases_active");

  const routinesPlan = plan(
    `SELECT id,state,created,kind,subject,json_extract(result,'$.pr') pr,json_extract(result,'$.sha') sha,repo
     FROM loop_effects e WHERE created>? AND state IN ('sent','unknown')
     AND (kind IN ('routine-review','routine-opinion','routine-selection','routine-dependency','routine-scope')
       OR (kind IN ('review','dependency-review','dependency-diagnosis') AND json_extract(result,'$.claim') IS NOT NULL))
     AND (state='unknown' OR json_extract(result,'$.session') IS NOT NULL OR json_extract(result,'$.claim') IS NOT NULL)
     AND json_extract(result,'$.vote') IS NULL AND json_extract(result,'$.decision') IS NULL
     AND json_extract(result,'$.empty') IS NULL AND json_extract(result,'$.failed') IS NULL
     AND e.rowid=(SELECT rowid FROM loop_effects WHERE repo=e.repo AND kind=e.kind AND subject=e.subject ORDER BY created DESC,rowid DESC LIMIT 1)
     ORDER BY e.created,e.rowid`,
    Date.now() - 3600000,
  );
  expect(routinesPlan).toContain("idx_loop_effects_active_created");
  expect(routinesPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

test("liveSelection and pcReviewBlocked do not re-query importedBatchState when a repo has no imported batch state", () => {
  const q = new Queue();
  const { db } = q;
  new LoopEffects(db);
  new Releases(db);
  db.run(`
    CREATE TABLE IF NOT EXISTS loop_imports(repo TEXT PRIMARY KEY,workspace TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS project_registry(
      repo TEXT PRIMARY KEY,workspace TEXT NOT NULL,status TEXT NOT NULL,
      last_turn INTEGER DEFAULT 0,tasks INTEGER DEFAULT 0,task_pr INTEGER,
      ci_at INTEGER,ci_pr INTEGER,observed INTEGER DEFAULT 0,lease INTEGER DEFAULT 0,
      flow TEXT,removed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS project_batch_state(repo TEXT NOT NULL,workspace TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(repo,workspace));
    CREATE TABLE IF NOT EXISTS project_selection_idle(repo TEXT NOT NULL,workspace TEXT NOT NULL,since INTEGER NOT NULL,PRIMARY KEY(repo,workspace));
  `);
  const repoWithoutState = "repo-no-batch-state";
  const repoWithState = "repo-with-batch-state";
  db.run("INSERT INTO loop_imports VALUES(?,?)", [repoWithoutState, "ws-none"]);
  db.run("INSERT INTO loop_imports VALUES(?,?)", [repoWithState, "ws-some"]);
  db.run("INSERT INTO project_registry(repo,workspace,status,last_turn) VALUES(?,?,'ready',1)", [
    repoWithoutState,
    "ws-none",
  ]);
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    repoWithState,
    "ws-some",
    JSON.stringify({ turn: [{ pr: 7, sha: "abc" }] }),
  ]);

  const now = Date.now();
  const tables = tableNames(db);

  const executed: string[] = [];
  const origQuery = db.query.bind(db);
  db.query = ((sql: string) => {
    executed.push(sql);
    return origQuery(sql);
  }) as typeof db.query;

  try {
    const state = importedBatchState(db, repoWithoutState, tables);
    expect(state).toBeUndefined();
    expect(executed).toHaveLength(1);

    executed.length = 0;
    expect(liveSelection(db, repoWithoutState, now, state, tables)).toEqual([]);
    expect(executed).toHaveLength(0);

    executed.length = 0;
    expect(liveSelection(db, repoWithoutState, now, undefined)).toEqual([]);
    expect(executed).toHaveLength(0);

    // Omitting the state argument still loads imported batch state by default.
    executed.length = 0;
    expect(liveSelection(db, repoWithState, now)).toEqual([{ pr: 7, sha: "abc" }]);
    expect(executed.some((sql) => sql.includes("project_batch_state"))).toBeTrue();

    // pcReviewBlocked should query single-repo project_batch_state only once and avoid sqlite_master probes after tableNames().
    executed.length = 0;
    expect(pcReviewBlocked(db, repoWithoutState, 12)).toBeFalse();
    const singleRepoBatchQueries = executed.filter(
      (sql) => sql.includes("project_batch_state") && sql.includes("WHERE repo=?"),
    );
    expect(singleRepoBatchQueries).toHaveLength(1);
    const lastTableNamesIdx = executed.findLastIndex((sql) =>
      sql.includes("SELECT name FROM sqlite_master WHERE type='table'"),
    );
    expect(lastTableNamesIdx).toBeGreaterThanOrEqual(0);
    const schemaProbesAfterTableNames = executed
      .slice(lastTableNamesIdx + 1)
      .filter((sql) => sql.includes("sqlite_master"));
    expect(schemaProbesAfterTableNames).toHaveLength(0);
  } finally {
    db.query = origQuery;
  }
});
