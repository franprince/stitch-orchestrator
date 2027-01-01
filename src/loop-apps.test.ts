import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { ownRepo, StitchLoops, WrongProject } from "./loop-api";
import { LoopApps } from "./loop-apps";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { Worker } from "./worker";

const ws = (name: string, repo: string, baseBranch = "develop") => ({
  name: "workspaces/" + name,
  repositories: [{ url: "https://github.com/franprince/" + repo, config: { baseBranch } }],
});
const bookmark = "bookmark-save";
const allow = () => true;
const endpoint = "https://stitch.franprince.dev/dashboard/loops/apps";

function fixture() {
  const q = new Queue();
  const enabled = ["brave-video-downloader"];
  const config = new Map([[enabled[0], "plugin"]]);
  const paused = new Set<string>();
  const apps = [
    ws("self", ownRepo),
    ws("plugin", "video-downloader-plugin"),
    ws("first", bookmark, ""),
    ws("second", "second-app"),
    ws("third", "third-app", "main"),
  ];
  const calls: string[] = [];
  const starts: string[] = [];
  const insight = { name: "i", title: "Improve", state: "ACTIVE", goals: ["g"] };
  const assessment = {
    name: "a",
    title: "Fix",
    insights: ["i"],
    comparisonData: { axes: [{ risk: { level: "LOW" } }] },
  };
  const hooks = { detail: (w: (typeof apps)[number]) => w };
  const request = (async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    expect(url.origin).toBe("https://jules.googleapis.com");

    expect(init.redirect).toBe("error");
    const path = url.pathname.replace("/v2alpha/", "");
    calls.push(path);
    if (init.method === "POST" && path.endsWith("/tasks")) {
      starts.push(path);
      return Response.json({
        name: "t",
        assessment: "a",
        insights: ["i"],
        goals: ["g"],
        state: "QUEUED",
      });
    }
    expect(init.method).toBe("GET");
    if (path.endsWith("/goals/g")) return Response.json({ name: "g", title: "Goal" });
    if (path.endsWith("/insights/i")) return Response.json(insight);
    if (path.endsWith("/assessments/a")) return Response.json(assessment);
    if (path === "workspaces")
      return Response.json(
        url.searchParams.get("pageToken") === "two"
          ? { workspaces: apps.slice(2) }
          : { workspaces: apps.slice(0, 2), nextPageToken: "two" },
      );
    const app = apps.find((w) => w.name === path);
    if (app) return Response.json(hooks.detail(app));
    const key = path.split("/").at(-1);
    if (key === "goals") return Response.json({ goals: [{ name: "g", title: "Goal" }] });
    if (key === "insights")
      return Response.json({
        insights: [insight],
      });
    if (key === "assessments") return Response.json({ assessments: [assessment] });
    if (key === "tasks") return Response.json({ tasks: [] });
    throw Error(path);
  }) as unknown as typeof fetch;
  const boot = () => {
    const panel = new Dashboard(
      new Worker(q),
      new Releases(q.db),
      enabled,
      [],
      new GitHubLogin({ client: "test", key: "test", owner: "42" }),
      enabled,
    );
    const stopped = (r: string) => paused.has("*") || paused.has(r);
    const registry = new LoopApps(
      q.db,
      enabled,
      (r) => config.get(r) ?? "",
      stopped,
      "test",
      request,
    );
    panel.configured = true;
    const loops = new Loops(
      q.db,
      registry.repos,
      registry.api,
      stopped,
      panel.metrics,
      4,
      undefined,
      {
        repos: registry.repos,
        cycle: {
          google: registry.api,
          writer: (r) => enabled.includes(r),
          env: { OPENAI_API_KEY: "test" },
        },
        env: { OPENAI_API_KEY: "test" },
        request: (async (_url: string) =>
          Response.json({
            model: "gpt-6.3-astra",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({ action: "start", choice: 1, reason: "Cambio útil." }),
                  },
                ],
              },
            ],
          })) as typeof fetch,
      },
    );
    panel.loopApps = registry;
    panel.loops = loops;
    return { registry, panel, loops };
  };
  return { ...boot(), boot, config, paused, apps, calls, hooks, starts, db: q.db, request };
}

