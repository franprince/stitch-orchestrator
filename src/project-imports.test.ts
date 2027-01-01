import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Dashboard } from "./dashboard";
import type { API } from "./github";
import { ownRepo, WrongProject } from "./loop-api";
import { LoopApps } from "./loop-apps";
import { pendingChecks } from "./loop-checks";
import { loopFallback, managedProject, type WorkflowBlobCache } from "./managed-ci";
import { GitHubLogin } from "./oauth";
import { managedProjects, requests, runnerRouting } from "./pc-queue";
import { ProjectBatch } from "./project-batch";
import { activeProjectBatch } from "./project-evidence";
import { dispatched, reserveProject, rotateProjects } from "./project-planner";
import { projectMap } from "./project-registry";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { LoopEffects } from "./review/receipts";
import { Worker } from "./worker";
import { bindRole, workerRole } from "./worker-role";

const allow = () => true;
const original = "bookmark-save";
const extra = "garden";
const base = "a".repeat(40);
const workflow = ".github/workflows/stitch-ci.yml";
const template = await Bun.file(new URL("./review/pc/stitch-ci.yml", import.meta.url)).text();

function catalog() {
  const q = new Queue();
  const repos = [original, extra];
  const workspaces = repos.map((repo) => ({
    name: "workspaces/ws-" + repo,
    repositories: [{ url: fullName(repo), config: { baseBranch: "develop" } }],
  }));
  const request = (async (url: string) => {
    const path = new URL(url).pathname.slice("/v2alpha/".length);
    if (path === "workspaces") return Response.json({ workspaces });
    const workspace = workspaces.find((entry) => entry.name === path);
    if (workspace) return Response.json(workspace);
    if (path.endsWith("/insights/generate")) return Response.json({ executionId: "started" });
    if (/\/(goals|insights|tasks)$/.test(path)) return Response.json({});
    throw Error(path);
  }) as typeof fetch;
  const files = new Map(repos.map((repo) => [repo, template]));
  const commitFor = (repo: string) => {
    const content = files.get(repo) ?? "";
    return content === template
      ? base
      : createHash("sha256").update(content).digest("hex").slice(0, 40);
  };
  const denied = new Set<string>();
  const github =
    (repo: string): API =>
    async (path) => {
      if (denied.has(repo)) throw new Error("GitHub unavailable");
      const commit = commitFor(repo);
      if (path === "")
        return {
          full_name: fullName(repo),
          private: true,
          fork: false,
          archived: false,
          disabled: false,
        };
      if (path === "branches/develop") return { name: "develop", commit: { sha: commit } };
      if (path === "actions/workflows?per_page=100")
        return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
      if (path === "contents/" + workflow + "?ref=" + commit)
        return {
          type: "file",
          sha: "b".repeat(40),
          encoding: "base64",
          content: Buffer.from(files.get(repo) ?? "").toString("base64"),
        };
      throw Error(path);
    };
  const worker = new Worker(q);
  const boot = (enabled: string[] = [original], configured = (repo: string) => "ws-" + repo) =>
    new LoopApps(
      q.db,
      enabled,
      configured,
      (repo) => worker.controls.stopped(repo),
      "test",
      request,
      github,
    );
  return { q, boot, workspaces, files, worker, denied };
}

async function select(apps: LoopApps, repo: string) {
  const app = (await apps.list()).find((row) => row.repo === repo);
  expect(app?.status).toBe("available");
  return apps.importSelected([app!.key!], allow);
}

test("the same private managed workflow enables grouping on migration, selection and restart", async () => {
  const { q, boot } = catalog();
  const apps = boot();
  await apps.migrate();
  expect(await select(apps, extra)).toBe("imported");
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBe("b".repeat(40));
  expect(projectMap(q.db)?.get(extra)?.workflow_sha).toBe("b".repeat(40));
  await boot([]).migrate();
  expect(projectMap(q.db)?.get(extra)?.workflow_sha).toBe("b".repeat(40));
});

test("a read-only or removed import has no integration path or planner claim", async () => {
  const { q, boot, workspaces } = catalog();
  const apps = boot();
  await apps.migrate();
  workspaces[0].repositories[0].config.baseBranch = "main";
  await apps.migrate();
  expect(apps.repos).toContain(original);
  expect(projectMap(q.db)?.get(original)).toBeUndefined();
  expect(reserveProject(q.db, original, "loop", 4)).toBeUndefined();
  expect(apps.removeSelected([original], allow)).toBe("removed");
  await boot().migrate();
  expect(projectMap(q.db)?.get(original)).toBeUndefined();
  expect(reserveProject(q.db, original, "loop", 4)).toBeUndefined();
});

