import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { ownRepo, WrongProject } from "./loop-api";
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
  const hooks = { detail: (w: (typeof apps)[number]) => w };
  const request = (async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    expect(url.origin).toBe("https://jules.googleapis.com");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    const path = url.pathname.replace("/v2alpha/", "");
    calls.push(path);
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
        insights: [{ name: "i", title: "Improve", state: "ACTIVE", goals: ["g"] }],
      });
    if (key === "assessments")
      return Response.json({ assessments: [{ name: "a", title: "Fix", insights: ["i"] }] });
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
    const loops = new Loops(
      q.db,
      registry.repos,
      registry.api,
      stopped,
      panel.metrics,
      4,
      undefined,
      { repos: [...enabled, ownRepo] },
    );
    panel.loopApps = registry;
    panel.loops = loops;
    return { registry, panel, loops };
  };
  return { ...boot(), boot, config, paused, apps, calls, hooks };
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
    ["brave-video-downloader", "added"],
    ["second-app", "ambiguous"],
    [ownRepo, "added"],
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
  expect(loops.canAutomate(bookmark)).toBeFalse();
  await loops.tick();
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