test("catalog pages are scoped to supported projects and never replace configured or ambiguous workspaces", async () => {
  const { registry, apps, paused } = fixture();
  apps.push(
    ws("dup", "second-app"),
    ws("bad/path", "bad-name"),
    {
      name: "workspaces/other",
      repositories: [{ url: "other/private", config: { baseBranch: "develop" } }],
    },
    { name: "workspaces/multi", repositories: [...apps[1].repositories, ...apps[2].repositories] },
  );
  paused.add("third-app");
  const rows = await registry.list();
  expect(rows.map((a) => [a.repo, a.status])).toEqual([
    [bookmark, "available"],
    ["brave-video-downloader", "configured"],
    ["second-app", "ambiguous"],
    [ownRepo, "configured"],
    ["third-app", "paused"],
  ]);
  expect(rows.filter((a) => a.key)).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain("workspaces/");
  expect(registry.repos).toEqual(["brave-video-downloader", ownRepo]);
});

test("import persists only the selected apps, reads an unset base safely and leaves batch and release permissions alone", async () => {
  const { registry, boot, config, apps } = fixture();
  const keys = (await registry.list())
    .filter((a) => a.repo === bookmark || a.repo === "second-app")
    .map((a) => a.key!);
  expect(await registry.importSelected(keys, allow)).toBe("imported");
  expect(await registry.importSelected(keys, allow)).toBe("stale");
  const { loops, panel, registry: restored } = boot();
  expect(panel.scopes).toEqual(["brave-video-downloader", ownRepo, bookmark, "second-app"]);
  expect(panel.batchRepos).toEqual(["brave-video-downloader"]);
  expect(panel.publish).toEqual([]);
  await loops.tick();
  expect(loops.canAutomate(bookmark)).toBeFalse();
  const view = loops.view().projects.find((p) => p.repo === bookmark)!;
  expect(view).toMatchObject({ ready: true, readOnly: true, goals: [{ id: "g", title: "Goal" }] });
  expect(
    loops.change(
      new URLSearchParams({
        action: "start",
        revision: "0",
        confirm: "1",
        pick: view.solutions[0].key,
      }),
    ),
  ).toBe("stale");
  const board = await restored.api.read(bookmark);
  await expect(restored.api.start(bookmark, board, board.solutions[0])).rejects.toBeInstanceOf(
    WrongProject,
  );
  await expect(restored.api.check(bookmark, board, board.solutions[0])).rejects.toBeInstanceOf(
    WrongProject,
  );
  apps[2].repositories[0].config.baseBranch = "develop";
  await loops.tick();
  expect(loops.view().projects.find((p) => p.repo === bookmark)?.readOnly).toBeUndefined();
  config.set(bookmark, "different");
  expect(boot().registry.repos).not.toContain(bookmark);
});

test("stale, forged, partial, repeated and racing selections cannot import unintended apps", async () => {
  for (const mode of [
    "invalid",
    "forged",
    "duplicate",
    "changed",
    "reassigned",
    "paused",
    "expired",
    "race",
  ]) {
    const { registry, apps, hooks, paused, boot } = fixture();
    const keys = (await registry.list()).filter((a) => a.key).map((a) => a.key!);
    let authorized = true;
    if (mode === "invalid") keys[0] = "../first";
    if (mode === "forged") keys[1] = "a".repeat(64);
    if (mode === "duplicate") keys.push(keys[0]);
    if (mode === "changed") apps[2].repositories[0].config.baseBranch = "main";
    hooks.detail = (w) => {
      if (mode === "reassigned" && w.name === "workspaces/second") return ws("second", "other-app");
      if (mode === "paused") paused.add(bookmark);
      if (mode === "expired") authorized = false;
      return w;
    };
    const submit = () => registry.importSelected(keys, () => authorized);
    if (mode === "race") {
      expect((await Promise.all([submit(), submit()])).sort()).toEqual(["imported", "stale"]);
      expect(boot().registry.repos).toHaveLength(5);
    } else {
      expect(await submit()).toBe(["invalid", "duplicate"].includes(mode) ? "invalid" : "stale");
      expect(boot().registry.repos).toHaveLength(2);
    }
  }
});