test("a reassigned workspace stays blocked until its missing import is explicitly removed", async () => {
  const { q, boot, workspaces } = catalog();
  const apps = boot();
  await apps.migrate();
  const key = (await apps.list()).find((row) => row.repo === extra)!.key!;
  workspaces.shift();
  workspaces[0].name = "workspaces/ws-" + original;
  await apps.migrate();
  expect(apps.writable(original)).toBeFalse();
  expect(await apps.list()).toContainEqual({
    repo: original,
    branch: "",
    status: "added",
    conflict: true,
  });
  expect((await apps.list()).find((row) => row.repo === extra)?.status).toBe("ambiguous");
  expect(await apps.importSelected([key], allow)).toBe("stale");
  expect(apps.removeSelected([original], allow)).toBe("removed");
  expect(await select(apps, extra)).toBe("imported");
  expect(projectMap(q.db)?.get(original)).toBeUndefined();
});

test("an explicit reimport keeps the project paused across the panel, worker and PC until resumed", async () => {
  const { q, boot, worker } = catalog();
  const apps = boot();
  await apps.migrate();
  const panel = new Dashboard(
    worker,
    new Releases(q.db),
    apps.repos,
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [...apps.projects.keys()],
  );
  panel.loopApps = apps;
  const change = (action: string) =>
    panel.changeWorker(
      new URLSearchParams({
        action,
        scope: original,
        revision: String(worker.controls.read().revision),
      }),
    );
  expect(change("stop")).toBe("stop");
  expect(apps.removeSelected([original], allow)).toBe("removed");
  expect(await select(apps, original)).toBe("imported");
  expect(panel.scopes).toContain(original);
  expect(worker.controls.stopped(original)).toBeTrue();
  expect(managedProjects(q.db, [original])).toEqual([]);
  expect(reserveProject(q.db, original, "loop", 4)).toBeUndefined();
  expect(change("start")).toBe("start");
  expect(managedProjects(q.db, [])).toEqual([original]);
  expect(reserveProject(q.db, original, "loop", 4)).toBeFunction();
});

test("the panel and PC route by verified workflow and per-project preference, never the repository name", async () => {
  const { q, boot, files, worker } = catalog();
  files.set(original, template + "# unreviewed\n");
  const apps = boot();
  await apps.migrate();
  await select(apps, extra);
  const panel = new Dashboard(
    worker,
    new Releases(q.db),
    apps.repos,
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [...apps.projects.keys()],
  );
  panel.loopApps = apps;
  const choices = () =>
    panel
      .snapshot("test")
      .projectSettings.filter((entry) => entry.directPC)
      .map((entry) => entry.repo);
  const save = (repo: string) =>
    panel.changeWorker(
      new URLSearchParams({
        action: "project",
        repo,
        ci: "pc",
        batchLimit: "",
        reviewer: "codex",
        claudeLimit: "",
        revision: String(worker.controls.read().revision),
      }),
    );
  expect(choices()).toEqual([extra]);
  expect(save(original)).toBe("invalid");
  expect(save(extra)).toBe("project");
  expect(runnerRouting(q.db, [])).toMatchObject({
    billingRouting: [fullName(extra)],
    pcOnly: [fullName(extra)],
  });
  files.set(extra, "name: Stitch verify");
  files.set(original, template);
  await apps.migrate();
  expect(choices()).toEqual([original]);
  expect(panel.snapshot("test").projectSettings.find((row) => row.repo === extra)?.ci).toBe("auto");
  expect(runnerRouting(q.db, [])).toMatchObject({
    billingRouting: [fullName(original)],
    pcOnly: [],
  });
  expect(projectMap(q.db)?.get(extra)?.workflow_sha).toBeNull();
});

test("removal revokes PC dispatch and retains only the instruction to clear a prior direct route", async () => {
  const { q, boot } = catalog();
  const apps = boot([]);
  await apps.migrate();
  await select(apps, extra);
  expect(apps.removeSelected([extra], allow)).toBe("removed");
  expect(runnerRouting(q.db, [extra])).toEqual({
    billingManaged: [fullName(extra)],
    billingRouting: [],
    pcOnly: [],
  });
});

test("overlapping catalog submissions cannot partially import or overwrite an existing selection", async () => {
  const { q, boot } = catalog();
  const first = boot([]);
  await first.migrate();
  const other = boot([]);
  const keys = (await first.list()).flatMap((entry) => (entry.key ? [entry.key] : []));
  const results = await Promise.all([
    first.importSelected(keys, allow),
    other.importSelected(keys, allow),
  ]);
  expect(results.sort()).toEqual(["imported", "stale"]);
  expect(managedProjects(q.db, []).sort()).toEqual([original, extra].sort());
});

