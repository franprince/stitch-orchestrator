import { expect, test } from "bun:test";
import { BookmarkGroup } from "./bookmark-group";
import { Dashboard } from "./dashboard";
import type { API } from "./github";
import { ownRepo, WrongProject } from "./loop-api";
import { LoopApps } from "./loop-apps";
import { pendingChecks } from "./loop-checks";
import { LoopEffects } from "./loop-effects";
import { loopFallback } from "./managed-ci";
import { GitHubLogin } from "./oauth";
import { managedProjects, requests, runnerRouting } from "./pc-queue";
import { dispatched, reserveProject, rotateProjects } from "./project-planner";
import { integration } from "./project-registry";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { Worker } from "./worker";

const allow = () => true;
const original = "bookmark-save";
const extra = "garden";
const base = "a".repeat(40);
const workflow = ".github/workflows/stitch-ci.yml";
const template = await Bun.file(new URL("../tools/pc-ci/stitch-ci.yml", import.meta.url)).text();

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
  const denied = new Set<string>();
  const github =
    (repo: string): API =>
    async (path) => {
      if (denied.has(repo)) throw new Error("GitHub unavailable");
      if (path === "")
        return {
          full_name: fullName(repo),
          private: true,
          fork: false,
          archived: false,
          disabled: false,
        };
      if (path === "branches/develop") return { name: "develop", commit: { sha: base } };
      if (path === "actions/workflows?per_page=100")
        return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
      if (path === "contents/" + workflow + "?ref=" + base)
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
  await apps.migrate([]);
  expect(await select(apps, extra)).toBe("imported");
  expect(integration(q.db, original)).toBe("group");
  expect(integration(q.db, extra)).toBe("group");
  await boot([]).migrate([]);
  expect(integration(q.db, extra)).toBe("group");
});

test("a read-only or removed import has no integration path or planner claim", async () => {
  const { q, boot, workspaces } = catalog();
  const apps = boot();
  await apps.migrate([]);
  workspaces[0].repositories[0].config.baseBranch = "main";
  await apps.migrate([]);
  expect(apps.repos).toContain(original);
  expect(integration(q.db, original)).toBeUndefined();
  expect(reserveProject(q.db, original, "loop", 4)).toBeUndefined();
  expect(apps.removeSelected([original], allow)).toBe("removed");
  await boot().migrate([]);
  expect(integration(q.db, original)).toBeUndefined();
  expect(reserveProject(q.db, original, "loop", 4)).toBeUndefined();
});

test("a reassigned workspace stays blocked until its missing import is explicitly removed", async () => {
  const { q, boot, workspaces } = catalog();
  const apps = boot();
  await apps.migrate([]);
  const key = (await apps.list()).find((row) => row.repo === extra)!.key!;
  workspaces.shift();
  workspaces[0].name = "workspaces/ws-" + original;
  await apps.migrate([]);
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
  expect(integration(q.db, original)).toBeUndefined();
});