test("the private import route enforces session, origin and CSRF, then wakes both syncs with the new scope", async () => {
  const { panel, loops, calls } = fixture();
  const sid = "b".repeat(64);
  const session = { csrf: "token", expires: Date.now() + 60000 };
  const send = (form?: Record<string, string>, origin = new URL(endpoint).origin) =>
    panel.handle(
      new Request(endpoint, {
        headers: { cookie: "__Host-stitch=" + sid, origin },
        method: form ? "POST" : "GET",
        body: form && new URLSearchParams(form),
      }),
    );
  expect((await send()).status).toBe(401);
  panel.sessions.set(sid, session);
  const { apps } = await (await send()).json();
  const form = { csrf: "token", pick: apps[0].key, confirm: "import:1" };
  expect((await send(form, "https://example.com")).status).toBe(403);
  expect((await send({ ...form, csrf: "bad" })).status).toBe(403);
  expect((await send({ ...form, confirm: "import:2" })).status).toBe(400);
  expect(calls).toEqual(["workspaces", "workspaces"]);
  let wakes = 0;
  let refreshed: string[] = [];
  loops.wake = () => {
    wakes++;
  };
  loops.refreshGitHub = async () => {
    refreshed = panel.scopes;
  };
  const before = panel.snapshot(session.csrf);
  const result = await (await send(form)).json();
  expect(result.result).toBe("imported");
  expect(result.csrf).not.toBe(form.csrf);
  expect(refreshed).toContain(bookmark);
  expect(wakes).toBe(1);
  const updated = panel.snapshot(result.csrf);
  expect(updated.prRepos).toContain(bookmark);
  expect(updated.loopRepos).toContain(bookmark);
  expect(updated.repos).toEqual(before.repos);
  expect((await send(form)).status).toBe(403);
  expect((await send({ ...form, csrf: result.csrf })).status).toBe(409);
  expect(wakes).toBe(1);
});

test("a selected app on develop gets automatic pickup immediately and after restart", async () => {
  const { registry, loops, boot, starts, db, panel } = fixture();
  const app = "second-app";
  const key = (await registry.list()).find((a) => a.repo === app)!.key!;
  expect(await registry.importSelected([key], allow)).toBe("imported");
  db.run("INSERT INTO fetched VALUES(?,?)", [app, new Date().toISOString()]);
  await loops.tick();
  expect(starts).toEqual(["workspaces/second/tasks"]);
  const restored = boot();
  await restored.loops.tick();
  expect(starts).toHaveLength(1);
  for (const engine of [loops, restored.loops])
    expect(engine.capacity().automation[app]?.enabled).toBe(true);
  expect(panel.batchRepos).not.toContain(app);
  expect(panel.publish).not.toContain(app);
  expect(panel.worker.loopTargets?.(app)).toEqual([]);
});

test("legacy manual choices retire on upgrade while explicit pauses survive", async () => {
  const { registry, panel, boot, apps, db, starts, loops, paused } = fixture();
  const key = (await registry.list()).find((a) => a.repo === bookmark)!.key!;
  await registry.importSelected([key], allow);
  db.run("INSERT INTO fetched VALUES(?,?)", [bookmark, new Date().toISOString()]);
  await loops.tick();
  expect(starts).toEqual([]);
  apps[2].repositories[0].config.baseBranch = "develop";
  panel.metrics.recordSync(bookmark, "error");
  await loops.tick();
  const save = (repo: string, mode = "manual", rev = "0") =>
    panel.changeWorker(
      new URLSearchParams({
        revision: rev,
        action: "save",
        limit: "6",
        loopLimit: "5",
        loopRevision: rev,
        ["loopMode." + repo]: mode,
      }),
    );
  expect(save("not-selected")).toBe("invalid");
  expect(save(bookmark)).toBe("invalid");
  db.run("UPDATE loop_settings SET data=json_set(data,'$.manualRepos',json(?))", [
    JSON.stringify([bookmark]),
  ]);
  paused.add(bookmark);
  panel.metrics.recordSync(bookmark, "ok");
  const restored = boot().loops;
  await restored.tick();
  expect(restored.capacity().automation[bookmark]?.enabled).toBeTrue();
  await restored.tick();
  paused.clear();
  expect(starts).toEqual([]);
  await restored.tick();
  expect(starts).toEqual(["workspaces/first/tasks"]);
});

test("imported non-develop app preserves baseBranch on Board and Loops.view while staying read-only", async () => {
  const { registry, boot } = fixture();
  const thirdKey = (await registry.list()).find((a) => a.repo === "third-app")!.key!;
  expect(await registry.importSelected([thirdKey], allow)).toBe("imported");
  const { loops, registry: restored } = boot();
  const board = await restored.api.read("third-app");
  expect(board.readOnly).toBeTrue();
  expect(board.baseBranch).toBe("main");
  await loops.tick();
  const project = loops.view().projects.find((p) => p.repo === "third-app")!;
  expect(project).toMatchObject({ ready: true, readOnly: true, baseBranch: "main" });
});