test("removing the orchestrator revokes a previous board and self-discovery cannot restore access", async () => {
  const { boot, workspaces } = catalog();
  workspaces.push({
    name: "workspaces/ws-" + ownRepo,
    repositories: [{ url: fullName(ownRepo), config: { baseBranch: "develop" } }],
  });
  const apps = boot([]);
  await apps.migrate();
  const board = await apps.api.read(ownRepo);
  expect(apps.removeSelected([ownRepo], allow)).toBe("removed");
  await expect(apps.api.generate(ownRepo, board, "goal")).rejects.toBeInstanceOf(WrongProject);
  await expect(apps.api.read(ownRepo)).rejects.toBeInstanceOf(WrongProject);
});

test("an enabled project without a workspace override uses the same unique discovery as the orchestrator", async () => {
  const { q, boot } = catalog();
  const apps = boot([extra], () => "");
  await apps.migrate();
  expect(apps.repos).toEqual([extra]);
  expect([...apps.projects.keys()]).toEqual([extra]);
  expect(apps.workspaceFor(extra)).toBe("ws-garden");
  expect(projectMap(q.db)?.get(extra)?.workflow_sha).toBe("b".repeat(40));
  expect(apps.removeSelected([extra], allow)).toBe("removed");
  await boot([extra]).migrate();
  expect(projectMap(q.db)?.get(extra)).toBeUndefined();
});

test("losing GitHub access pauses dispatch only for that import until it can be verified again", async () => {
  const { q, boot, denied } = catalog();
  const apps = boot();
  await apps.migrate();
  await select(apps, extra);
  denied.add(original);
  await apps.migrate();
  expect(apps.repos).toContain(original);
  expect(apps.writable(original)).toBeFalse();
  expect((await apps.api.read(original)).readOnly).toBeTrue();
  expect((await apps.list()).find(({ repo }) => repo === original)).toMatchObject({
    status: "added",
    readOnly: true,
  });
  expect(managedProjects(q.db, [])).toEqual([extra]);
  expect(reserveProject(q.db, original, "loop", 4)).toBeUndefined();
  expect(runnerRouting(q.db, []).billingRouting).toEqual([fullName(extra)]);
  denied.clear();
  await apps.migrate();
  expect(apps.writable(original)).toBeTrue();
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBe("b".repeat(40));
});

test("a refresh in flight cannot reclaim the workspace of a removed registration", async () => {
  const { boot } = catalog();
  const apps = boot();
  await apps.migrate();
  const refresh = boot().migrate();
  expect(apps.removeSelected([original], allow)).toBe("removed");
  await refresh;
  expect(await select(apps, original)).toBe("imported");
});

test("an interrupted combined PR keeps ownership if its workflow changes during restart", async () => {
  const { q, boot, files } = catalog();
  const apps = boot([extra]);
  await apps.migrate();
  const group = new ProjectBatch(
    q.db,
    new LoopEffects(q.db),
    extra,
    apps.workspaceFor(extra),
    4,
    allow,
    () => async () => {
      throw Error("offline");
    },
    undefined,
    Date.now(),
  );
  const heads = new Map([
    [1, "1".repeat(40)],
    [2, "2".repeat(40)],
  ]);
  for (const [pr, head_sha] of heads) {
    group.offer({
      item: { pr, head_sha, branch: "stitch/source-" + pr, paths: ["src/" + pr + ".ts"], lines: 1 },
      base,
      check: async () => true,
    });
  }
  await expect(group.advance(heads)).rejects.toThrow("offline");
  files.set(extra, "name: unsupported");
  await boot([]).migrate();
  expect(projectMap(q.db)?.get(extra)?.workflow_sha).toBeNull();
  expect(activeProjectBatch(q.db, extra)?.members).toHaveLength(2);
  expect(runnerRouting(q.db, []).billingRouting).toEqual([]);
});

test("a queued direct job loses its dispatch permission when its workflow changes", async () => {
  const { q, boot, files } = catalog();
  const apps = boot([extra]);
  await apps.migrate();
  loopFallback(q.db, extra, 7, "stitch/source", "b".repeat(40), base).save({
    run: 42,
    attempt: 1,
    checkIds: [17],
    direct: true,
  });
  expect(requests(q.db, [])).toMatchObject([{ repo: fullName(extra), direct: true }]);
  files.set(extra, template + "# altered");
  await apps.migrate();
  expect(requests(q.db, [])).toEqual([]);
});

test("reimport does not resume old PC requests or check acknowledgements", async () => {
  const { q, boot } = catalog();
  const apps = boot([extra]);
  await apps.migrate();
  const fallback = loopFallback(q.db, extra, 7, "stitch/source", "b".repeat(40), base);
  fallback.save({ run: 42, attempt: 1, checkIds: [17], direct: true });
  fallback.confirm({ refresh: 42 });
  expect(pendingChecks(q.db, apps.repos)).toHaveLength(1);
  expect(apps.removeSelected([extra], allow)).toBe("removed");
  expect(await select(apps, extra)).toBe("imported");
  expect(requests(q.db, [])).toEqual([]);
  expect(pendingChecks(q.db, apps.repos)).toEqual([]);
});