test("an explicit reimport keeps the project paused across the panel, worker and PC until resumed", async () => {
  const { q, boot, worker } = catalog();
  const apps = boot();
  await apps.migrate([]);
  const panel = new Dashboard(
    worker,
    new Releases(q.db),
    apps.repos,
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    apps.native,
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
  await apps.migrate([]);
  await select(apps, extra);
  const panel = new Dashboard(
    worker,
    new Releases(q.db),
    apps.repos,
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    apps.native,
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
  await apps.migrate([]);
  expect(choices()).toEqual([original]);
  expect(panel.snapshot("test").projectSettings.find((row) => row.repo === extra)?.ci).toBe("auto");
  expect(runnerRouting(q.db, [])).toMatchObject({
    billingRouting: [fullName(original)],
    pcOnly: [],
  });
  expect(integration(q.db, extra)).toBe("individual");
});

test("removal revokes PC dispatch and retains only the instruction to clear a prior direct route", async () => {
  const { q, boot } = catalog();
  const apps = boot([]);
  await apps.migrate([]);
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
  await first.migrate([]);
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
  await apps.migrate([]);
  const board = await apps.api.read(ownRepo);
  expect(apps.removeSelected([ownRepo], allow)).toBe("removed");
  await expect(apps.api.generate(ownRepo, board, "goal")).rejects.toBeInstanceOf(WrongProject);
  await expect(apps.api.read(ownRepo)).rejects.toBeInstanceOf(WrongProject);
});

test("an enabled project without a workspace override uses the same unique discovery as the orchestrator", async () => {
  const { q, boot } = catalog();
  const apps = boot([extra], () => "");
  await apps.migrate([extra]);
  expect(apps.repos).toEqual([extra]);
  expect(apps.native).toEqual([extra]);
  expect(apps.workspaceFor(extra)).toBe("ws-garden");
  expect(integration(q.db, extra)).toBe("batch");
  expect(apps.removeSelected([extra], allow)).toBe("removed");
  await boot([extra]).migrate([extra]);
  expect(integration(q.db, extra)).toBeUndefined();
});

test("losing GitHub access pauses dispatch only for that import until it can be verified again", async () => {
  const { q, boot, denied } = catalog();
  const apps = boot();
  await apps.migrate([]);
  await select(apps, extra);
  denied.add(original);
  await apps.migrate([]);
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
  await apps.migrate([]);
  expect(apps.writable(original)).toBeTrue();
  expect(integration(q.db, original)).toBe("group");
});

test("a refresh in flight cannot reclaim the workspace of a removed registration", async () => {
  const { boot } = catalog();
  const apps = boot();
  await apps.migrate([]);
  const refresh = boot().migrate([]);
  expect(apps.removeSelected([original], allow)).toBe("removed");
  await refresh;
  expect(await select(apps, original)).toBe("imported");
});

test("an interrupted combined PR keeps ownership if its workflow changes during restart", async () => {
  const { q, boot, files } = catalog();
  const apps = boot([extra]);
  await apps.migrate([]);
  const group = new BookmarkGroup(
    q.db,
    new LoopEffects(q.db),
    apps.workspaceFor(extra),
    4,
    allow,
    () => async () => {
      throw Error("offline");
    },
    undefined,
    Date.now(),
    extra,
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
  await boot([]).migrate([]);
  expect(integration(q.db, extra)).toBe("group");
  expect(runnerRouting(q.db, []).billingRouting).toEqual([]);
});

test("a queued direct job loses its dispatch permission when its workflow changes", async () => {
  const { q, boot, files } = catalog();
  const apps = boot([extra]);
  await apps.migrate([]);
  loopFallback(q.db, extra, 7, "stitch/source", "b".repeat(40), base).save({
    run: 42,
    attempt: 1,
    checkIds: [17],
    direct: true,
  });
  expect(requests(q.db, [])).toMatchObject([{ repo: fullName(extra), direct: true }]);
  files.set(extra, template + "# altered");
  await apps.migrate([]);
  expect(requests(q.db, [])).toEqual([]);
});

test("reimport does not resume old PC requests or check acknowledgements", async () => {
  const { q, boot } = catalog();
  const apps = boot([extra]);
  await apps.migrate([]);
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
  await apps.migrate([]);
  await select(apps, extra);
  const finish = reserveProject(q.db, original, "loop", 1)!;
  expect(reserveProject(q.db, extra, "loop", 1)).toBeUndefined();
  dispatched(q.db, original);
  finish();
  await boot([]).migrate([]);
  expect(rotateProjects(q.db, [{ repo: original }, { repo: extra }])[0].repo).toBe(extra);
  const release = reserveProject(q.db, extra, "loop", 1)!;
  expect(reserveProject(q.db, original, "loop", 1)).toBeUndefined();
  release();
});

test("policy and feedback writers must still have a verified and unpaused workspace", async () => {
  const { boot, denied } = catalog();
  const apps = boot();
  await apps.migrate([]);
  const ws = apps.workspaceFor(original);
  expect(await apps.verifyWritable(original, ws)).toBeTrue();
  denied.add(original);
  await apps.migrate([]);
  expect(await apps.verifyWritable(original, ws)).toBeFalse();
  denied.clear();
  await apps.migrate([]);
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
  await apps.migrate([]);
  expect(apps.repos).toContain(extra);
  expect(await apps.verifyWritable(extra, apps.workspaceFor(extra))).toBeFalse();
  expect(managedProjects(q.db, [extra])).toEqual([]);
  expect(reserveProject(q.db, extra, "loop", 1)).toBeUndefined();
  expect(change("start", apps.repos)).toBe("start");
  expect(managedProjects(q.db, [])).toEqual([extra]);
});