test("develop workspace with write access denied by registration stays read-only, preserves baseBranch, allows solution inspection, and blocks task starts", async () => {
  const { db, starts, request, panel } = fixture();
  const api = new StitchLoops(
    "test",
    () => "",
    () => false,
    request,
    () => undefined,
    (r) => (r === "second-app" ? { workspace: "second", writable: false } : undefined),
  );
  const board = await api.read("second-app");
  expect(board.baseBranch).toBe("develop");
  expect(board.readOnly).toBeTrue();
  expect(board.solutions).toHaveLength(1);
  expect(board.solutions[0]).toMatchObject({ id: "a", title: "Fix" });

  // Direct API start is rejected and issues no POST /tasks call.
  await expect(api.start("second-app", board, board.solutions[0])).rejects.toBeInstanceOf(
    WrongProject,
  );
  expect(starts).toEqual([]);

  // Loops exposes pending solutions for inspection while blocking manual and automatic starts.
  db.run("INSERT INTO fetched VALUES(?,?)", ["second-app", new Date().toISOString()]);
  panel.metrics.recordSync("second-app", "ok");
  const loops = new Loops(db, ["second-app"], api, () => false, panel.metrics, 4, undefined, {
    repos: ["second-app"],
    cycle: { google: api, writer: () => false, env: { OPENAI_API_KEY: "test" } },
    env: { OPENAI_API_KEY: "test" },
  });
  await loops.tick();
  const view = loops.view();
  const project = view.projects.find((p) => p.repo === "second-app")!;
  expect(project).toMatchObject({ ready: true, readOnly: true, baseBranch: "develop" });
  expect(project.solutions).toHaveLength(1);
  expect(project.solutions[0]).toMatchObject({
    id: "a",
    title: "Fix",
    advice: { verdict: "suggest" },
  });
  expect(project.solutions[0].advice.reason).toContain("Elegir repositorios");
  expect(loops.canAutomate("second-app")).toBeFalse();
  expect(
    loops.change(
      new URLSearchParams({
        action: "start",
        revision: String(view.revision),
        confirm: "1",
        pick: project.solutions[0].key,
      }),
    ),
  ).toBe("stale");
  await loops.tick();
  expect(starts).toEqual([]);
});

test("imported apps classify as added, stay removable when omitted from Stitch catalog, and cannot remove server-configured repos", async () => {
  const { registry, apps, boot, db } = fixture();
  const key = (await registry.list()).find((a) => a.repo === bookmark)!.key!;
  expect(await registry.importSelected([key], allow)).toBe("imported");

  const listed = await registry.list();
  expect(listed.find((a) => a.repo === bookmark)?.status).toBe("added");
  expect(listed.find((a) => a.repo === "brave-video-downloader")?.status).toBe("configured");
  expect(listed.find((a) => a.repo === ownRepo)?.status).toBe("configured");

  // Remove the imported workspace from the remote Stitch catalog to simulate a stale import.
  const idx = apps.findIndex((w) => w.name === "workspaces/first");
  apps.splice(idx, 1);

  const staleList = await registry.list();
  expect(staleList.find((a) => a.repo === bookmark)).toEqual({
    repo: bookmark,
    branch: "",
    status: "added",
  });
  expect(JSON.stringify(staleList)).not.toContain("workspaces/");

  // Invalid names, duplicates, ownRepo, server-configured, and unauthorized requests are rejected.
  expect(registry.removeSelected([], allow)).toBe("invalid");
  expect(registry.removeSelected(["../bad"], allow)).toBe("invalid");
  expect(registry.removeSelected([ownRepo], allow)).toBe("invalid");
  expect(registry.removeSelected([bookmark, bookmark], allow)).toBe("invalid");
  expect(registry.removeSelected(["brave-video-downloader"], allow)).toBe("stale");
  expect(registry.removeSelected([bookmark], () => false)).toBe("stale");

  // Stale import can be removed cleanly and stays gone across restarts.
  expect(registry.removeSelected([bookmark], allow)).toBe("removed");
  expect(registry.repos).not.toContain(bookmark);
  expect(
    db
      .query<{ repo: string }, [string]>("SELECT repo FROM loop_imports WHERE repo=?")
      .get(bookmark),
  ).toBeNull();
  expect(registry.removeSelected([bookmark], allow)).toBe("stale");
  expect(boot().registry.repos).not.toContain(bookmark);
});