test("the planner shares one slot across migration and import, preserving the next turn after restart", async () => {
  const { q, boot } = catalog();
  const apps = boot();
  await apps.migrate();
  await select(apps, extra);
  const finish = reserveProject(q.db, original, "loop", 1)!;
  expect(reserveProject(q.db, extra, "loop", 1)).toBeUndefined();
  dispatched(q.db, original);
  finish();
  await boot([]).migrate();
  expect(rotateProjects(q.db, [{ repo: original }, { repo: extra }])[0].repo).toBe(extra);
  const release = reserveProject(q.db, extra, "loop", 1)!;
  expect(reserveProject(q.db, original, "loop", 1)).toBeUndefined();
  release();
});

test("policy and feedback writers must still have a verified and unpaused workspace", async () => {
  const { boot, denied } = catalog();
  const apps = boot();
  await apps.migrate();
  const ws = apps.workspaceFor(original);
  expect(await apps.verifyWritable(original, ws)).toBeTrue();
  denied.add(original);
  await apps.migrate();
  expect(await apps.verifyWritable(original, ws)).toBeFalse();
  denied.clear();
  await apps.migrate();
  expect(await apps.verifyWritable(original, "different")).toBeFalse();
  const inFlight = apps.verifyWritable(original, ws);
  apps.removeSelected([original], allow);
  expect(await inFlight).toBeFalse();
});

test("a project paused before migration is visible and resumable without permitting a dispatch", async () => {
  const { q, worker, boot } = catalog();
  const change = (action: string, scopes: string[]) =>
    worker.controls.change(
      new URLSearchParams({
        action,
        scope: extra,
        revision: String(worker.controls.read().revision),
      }),
      scopes,
    );
  expect(change("stop", [extra])).toBe("stop");
  const apps = boot([extra]);
  await apps.migrate();
  expect(apps.repos).toContain(extra);
  expect(await apps.verifyWritable(extra, apps.workspaceFor(extra))).toBeFalse();
  expect(managedProjects(q.db, [extra])).toEqual([]);
  expect(reserveProject(q.db, extra, "loop", 1)).toBeUndefined();
  expect(change("start", apps.repos)).toBe("start");
  expect(managedProjects(q.db, [])).toEqual([extra]);
});

test("seeded, manually imported and reimported projects share the same registry and PC eligibility", async () => {
  const { q, boot } = catalog();
  const apps = boot();
  await apps.migrate();
  expect(await select(apps, extra)).toBe("imported");
  for (const restart of [false, true]) {
    const current = restart ? boot([]) : apps;
    if (restart) await current.migrate();
    expect(new Set(managedProjects(q.db, []))).toEqual(new Set([original, extra]));
    expect(new Set(runnerRouting(q.db, []).billingRouting)).toEqual(
      new Set([original, extra].map(fullName)),
    );
    expect(current.removeSelected([original], allow)).toBe("removed");
    expect(await select(current, original)).toBe("imported");
    expect(new Set(managedProjects(q.db, []))).toEqual(new Set([original, extra]));
  }
});

test("every verified project exposes review settings with no remote routine installed", async () => {
  const { q, boot, worker } = catalog();
  const apps = boot();
  await apps.migrate();
  await select(apps, extra);
  const dashboard = new Dashboard(
    worker,
    new Releases(q.db),
    apps.repos,
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [],
  );
  dashboard.loopApps = apps;
  for (const repo of [original, extra]) {
    expect(
      dashboard.changeWorker(
        new URLSearchParams({
          action: "project",
          repo,
          ci: "auto",
          batchLimit: "",
          reviewer: "codex",
          opinion: "codex",
          selection: "codex",
          claudeLimit: "",
          revision: String(worker.controls.read().revision),
        }),
      ),
    ).toBe("project");
  }
  const panel = dashboard.snapshot("test");
  expect(new Set(panel.batchRepos)).toEqual(new Set([original, extra]));
  for (const project of panel.projectSettings) expect(project.routine?.reviewer).toBe("codex");
});

test("the previous registry upgrades without replaying grants or losing turns or in-flight work", async () => {
  const { boot, q } = catalog();
  const apps = boot();
  await apps.migrate();
  await select(apps, extra);
  dispatched(q.db, original);
  const release = reserveProject(q.db, extra, "loop", 1);
  expect(release).toBeFunction();
  q.db.run("ALTER TABLE project_registry RENAME COLUMN workflow_sha TO mode");
  q.db.run("UPDATE project_registry SET mode=CASE repo WHEN ? THEN 'batch' ELSE 'individual' END", [
    original,
  ]);
  const upgraded = boot([]);
  await upgraded.migrate();
  expect(new Set(upgraded.projects.keys())).toEqual(new Set([original, extra]));
  expect(new Set(runnerRouting(q.db, []).billingRouting)).toEqual(
    new Set([original, extra].map(fullName)),
  );
  expect(reserveProject(q.db, original, "loop", 1)).toBeUndefined();
  release?.();
  expect(rotateProjects(q.db, [{ repo: original }, { repo: extra }])[0].repo).toBe(extra);
  expect(!!reserveProject(q.db, original, "loop", 1)).toBeTrue();
});

test("a reassigned workspace cannot transfer its writer or source reservations to another repo", async () => {
  const { q, boot, workspaces } = catalog();
  const apps = boot();
  await apps.migrate();
  const ws = apps.workspaceFor(original);
  const job = new ProjectBatch(
    q.db,
    new LoopEffects(q.db),
    original,
    ws,
    4,
    allow,
    () => async () => {
      throw Error("offline");
    },
  );
  const heads = new Map([
    [1, "1".repeat(40)],
    [2, "2".repeat(40)],
  ]);
  for (const [pr, head_sha] of heads)
    job.offer({
      item: { pr, head_sha, branch: "stitch/source-" + pr, paths: ["src/" + pr + ".ts"], lines: 1 },
      base,
      check: async () => true,
    });
  await expect(job.advance(heads)).rejects.toThrow("offline");
  expect(activeProjectBatch(q.db, original)?.members).toHaveLength(2);
  apps.removeSelected([original], allow);
  workspaces.shift();
  workspaces[0].name = "workspaces/" + ws;
  expect(await select(apps, extra)).toBe("imported");
  expect(activeProjectBatch(q.db, extra)).toBeUndefined();
  expect(
    new ProjectBatch(q.db, new LoopEffects(q.db), extra, ws, 4, allow).integrating,
  ).toBeFalse();
});

test("upgrading twice keeps the live integration and does not replay legacy state", async () => {
  const { q, boot } = catalog();
  const apps = boot();
  await apps.migrate();
  const ws = apps.workspaceFor(original);
  q.db.run("DROP TABLE project_batch_state");
  q.db.run("CREATE TABLE bookmark_groups(workspace TEXT PRIMARY KEY,data TEXT NOT NULL)");
  const active = {
    pr: 189,
    base,
    id: "4".repeat(32),
    created: Date.now(),
    members: [
      { pr: 1, sha: "1".repeat(40) },
      { pr: 2, sha: "2".repeat(40) },
    ],
  };
  q.db.run("INSERT INTO bookmark_groups VALUES(?,?)", [ws, JSON.stringify({ active })]);
  q.db.run("ALTER TABLE project_registry RENAME COLUMN workflow_sha TO mode");
  await boot([]).migrate();
  expect(activeProjectBatch(q.db, original)).toEqual(active);
  expect(
    new ProjectBatch(q.db, new LoopEffects(q.db), original, ws, 4, allow).integrating,
  ).toBeTrue();
  q.db.run("UPDATE project_batch_state SET data='{}'");
  await boot([]).migrate();
  expect(activeProjectBatch(q.db, original)).toBeUndefined();
});

test("saving the Loop repository picker commits a mixed selection once across worker, PC and restart", async () => {
  const { q, boot } = catalog();
  const apps = boot();
  await apps.migrate();
  const key = (await apps.list()).find((a) => a.repo === extra)!.key!;
  const version = apps.selectionVersion()!;
  const snapshots: string[][] = [];
  apps.onChange = () => snapshots.push([...apps.projects.keys()]);
  expect(await apps.selectRepositories({ picks: [key], remove: [original], version }, allow)).toBe(
    "selected",
  );
  expect(snapshots).toEqual([[extra]]);
  expect(managedProjects(q.db, [])).toEqual([extra]);
  expect(await apps.selectRepositories({ picks: [], remove: [extra], version }, allow)).toBe(
    "stale",
  );
  const restart = boot();
  await restart.migrate();
  expect([...restart.projects.keys()]).toEqual([extra]);
  expect(
    await restart.selectRepositories(
      { picks: [], remove: [extra], version: restart.selectionVersion()! },
      allow,
    ),
  ).toBe("selected");
  expect(managedProjects(q.db, [])).toEqual([]);
});

test("the picker keeps all existing imports on changed workspaces, lost authorization or malformed picks", async () => {
  const { boot, workspaces } = catalog();
  const apps = boot();
  await apps.migrate();
  const key = (await apps.list()).find((a) => a.repo === extra)!.key!;
  const change = { picks: [key], remove: [original], version: apps.selectionVersion()! };
  expect(await apps.selectRepositories({ ...change, picks: [key, key] }, allow)).toBe("invalid");
  let allowed = true;
  expect(
    await apps.selectRepositories(change, () => {
      const ok = allowed;
      allowed = false;
      return ok;
    }),
  ).toBe("stale");
  workspaces[1].repositories[0].config.baseBranch = "main";
  expect(await apps.selectRepositories(change, allow)).toBe("stale");
  expect([...apps.projects.keys()]).toEqual([original]);
});