test("POST /dashboard/loops/apps action=remove enforces security checks, calls forgetRepo, and evicts from Dashboard.scopes", async () => {
  const { panel, loops, registry, db } = fixture();
  const sid = "c".repeat(64);
  const session = { csrf: "tok-1", expires: Date.now() + 60000 };
  panel.sessions.set(sid, session);
  const send = (form?: Record<string, string>, origin = new URL(endpoint).origin) =>
    panel.handle(
      new Request(endpoint, {
        headers: { cookie: "__Host-stitch=" + sid, origin },
        method: form ? "POST" : "GET",
        body: form && new URLSearchParams(form),
      }),
    );

  // Import bookmark-save first.
  const { apps } = await (await send()).json();
  const pick = apps.find((a: { repo: string }) => a.repo === bookmark).key;
  const importedRes = await (await send({ csrf: "tok-1", pick, confirm: "import:1" })).json();
  expect(importedRes.result).toBe("imported");
  const csrf = importedRes.csrf;
  expect(panel.scopes).toContain(bookmark);

  // Populate Loops state: board cache, pending local order, cachedView.
  await loops.tick();
  expect(loops.view().projects.some((p) => p.repo === bookmark)).toBeTrue();
  db.run("INSERT INTO loop_orders VALUES(?,?,?,?,?,'PENDING')", [
    bookmark,
    "first",
    "a-pending",
    JSON.stringify({
      id: "a-pending",
      key: "k-pending",
      title: "Pending",
      problem: "Problem",
      goals: ["g"],
      insights: ["i"],
    }),
    Date.now(),
  ]);
  const revBefore = loops.syncRevision;

  // Reject bad origin, bad CSRF, bad confirm, and non-removable server repo.
  expect(
    (
      await send(
        { action: "remove", repo: bookmark, confirm: "remove:1", csrf },
        "https://evil.example",
      )
    ).status,
  ).toBe(403);
  expect(
    (await send({ action: "remove", repo: bookmark, confirm: "remove:1", csrf: "wrong" })).status,
  ).toBe(403);
  expect((await send({ action: "remove", repo: bookmark, confirm: "remove:2", csrf })).status).toBe(
    400,
  );
  expect((await send({ action: "remove", repo: ownRepo, confirm: "remove:1", csrf })).status).toBe(
    400,
  );
  expect(
    (
      await send({
        action: "remove",
        repo: "brave-video-downloader",
        confirm: "remove:1",
        csrf,
      })
    ).status,
  ).toBe(409);

  // Valid removal rotates CSRF, clears Loops state, cancels pending order, and evicts from scopes.
  const removedRes = await (
    await send({ action: "remove", repo: bookmark, confirm: "remove:1", csrf })
  ).json();
  expect(removedRes.result).toBe("removed");
  expect(removedRes.csrf).not.toBe(csrf);
  expect(registry.repos).not.toContain(bookmark);
  expect(panel.scopes).not.toContain(bookmark);
  expect(loops.syncRevision).toBeGreaterThan(revBefore);
  expect(loops.view().projects.some((p) => p.repo === bookmark)).toBeFalse();
  expect(
    db
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM loop_orders WHERE repo=? AND assessment=?",
      )
      .get(bookmark, "a-pending")?.state,
  ).toBe("CANCELLED");

  const snap = panel.snapshot(removedRes.csrf);
  expect(snap.loopRepos).not.toContain(bookmark);
  expect(snap.prRepos).not.toContain(bookmark);
});