test("split workers keep exclusive verified imports through discovery, selection and restart", async () => {
  for (const role of ["projects", "maintainer"] as const) {
    const { q, boot, workspaces } = catalog();
    workspaces.push({
      name: "workspaces/ws-" + ownRepo,
      repositories: [{ url: fullName(ownRepo), config: { baseBranch: "develop" } }],
    });
    const seeds = role === "projects" ? [original] : [];
    const before = boot([]);
    const rejected = role === "projects" ? ownRepo : extra;
    const key = (await before.list()).find((p) => p.repo === rejected)?.key;
    bindRole(q.db, role, seeds);
    const apps = boot(seeds);
    await apps.migrate();
    expect(apps.repos).toEqual(role === "projects" ? [original] : [ownRepo]);
    expect((await apps.list()).map((p) => p.repo)).not.toContain(rejected);
    if (key) expect(await apps.importSelected([key], allow)).toBe("stale");
    const again = boot([]);
    await again.migrate();
    expect([...again.projects.keys()]).toEqual(apps.repos);
    expect(again.writable(rejected)).toBe(false);
    expect(() => bindRole(q.db, "combined", [])).toThrow("volume");
    expect(() => bindRole(q.db, role === "projects" ? "maintainer" : "projects", [])).toThrow(
      "volume",
    );
  }
});

test("splitting requires explicit removal of old imports and rejects mixed permissions", async () => {
  const { q, boot } = catalog();
  const apps = boot();
  await apps.migrate();
  expect(() => bindRole(q.db, "projects", [])).toThrow("out-of-role");
  expect(apps.removeSelected([ownRepo], allow)).toBe("removed");
  expect(() => bindRole(q.db, "maintainer", [original])).toThrow("out-of-role");
  bindRole(q.db, "projects", [original]);
  expect(() => workerRole("project")).toThrow();
  expect(workerRole()).toBe("combined");
});

test("project resolution overlaps Stitch workspaceBranch and independent GitHub metadata reads in wave 1", async () => {
  const q = new Queue();
  const worker = new Worker(q);
  const workspaces = [
    {
      name: "workspaces/ws-" + original,
      repositories: [{ url: fullName(original), config: { baseBranch: "develop" } }],
    },
  ];
  const wave1 = new Set<string>();
  const gates: Array<() => void> = [];
  const waitWave1 = (label: string) =>
    new Promise<void>((resolve) => {
      wave1.add(label);
      gates.push(resolve);
      if (wave1.size === 4) {
        while (gates.length) gates.shift()?.();
      }
    });

  const request = (async (url: string) => {
    const path = new URL(url).pathname.slice("/v2alpha/".length);
    if (path === "workspaces") return Response.json({ workspaces });
    if (path === "workspaces/ws-" + original) {
      await waitWave1("stitch:workspaceBranch");
      return Response.json(workspaces[0]);
    }
    throw Error(path);
  }) as typeof fetch;

  const github =
    (repo: string): API =>
    async (path) => {
      if (path === "") {
        await waitWave1("github:repo");
        return {
          full_name: fullName(repo),
          private: true,
          fork: false,
          archived: false,
          disabled: false,
        };
      }
      if (path === "actions/workflows?per_page=100") {
        await waitWave1("github:workflows");
        return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
      }
      if (path === "branches/develop") {
        await waitWave1("github:develop");
        return { name: "develop", commit: { sha: base } };
      }
      if (path === "contents/" + workflow + "?ref=" + base) {
        return {
          type: "file",
          sha: "b".repeat(40),
          encoding: "base64",
          content: Buffer.from(template).toString("base64"),
        };
      }
      throw Error(path);
    };

  const apps = new LoopApps(
    q.db,
    [original],
    (repo) => "ws-" + repo,
    (repo) => worker.controls.stopped(repo),
    "test",
    request,
    github,
  );
  await apps.migrate();
  expect(wave1).toEqual(
    new Set(["stitch:workspaceBranch", "github:repo", "github:workflows", "github:develop"]),
  );
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBe("b".repeat(40));
});

test("commit-SHA workflow blob cache hits on unchanged commits, misses on new commits, and retries after transient errors", async () => {
  const q = new Queue();
  const worker = new Worker(q);
  const workspaces = [
    {
      name: "workspaces/ws-" + original,
      repositories: [{ url: fullName(original), config: { baseBranch: "develop" } }],
    },
  ];
  let currentSha = base;
  let currentContent = template;
  let failBlobOnce = false;
  let blobFetches = 0;

  const request = (async (url: string) => {
    const path = new URL(url).pathname.slice("/v2alpha/".length);
    if (path === "workspaces") return Response.json({ workspaces });
    if (path === "workspaces/ws-" + original) return Response.json(workspaces[0]);
    throw Error(path);
  }) as typeof fetch;

  const github =
    (repo: string): API =>
    async (path) => {
      if (path === "")
        return {
          full_name: fullName(repo),
          private: true,
          fork: false,
          archived: false,
          disabled: false,
        };
      if (path === "actions/workflows?per_page=100")
        return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
      if (path === "branches/develop") return { name: "develop", commit: { sha: currentSha } };
      if (path === "contents/" + workflow + "?ref=" + currentSha) {
        blobFetches++;
        if (failBlobOnce) {
          failBlobOnce = false;
          throw new Error("transient GitHub 502");
        }
        return {
          type: "file",
          sha: currentSha === base ? "b".repeat(40) : "c".repeat(40),
          encoding: "base64",
          content: Buffer.from(currentContent).toString("base64"),
        };
      }
      throw Error(path);
    };

  const apps = new LoopApps(
    q.db,
    [original],
    (repo) => "ws-" + repo,
    (repo) => worker.controls.stopped(repo),
    "test",
    request,
    github,
  );

  // First migrate: cold fetch
  await apps.migrate();
  expect(blobFetches).toBe(1);
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBe("b".repeat(40));

  // Second migrate on same commit SHA: cache hit, no blob fetch
  await apps.migrate();
  expect(blobFetches).toBe(1);
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBe("b".repeat(40));

  // Advance commit SHA with a transient blob failure: not cached, falls back to readonly
  currentSha = "1".repeat(40);
  failBlobOnce = true;
  await apps.migrate();
  expect(blobFetches).toBe(2);
  expect(apps.writable(original)).toBeFalse();

  // Next migrate on the same commit SHA retries and succeeds
  await apps.migrate();
  expect(blobFetches).toBe(3);
  expect(apps.writable(original)).toBeTrue();
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBe("c".repeat(40));

  // Subsequent migrate on that commit SHA hits cache
  await apps.migrate();
  expect(blobFetches).toBe(3);

  // Advance to a commit with unreviewed workflow content: cache miss, returns no workflow_sha
  currentSha = "2".repeat(40);
  currentContent = template + "# altered\n";
  await apps.migrate();
  expect(blobFetches).toBe(4);
  expect(projectMap(q.db)?.get(original)?.workflow_sha).toBeNull();

  // Repeated migrate on the same unreviewed commit SHA hits cache (caches undefined)
  await apps.migrate();
  expect(blobFetches).toBe(4);
});

test("managedProject short-circuits public or missing-workflow repos and enforces bounded 256-entry cache", async () => {
  const publicApi: API = async (path) => {
    if (path === "")
      return {
        full_name: fullName(original),
        private: false,
        fork: false,
        archived: false,
        disabled: false,
      };
    throw new Error("should be ignored for public repo: " + path);
  };
  expect(await managedProject(publicApi, original)).toBeUndefined();

  const missingWorkflowApi: API = async (path) => {
    if (path === "")
      return {
        full_name: fullName(original),
        private: true,
        fork: false,
        archived: false,
        disabled: false,
      };
    if (path === "actions/workflows?per_page=100") return { total_count: 0, workflows: [] };
    throw new Error("should be ignored when workflow missing: " + path);
  };
  expect(await managedProject(missingWorkflowApi, original)).toBeUndefined();

  // Verify bounded 256-entry eviction
  const cache: WorkflowBlobCache = new Map();
  let sha = "";
  let blobReads = 0;
  const api: API = async (path) => {
    if (path === "")
      return {
        full_name: fullName(original),
        private: true,
        fork: false,
        archived: false,
        disabled: false,
      };
    if (path === "actions/workflows?per_page=100")
      return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
    if (path === "branches/develop") return { name: "develop", commit: { sha } };
    if (path === "contents/" + workflow + "?ref=" + sha) {
      blobReads++;
      return {
        type: "file",
        sha: "b".repeat(40),
        encoding: "base64",
        content: Buffer.from(template).toString("base64"),
      };
    }
    throw Error(path);
  };

  for (let i = 0; i < 257; i++) {
    sha = i.toString(16).padStart(40, "0");
    await managedProject(api, original, cache);
  }
  expect(cache.size).toBe(256);
  expect(blobReads).toBe(257);

  // Entry 0 was evicted, so re-reading it misses cache
  sha = (0).toString(16).padStart(40, "0");
  await managedProject(api, original, cache);
  expect(blobReads).toBe(258);
  expect(cache.size).toBe(256);
});