test("removing a paused non-enabled imported app closes its individual pause, preserves global pause, and allows reimport", async () => {
  const { apps } = fixture();
  const q = new Queue();
  const db = q.db;
  const enabled = ["brave-video-downloader"];
  const config = new Map([[enabled[0], "plugin"]]);
  const panel = new Dashboard(
    new Worker(q),
    new Releases(db),
    enabled,
    [],
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
    enabled,
  );
  const stopped = (r: string) => panel.worker.controls.stopped(r);
  const request = (async (raw: string) => {
    const url = new URL(raw);
    const path = url.pathname.replace("/v2alpha/", "");
    if (path === "workspaces") return Response.json({ workspaces: apps });
    const app = apps.find((w) => w.name === path);
    if (app) return Response.json(app);
    throw Error(path);
  }) as unknown as typeof fetch;
  const registry = new LoopApps(db, enabled, (r) => config.get(r) ?? "", stopped, "test", request);
  panel.loopApps = registry;
  panel.loops = new Loops(db, registry.repos, registry.api, stopped, panel.metrics);

  // Import bookmark-save (not in enabled).
  const initialKey = (await registry.list()).find((a) => a.repo === bookmark)!.key!;
  expect(await registry.importSelected([initialKey], allow)).toBe("imported");

  // Pause bookmark-save individually via worker controls.
  const rev0 = String(panel.worker.controls.read().revision);
  expect(
    panel.changeWorker(new URLSearchParams({ revision: rev0, action: "stop", scope: bookmark })),
  ).toBe("stop");
  expect(panel.worker.controls.stopped(bookmark)).toBeTrue();
  expect(panel.worker.controls.stops()).toContain(bookmark);

  // Also activate global pause to verify global pause is preserved on removal.
  const rev1 = String(panel.worker.controls.read().revision);
  expect(
    panel.changeWorker(new URLSearchParams({ revision: rev1, action: "stop", scope: "*" })),
  ).toBe("stop");
  expect(panel.worker.controls.stops().sort()).toEqual(["*", bookmark]);

  // Remove bookmark-save: individual pause closes, global pause stays open.
  expect(registry.removeSelected([bookmark], allow)).toBe("removed");
  expect(panel.worker.controls.stops()).toEqual(["*"]);
  const closedPause = db
    .query<{ ended: number | null }, [string]>("SELECT ended FROM pauses WHERE scope=?")
    .get(bookmark);
  expect(closedPause?.ended).toBeNumber();

  // Resume global pause: bookmark-save is now available (not stuck paused) and can be reimported.
  const rev2 = String(panel.worker.controls.read().revision);
  expect(
    panel.changeWorker(new URLSearchParams({ revision: rev2, action: "start", scope: "*" })),
  ).toBe("start");
  expect(panel.worker.controls.stopped(bookmark)).toBeFalse();

  const listed = await registry.list();
  const entry = listed.find((a) => a.repo === bookmark);
  expect(entry?.status).toBe("available");
  expect(entry?.key).toBeString();
  expect(await registry.importSelected([entry!.key!], allow)).toBe("imported");
  expect(registry.repos).toContain(bookmark);
});

test("removing an imported app that remains enabled in the worker preserves its individual pause", async () => {
  const { apps } = fixture();
  const q = new Queue();
  const db = q.db;
  // second-app is enabled in the worker, without a server-configured workspace.
  const enabled = ["brave-video-downloader", "second-app"];
  const config = new Map([["brave-video-downloader", "plugin"]]);
  const panel = new Dashboard(
    new Worker(q),
    new Releases(db),
    enabled,
    [],
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
    enabled,
  );
  const stopped = (r: string) => panel.worker.controls.stopped(r);
  const request = (async (raw: string) => {
    const url = new URL(raw);
    const path = url.pathname.replace("/v2alpha/", "");
    if (path === "workspaces") return Response.json({ workspaces: apps });
    const app = apps.find((w) => w.name === path);
    if (app) return Response.json(app);
    throw Error(path);
  }) as unknown as typeof fetch;
  const registry = new LoopApps(db, enabled, (r) => config.get(r) ?? "", stopped, "test", request);
  panel.loopApps = registry;
  panel.loops = new Loops(db, registry.repos, registry.api, stopped, panel.metrics);

  // Import second-app, pause it, then remove it from Loops.
  const key = (await registry.list()).find((a) => a.repo === "second-app")!.key!;
  expect(await registry.importSelected([key], allow)).toBe("imported");
  const rev0 = String(panel.worker.controls.read().revision);
  expect(
    panel.changeWorker(
      new URLSearchParams({ revision: rev0, action: "stop", scope: "second-app" }),
    ),
  ).toBe("stop");
  expect(panel.worker.controls.stopped("second-app")).toBeTrue();

  expect(registry.removeSelected(["second-app"], allow)).toBe("removed");
  expect(registry.repos).not.toContain("second-app");

  // Worker pause must remain active and resumable via panel.changeWorker.
  expect(panel.worker.controls.stopped("second-app")).toBeTrue();
  expect(panel.worker.controls.stops()).toContain("second-app");
  expect(panel.scopes).toContain("second-app");
  expect((await registry.list()).find((a) => a.repo === "second-app")?.status).toBe("paused");

  const rev1 = String(panel.worker.controls.read().revision);
  expect(
    panel.changeWorker(
      new URLSearchParams({ revision: rev1, action: "start", scope: "second-app" }),
    ),
  ).toBe("start");
  expect(panel.worker.controls.stopped("second-app")).toBeFalse();
  expect((await registry.list()).find((a) => a.repo === "second-app")?.status).toBe("available");
});

test("removeSelected preserves dependency_prs records while hiding the removed app from the dashboard", async () => {
  const { registry, panel, db } = fixture();
  const key = (await registry.list()).find((a) => a.repo === bookmark)!.key!;
  expect(await registry.importSelected([key], allow)).toBe("imported");

  db.run(`CREATE TABLE IF NOT EXISTS dependency_prs(
    repo TEXT,pr INTEGER,branch TEXT,base TEXT,head TEXT,status TEXT,started INTEGER,updated INTEGER,pc TEXT,PRIMARY KEY(repo,pr))`);
  const now = Date.now();
  for (const [r, pr, status, updated] of [
    [bookmark, 11, "merged", now - 60_000],
    [bookmark, 12, "review", now],
    ["brave-video-downloader", 15, "review", now],
    [ownRepo, 21, "merged", now - 30_000],
  ] as const) {
    db.run("INSERT INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
      r,
      pr,
      `dependabot/npm_and_yarn/test-${pr}`,
      "a".repeat(40),
      "b".repeat(40),
      status,
      updated,
      updated,
      null,
    ]);
  }

  const before = panel.snapshot("csrf-before").dependabot;
  expect(before.active.map((item) => [item.repo, item.pr])).toContainEqual([bookmark, 12]);
  expect(before.recent.map((item) => [item.repo, item.pr])).toContainEqual([bookmark, 11]);

  expect(registry.removeSelected([bookmark], allow)).toBe("removed");

  // All dependency_prs records (including active and historical rows for the removed app) remain in SQLite.
  const preserved = db
    .query<{ repo: string; pr: number; status: string }, []>(
      "SELECT repo, pr, status FROM dependency_prs ORDER BY repo, pr",
    )
    .all();
  expect(preserved).toEqual([
    { repo: bookmark, pr: 11, status: "merged" },
    { repo: bookmark, pr: 12, status: "review" },
    { repo: "brave-video-downloader", pr: 15, status: "review" },
    { repo: ownRepo, pr: 21, status: "merged" },
  ]);

  // The removed app is no longer surfaced in the dashboard Dependabot snapshot.
  const after = panel.snapshot("csrf-after").dependabot;
  expect(after.active.map((item) => item.repo)).toEqual(["brave-video-downloader"]);
  expect(after.recent.map((item) => item.repo)).toEqual([ownRepo]);
  expect(after.deferredRepos).toEqual(["brave-video-downloader"]);
});

test("POST picker saves confirmed deltas with the current catalog and session only", async () => {
  const { registry, panel } = fixture();
  await registry.migrate();
  const sid = "e".repeat(64);
  panel.sessions.set(sid, { csrf: "picker", expires: Date.now() + 60000 });
  const handle = (form?: Record<string, string>) =>
    panel.handle(
      new Request(endpoint, {
        headers: { cookie: "__Host-stitch=" + sid, origin: new URL(endpoint).origin },
        method: form ? "POST" : "GET",
        body: form && new URLSearchParams(form),
      }),
    );
  const { apps, version } = await (await handle()).json();
  const pick = apps.find((r: { repo: string }) => r.repo === "second-app").key;
  const fields = {
    action: "select",
    repo: ownRepo,
    pick,
    csrf: "picker",
    version,
    confirm: "select:1:1",
  };
  expect(version).toBeString();
  expect((await handle({ ...fields, confirm: "select:1:0" })).status).toBe(400);
  expect((await handle({ ...fields, version: "old" })).status).toBe(409);
  expect((await handle({ ...fields, csrf: "wrong" })).status).toBe(403);
  expect(registry.repos).toContain(ownRepo);
  const result = await handle(fields);
  expect(result.status).toBe(200);
  const saved = await result.json();
  expect(saved.result).toBe("selected");
  expect(saved.csrf).not.toBe("picker");
  expect(panel.scopes).toContain("second-app");
  expect(panel.scopes).not.toContain(ownRepo);
});