test("workspaceBranch errors or mismatches absorb parallel managedProject rejections cleanly", async () => {
  const q = new Queue();
  const worker = new Worker(q);
  const workspaces = [
    {
      name: "workspaces/ws-" + original,
      repositories: [{ url: fullName(original), config: { baseBranch: "develop" } }],
    },
    {
      name: "workspaces/ws-" + extra,
      repositories: [{ url: fullName(extra), config: { baseBranch: "develop" } }],
    },
  ];
  let extraBranchResponse: "mismatch" | "wrong-project" = "mismatch";
  let githubCalls = 0;

  const request = (async (url: string) => {
    const path = new URL(url).pathname.slice("/v2alpha/".length);
    if (path === "workspaces") return Response.json({ workspaces });
    if (path === "workspaces/ws-" + original) return Response.json(workspaces[0]);
    if (path === "workspaces/ws-" + extra) {
      if (extraBranchResponse === "mismatch") {
        return Response.json({
          name: "workspaces/ws-" + extra,
          repositories: [{ url: fullName(extra), config: { baseBranch: "main" } }],
        });
      }
      return Response.json({
        name: "workspaces/ws-" + extra,
        repositories: [{ url: fullName(original), config: { baseBranch: "develop" } }],
      });
    }
    throw Error(path);
  }) as typeof fetch;

  const github =
    (repo: string): API =>
    async (path) => {
      if (repo === extra) {
        githubCalls++;
        throw new Error("GitHub 500 during parallel resolve");
      }
      if (path === "")
        return {
          full_name: fullName(repo),
          private: true,
          fork: false,
          archived: false,
          disabled: false,
        };
      if (path === "actions/workflows?per_page=100")
        return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
      if (path === "branches/develop") return { name: "develop", commit: { sha: base } };
      if (path === "contents/" + workflow + "?ref=" + base)
        return {
          type: "file",
          sha: "b".repeat(40),
          encoding: "base64",
          content: Buffer.from(template).toString("base64"),
        };
      throw Error(path);
    };

  const apps = new LoopApps(
    q.db,
    [original],
    (repo) => "ws-" + repo,
    (repo) => worker.controls.stopped(repo),
    "test",
    request,
    github,
  );
  await apps.migrate();
  const key = (await apps.list()).find((a) => a.repo === extra)!.key!;

  // Case 1: workspaceBranch returns mismatched branch while managedProject rejects
  extraBranchResponse = "mismatch";
  githubCalls = 0;
  expect(await apps.importSelected([key], allow)).toBe("stale");
  expect(githubCalls).toBeGreaterThan(0);
  expect([...apps.projects.keys()]).toEqual([original]);

  // Case 2: workspaceBranch rejects with WrongProject while managedProject rejects
  extraBranchResponse = "wrong-project";
  githubCalls = 0;
  expect(await apps.importSelected([key], allow)).toBe("stale");
  expect(githubCalls).toBeGreaterThan(0);
  expect([...apps.projects.keys()]).toEqual([original]);
});

test("incomplete workflow blob responses are not cached and recover on a subsequent valid response for the same SHA", async () => {
  const validSha = "b".repeat(40);
  const validContent = Buffer.from(template).toString("base64");
  const incompleteResponses: unknown[] = [
    null,
    {},
    { type: "file", sha: validSha, encoding: "base64" },
    { type: "file", sha: validSha, encoding: "base64", content: "" },
    { type: "file", sha: validSha, content: validContent },
    { type: "file", sha: validSha, encoding: "none", content: validContent },
    { type: "file", encoding: "base64", content: validContent },
    { type: "dir", sha: validSha, encoding: "base64", content: validContent },
  ];

  for (const [index, incomplete] of incompleteResponses.entries()) {
    const cache: WorkflowBlobCache = new Map();
    const commitSha = (index + 1).toString(16).padStart(40, "0");
    let blobReads = 0;
    const api: API = async (path) => {
      if (path === "")
        return {
          full_name: fullName(original),
          private: true,
          fork: false,
          archived: false,
          disabled: false,
        };
      if (path === "actions/workflows?per_page=100")
        return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
      if (path === "branches/develop") return { name: "develop", commit: { sha: commitSha } };
      if (path === "contents/" + workflow + "?ref=" + commitSha) {
        blobReads++;
        if (blobReads === 1) return incomplete;
        return {
          type: "file",
          sha: validSha,
          encoding: "base64",
          content: validContent,
        };
      }
      throw Error(path);
    };

    // First call gets an incomplete blob response: returns undefined and must not cache it
    expect(await managedProject(api, original, cache)).toBeUndefined();
    expect(blobReads).toBe(1);
    expect(cache.size).toBe(0);

    // Second call for the same SHA retries and recovers when a valid blob is returned
    expect(await managedProject(api, original, cache)).toEqual({ sha: validSha, direct: true });
    expect(blobReads).toBe(2);
    expect(cache.size).toBe(1);

    // Third call for the same SHA hits the cache populated by the validated response
    expect(await managedProject(api, original, cache)).toEqual({ sha: validSha, direct: true });
    expect(blobReads).toBe(2);
  }
});
