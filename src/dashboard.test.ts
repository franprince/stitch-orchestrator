import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { Dashboard } from "./dashboard";
import {
  batchDetailData,
  type ClassifiedRow,
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { githubRetryAt, orchestratorReviewAPI } from "./github";
import { ownRepo, StitchLoops, type WaitingInsight } from "./loop-api";
import { LOOP_SYNC_COOLDOWN_MS, Loops } from "./loops";
import { batchSummaries, classify, summarize } from "./metrics";
import { dashboardPage } from "./page";
import { Queue } from "./queue";
import { BATCH_REASON_CODES, classifyOnboardingError, RELEASE_REASON_CODES } from "./reasons";
import { Releases } from "./releases";
import { dashboardAssets, uiText } from "./ui/frame";
import { symbols } from "./ui/icons";
import type { DashboardSnapshot } from "./ui/snapshot";
import { Worker } from "./worker";

const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";

import { GitHubLogin } from "./oauth";

function extractDashboardData(html: string) {
  const match = html.match(
    /<script id="dashboard-data" type="application\/json">([\s\S]*?)<\/script>/,
  );
  if (!match) throw Error("Missing #dashboard-data JSON script");
  return match[1];
}

function extractDashboardScript(html: string) {
  const json = extractDashboardData(html);
  return dashboardAssets.dashboardJs.content.replace(
    /let data = JSON\.parse\([^;]+\);/,
    `let data = ${json};`,
  );
}

function setup(owner = "42", env?: Record<string, string>) {
  const q = new Queue();
  const panel = new Dashboard(
    new Worker(q, undefined, undefined, env),
    new Releases(q.db),
    [repo, "spoty-stats"],
    [repo],
    new GitHubLogin({ client: "test", key: "test", owner }, (async (url: string) =>
      url.endsWith("/user")
        ? Response.json({ id: 42 })
        : Response.json({ access_token: "test" })) as unknown as typeof fetch),
  );
  let cookie = "";
  async function send(
    path: string,
    body?: Record<string, string>,
    from = origin,
    extraHeaders: Record<string, string> = {},
  ) {
    const r = await panel.handle(
      new Request(origin + "/dashboard" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie, origin: from, ...extraHeaders },
        body: body ? new URLSearchParams(body) : undefined,
      }),
    );
    if (r.headers.has("set-cookie")) cookie = r.headers.getSetCookie().at(-1)!.split(";")[0];
    return r;
  }
  async function login() {
    const url = new URL((await send("/login")).headers.get("location")!);
    expect(url.searchParams.has("scope")).toBeFalse();
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    return send("/callback?code=test&state=" + url.searchParams.get("state"));
  }
  return { panel, send, login };
}
function setupWithLoops(repos: string[]) {
  const app = setup();
  const { panel } = app;
  const stopped = () => false;
  panel.loops = new Loops(
    panel.worker.q.db,
    repos,
    new StitchLoops("test", () => "", stopped),
    stopped,
    panel.metrics,
  );
  return app;
}
test("Loop refresh only wakes the linked current head with an authenticated request", async () => {
  const repo = "bookmark-save";
  const { panel, send, login } = setupWithLoops([repo]);
  const sha = "a".repeat(40);
  panel.metrics.pullRows = () => [
    {
      repo,
      sha,
      num: 134,
      base: "develop",
      state: "OPEN",
      title: "Scan",
      updated: new Date().toISOString(),
      draft: false,
      conflict: false,
      rejected: false,
      reviewed: false,
      modified: false,
      scope: { status: "ok" },
    },
  ];
  const linked = new Set<number>();
  panel.loops!.dashboardPRs = () => ({ linked });
  let woke = 0;
  panel.loops!.wake = () => {
    woke++;
  };
  panel.loops!.recheck = (r, n, h) => r === repo && n === 134 && h === sha;
  await login();
  const { csrf } = await (await send("/data")).json();
  const form = { repo, pr: "134", sha, csrf };
  expect((await send("/recheck-loop", form)).status).toBe(409);
  linked.add(134);
  expect((await send("/recheck-loop", { ...form, sha: "b".repeat(40) })).status).toBe(409);
  expect((await send("/recheck-loop", { ...form, csrf: "wrong" })).status).toBe(403);
  expect(woke).toBe(0);
  expect((await send("/recheck-loop", form)).status).toBe(200);
  expect(woke).toBe(1);
});
test("Loop targets follow replacement of the batch repository list", () => {
  const { panel } = setupWithLoops([repo]);
  panel.configured = true;
  panel.loops!.automaticPRs = () => new Set([101]);
  panel.metrics.openPullRows = () => [
    {
      repo,
      num: 101,
      title: "Linked",
      sha: "a".repeat(40),
      base: "develop",
      updated: "2026-12-20T00:00:00Z",
      state: "OPEN",
      draft: false,
      conflict: false,
      rejected: false,
      reviewed: false,
      modified: false,
      scope: { status: "ok" },
    },
  ];
  const targets = panel.worker.loopTargets!;
  expect(targets(repo)).toHaveLength(1);
  panel.batchRepos = [];
  expect(targets(repo)).toEqual([]);
  panel.batchRepos = [repo];
  expect(targets(repo)).toHaveLength(1);
});

test("private deployment cards refresh independently and never grant release access", async () => {
  const bookmark = "bookmark-save";
  const { panel, send, login } = setupWithLoops([ownRepo, bookmark]);
  const createdAt = new Date(Date.now() - 3600000).toISOString();
  let status = "running",
    age = 0,
    reads = 0;
  panel.deploymentSource = () => {
    reads++;
    return JSON.stringify({
      observedAt: Date.now() - age,
      apps: [ownRepo, bookmark, repo].map((name) => ({
        repo: name,
        automatic: name === bookmark,
        branch: "develop",
        status,
        createdAt,
        logs: "private-log-content",
      })),
    });
  };
  expect((await send("/data")).status).toBe(401);
  expect(reads).toBe(0);
  await login();
  const first = await send("/data");
  const initial = await first.json();
  expect(Object.keys(initial.deployments)).toEqual([ownRepo, bookmark]);
  expect(initial.deployments[ownRepo].automatic).toBeFalse();
  expect(initial.deployments[bookmark].automatic).toBeTrue();
  expect(initial.publish).toEqual([repo]);
  expect(JSON.stringify(initial)).not.toContain("private-log-content");
  const refresh = (res: Response) =>
    send("/data", undefined, origin, { "if-none-match": res.headers.get("etag")! });
  expect((await refresh(first)).status).toBe(304);
  status = "error";
  const latest = await refresh(first);
  expect(latest.status).toBe(200);
  expect((await latest.json()).deployments[bookmark].status).toBe("error");
  age = 181000;
  const stale = await refresh(latest);
  expect(stale.status).toBe(200);
  expect((await stale.json()).deployments[ownRepo].staleSince).toBeNumber();
  for (const target of [ownRepo, bookmark]) {
    const { csrf } = await (await send("/data")).json();
    expect((await send("/release", { csrf, repo: target, confirm: target })).status).toBe(400);
  }
  expect(panel.releases.list()).toHaveLength(0);
});

test("private data and manual releases require authentication, same origin and CSRF", async () => {
  const { panel, send, login } = setup();
  expect(await (await send("")).text()).not.toContain(repo);
  expect((await send("/release", { repo })).status).toBe(403);
  expect((await send("/callback?code=test&state=bad")).status).toBe(403);
  expect((await setup("123").login()).status).toBe(403);
  const auth = await login();
  expect(auth.headers.getSetCookie().at(-1)).toContain("HttpOnly; Secure; SameSite=Lax");
  const response = await send("");
  expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
  const page = await response.text();
  const csrf = page.match(/name="csrf" value="([a-f0-9]+)"/)![1];
  const data = { csrf, repo, confirm: repo };
  const invalidOrigin = await send("/release", data, "null");
  expect(invalidOrigin.status).toBe(403);
  expect(await invalidOrigin.text()).toContain('href="/dashboard"');
  expect((await send("/release", data, "https://example.org")).status).toBe(403);
  const badCsrf = await send("/release", { ...data, csrf: "bad" });
  expect(badCsrf.status).toBe(403);
  expect(await badCsrf.text()).toContain('href="/dashboard"');
  const invalidRepo = await send("/release", {
    ...data,
    repo: "spoty-stats",
    confirm: "spoty-stats",
  });
  expect(invalidRepo.status).toBe(400);
  const invalidRepoHtml = await invalidRepo.text();
  expect(invalidRepoHtml).toContain("Proyecto no habilitado");
  expect(invalidRepoHtml).toContain('href="/dashboard"');
  expect(panel.releases.list().length).toBe(0);
  expect((await send("/release", data)).headers.get("location")).toContain("queued");
  // Session-scoped CSRF stays valid across consecutive requests in the same session.
  expect((await send("/release", data)).headers.get("location")).toContain("busy");
  expect(panel.releases.list()[0]).toMatchObject({ repo, state: "queued" });
});
test("only an authenticated owner can queue one review of the displayed commit", async () => {
  const { panel, send, login } = setup();
  const sha = "a".repeat(40);
  const row = {
    repo,
    num: 24,
    sha,
    state: "OPEN",
    base: "develop",
    updated: "2026-12-18",
    draft: false,
    conflict: true,
    rejected: false,
  };
  const save = (fields = {}) =>
    panel.worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      row.num,
      JSON.stringify({ ...row, ...fields }),
    ]);
  save();
  const form = { repo, pr: "24", sha, csrf: "", batch: "" };
  let wakes = 0;
  panel.wake = () => {
    wakes++;
  };
  expect((await send("/review", form)).status).toBe(403);
  await login();
  form.csrf = (await (await send("/data")).json()).csrf;
  expect((await send("/review", form, "null")).status).toBe(403);
  expect((await send("/review", { ...form, csrf: "bad" })).status).toBe(403);
  panel.batchRepos = [repo];
  for (const invalid of [{ pr: "0" }, { pr: "24.0" }, { sha: "a" }, { repo: "spoty-stats" }])
    expect((await send("/review", { ...form, ...invalid })).status).toBe(400);
  for (const stale of [{ pr: "25" }, { sha: "b".repeat(40) }, { batch: "old" }])
    expect((await send("/review", { ...form, ...stale })).status).toBe(409);
  for (const fields of [
    { draft: true },
    { state: "CLOSED" },
    { state: "MERGED" },
    { base: "main" },
    { rejected: true },
  ]) {
    save(fields);
    expect((await send("/review", form)).status).toBe(409);
  }
  save();
  const change = (s: string) => panel.worker.controls.change(new URLSearchParams(s), [repo]);
  change("action=pause&revision=0");
  expect((await send("/review", form)).status).toBe(409);
  change("action=resume&revision=1&limit=6&cap." + repo + "=0");
  expect((await send("/review", form)).status).toBe(409);
  change("action=save&revision=2&limit=6&cap." + repo + "=");
  change("action=stop&scope=" + repo + "&revision=3");
  expect((await send("/review", form)).status).toBe(409);
  change("action=start&scope=" + repo + "&revision=4");
  expect(wakes).toBe(0);
  expect(panel.worker.requests.pending(repo)).toEqual([]);
  const response = await send("/review", form);
  expect(response.headers.get("content-type")).toContain("application/json");
  const { csrf, result } = await response.json();
  expect(result).toBe("queued");
  expect((await send("/review", form)).status).toBe(403);
  expect((await send("/review", { ...form, csrf })).status).toBe(409);
  expect(wakes).toBe(1);
  expect(panel.worker.all()).toEqual([]);
  expect(new Worker(panel.worker.q).requests.pending(repo)).toEqual([{ repo, num: 24, sha }]);
  expect(panel.snapshot(csrf).rows[0]).toMatchObject({
    conflict: true,
    reviewAction: { status: "queued" },
  });
});

test("updated refs, reviews and rejected PRs use independent signals", () => {
  const p = {
    headRefOid: "123",
    state: "CLOSED",
    labels: { nodes: [] },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0 },
    number: 22,
  };
  const r = summarize(p, repo);
  expect(r.rejected).toBeFalse();
  expect(
    summarize({ ...p, headRefOid: "456", reviewDecision: "CHANGES_REQUESTED" }, repo, r),
  ).toMatchObject({ modified: true, rejected: true, reviewed: true });
  expect(
    classify(
      [r],
      [
        {
          id: "abc",
          state: "done",
          repo,
          items: [{ pr: 22, head_sha: "123", paths: [] }],
          head: "result",
          started: 1,
          base_sha: "base",
          attempt: 1,
        },
      ],
    )[0],
  ).toMatchObject({ reviewed: true, integrated: true });
});
test("PR titles never break out of the script", async () => {
  const { panel, send, login } = setup();
  await panel.metrics.sync(repo, (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: 1,
                title: "</script><img src=x>",
                headRefName: "stitch/test",
                labels: { nodes: [] },
                reviews: { totalCount: 0 },
                commits: { totalCount: 1 },
              },
            ],
          },
        },
      },
    })) as unknown as typeof fetch);
  await login();
  const page = await (await send("")).text();
  expect(page).not.toContain("</script><img");
  const code = extractDashboardScript(page);
  expect(() => new Function(code)).not.toThrow();
});

// Run the served script on #releases, including the shared GitHub sync status.
function renderReleases(html: string) {
  const code = extractDashboardScript(html);
  class Element {
    constructor(
      _label = "",
      public value = "",
    ) {}
    hidden = false;
    disabled = false;
    onchange!: () => void;
    children: (Element | string)[] = [];
    textContent = "";
    title = "";
    classes = new Set<string>();
    classList = {
      toggle: (name: string, on: boolean) =>
        on ? this.classes.add(name) : this.classes.delete(name),
    };
    setAttribute() {}
    querySelector() {
      return new Element();
    }
    append(...nodes: (Element | string)[]) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes: Element[]) {
      this.children = nodes;
      // A select defaults to the first option when its options are replaced.
      this.value = nodes[0]?.value ?? "";
    }
    toString(): string {
      return this.children.join(" ");
    }
  }
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const document = {
    getElementById: get,
    querySelectorAll: () => [],
    createElement: () => new Element(),
    createElementNS: () => new Element(),
    addEventListener() {},
  };
  const run = new Function("document", "window", "location", "Option", "setInterval", code);
  run(document, {}, { hash: "#releases" }, Element, () => {});
  const values = (id: string) => get(id).children.map((o) => (typeof o === "string" ? o : o.value));
  return { get, values };
}

test("a full project pause keeps its last import without aging the active projects", async () => {
  const { panel, login, send } = setup();
  await login();
  const controls = panel.worker.controls;
  const old = new Date(Date.now() - 3600000).toISOString();
  panel.worker.q.db.run("INSERT INTO fetched VALUES(?,?)", [repo, old]);
  controls.change(new URLSearchParams("action=stop&scope=" + repo + "&revision=0"), panel.repos);
  const missing = renderReleases(await (await send("")).text()).get;
  expect(missing("stamp").textContent).toBe("Sincronización parcial · 0/1 · 1 en pausa");
  expect(missing("refresh").classes.has("stale-sync")).toBeTrue();

  const imported: string[] = [];
  for (const project of panel.scopes) {
    await panel.metrics.sync(
      project,
      (async () => {
        imported.push(project);
        const pullRequests = { nodes: [], pageInfo: { hasNextPage: false } };
        return Response.json({ data: { repository: { pullRequests } } });
      }) as unknown as typeof fetch,
      (r) => controls.stopped(r),
    );
  }
  expect(imported).toEqual(["spoty-stats"]);
  expect(panel.metrics.stamps()).toContainEqual({ repo, stamp: old });

  const { get } = renderReleases(await (await send("")).text());
  expect(get("stamp").textContent).toBe("Sincronizado ahora · 1 en pausa");
  expect(get("refresh").classes.has("stale-sync")).toBeFalse();
  expect(get("refresh").title).toContain(repo + " · En pausa");
  get("repo").value = repo;
  get("repo").onchange();
  expect(get("stamp").textContent).toBe("Sincronización en pausa");
  expect(get("refresh").classes.has("stale-sync")).toBeFalse();
  get("repo").value = "spoty-stats";
  get("repo").onchange();
  expect(get("stamp").textContent).toBe("Sincronizado ahora");
  expect(get("refresh").title).not.toContain(repo);
});

test("missing and stale imports still warn during a review pause, but not a global stop", async () => {
  const { panel, login, send } = setup();
  await login();
  const controls = panel.worker.controls;
  const status = async () => renderReleases(await (await send("")).text()).get;
  controls.change(new URLSearchParams("action=pause&revision=0"), panel.repos);
  const db = panel.worker.q.db;
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  let get = await status();
  expect(get("stamp").textContent).toBe("Sincronización parcial · 1/2");
  expect(get("refresh").classes.has("stale-sync")).toBeTrue();
  db.run("INSERT INTO fetched VALUES(?,?)", [
    "spoty-stats",
    new Date(Date.now() - 3600000).toISOString(),
  ]);
  get = await status();
  expect(get("stamp").textContent).toBe("Sincronizado hace 1 h");
  expect(get("refresh").classes.has("stale-sync")).toBeTrue();
  controls.change(new URLSearchParams("action=stop&scope=*&revision=1"), panel.repos);
  get = await status();
  expect(get("stamp").textContent).toBe("Sincronización en pausa");
  expect(get("refresh").classes.has("stale-sync")).toBeFalse();
});

test("Releases keeps Loop projects visible and selectable without enabling publication", async () => {
  const { login, send } = setupWithLoops([repo, ownRepo]);
  await login();
  const { get, values } = renderReleases(await (await send("")).text());
  const choices = ["", repo, "spoty-stats", ownRepo];
  expect(values("repo")).toEqual(choices);
  expect(values("target")).toEqual([repo]);
  expect(get("projects").children).toHaveLength(3);
  expect(String(get("projects"))).toContain(ownRepo);
  expect(String(get("projects"))).toContain("Releases desactivadas");
  get("repo").value = ownRepo;
  get("repo").onchange();
  expect(values("repo")).toEqual(choices);
  expect(get("repo").value).toBe(ownRepo);
  expect(get("publication").hidden).toBeFalse();
  expect(get("projects").children).toHaveLength(1);
  expect(String(get("projects"))).toContain(ownRepo);
  expect(String(get("projects"))).toContain("Dokploy");
  expect(String(get("projects"))).toContain("Sin estado reciente de Dokploy");
  expect(String(get("projects"))).toContain("GitHub");
  expect(String(get("projects"))).toContain("Actualizar");
  expect(String(get("projects"))).not.toContain("Releases desactivadas");
  expect(get("new").disabled).toBeTrue();
});

test("Releases renders each direct deployment, including failed, running and stale attempts", async () => {
  const { login, send, panel } = setupWithLoops([ownRepo, "bookmark-save"]);
  await login();
  let createdAt = new Date(Date.now() - 600000).toISOString(),
    observedAt = Date.now(),
    status = "running";
  const formatART = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    dateStyle: "medium",
    timeStyle: "short",
  });
  panel.deploymentSource = () =>
    JSON.stringify({
      observedAt,
      apps: [
        { repo: ownRepo, automatic: false, branch: "develop", status: "done", createdAt },
        { repo: "bookmark-save", automatic: true, branch: "develop", status, createdAt },
      ],
    });
  const walk = (
    node: unknown,
    match: (item: Record<string, unknown>) => boolean,
  ): Record<string, unknown>[] => {
    if (!node || typeof node !== "object") return [];
    const item = node as Record<string, unknown>;
    const found = match(item) ? [item] : [];
    const kids = Array.isArray(item.children) ? item.children : [];
    for (const child of kids) found.push(...walk(child, match));
    return found;
  };
  const projectNodes = async () =>
    renderReleases(await (await send("")).text()).get("projects").children;
  const projects = async () => (await projectNodes()).map(String);
  const cards = await projects();
  expect(cards.at(-2)).toMatch(
    /stitch-orchestrator.*Despliegue manual.*Desplegado.*Dokploy.*develop.*ART/,
  );
  expect(cards.at(-1)).toMatch(
    /bookmark-save.*Despliegue automático.*En curso.*Dokploy.*develop.*ART/,
  );
  const freshNodes = await projectNodes();
  const branchLinks = walk(freshNodes.at(-2), (n) => typeof n.href === "string");
  expect(branchLinks.map((n) => n.href)).toContain(
    "https://github.com/franprince/stitch-orchestrator/tree/develop",
  );
  status = "error";
  expect((await projects()).at(-1)).toContain("Fallido");
  observedAt = Date.now() - 36 * 3600000;
  createdAt = new Date(observedAt - 3 * 3600000).toISOString();
  const expectedDeploy = formatART.format(new Date(createdAt)) + " ART";
  const expectedPoll = "Última consulta · " + formatART.format(new Date(observedAt)) + " ART";
  const staleNodes = await projectNodes();
  const staleDone = String(staleNodes.at(-2));
  const staleFailed = String(staleNodes.at(-1));
  expect(staleDone).toContain("Desplegado");
  expect(staleDone).toContain("Sin actualizar");
  expect(staleDone).toContain("Dokploy");
  expect(staleDone).toContain("develop");
  expect(staleDone).toContain(expectedDeploy);
  expect(staleDone).toContain(expectedPoll);
  expect(staleDone).not.toContain("Último estado conocido");
  expect(staleFailed).toContain("Fallido");
  expect(staleFailed).toContain("Sin actualizar");
  expect(staleFailed).toContain("Dokploy");
  expect(staleFailed).toContain("develop");
  expect(staleFailed).toContain(expectedDeploy);
  expect(staleFailed).toContain(expectedPoll);
  const failedBadges = walk(
    staleNodes.at(-1),
    (n) => typeof n.className === "string" && n.className.split(" ").includes("badge"),
  );
  expect(failedBadges.map((n) => n.className)).toEqual(["badge pink", "badge orange stale-tag"]);
  const deployTimes = walk(
    staleNodes.at(-1),
    (n) => n.dateTime === createdAt && n.title === "Inicio del último despliegue en Dokploy",
  );
  expect(deployTimes).toHaveLength(1);
  expect(String(deployTimes[0])).toBe(expectedDeploy);
  const noteNodes = walk(
    staleNodes.at(-1),
    (n) => typeof n.className === "string" && n.className.includes("deployment-note"),
  );
  expect(noteNodes).toHaveLength(1);
  expect(String(noteNodes[0])).toBe(expectedPoll);
  expect(noteNodes[0].dateTime).toBe(new Date(observedAt).toISOString());
  panel.deploymentSource = () => "";
  const nullNodes = await projectNodes();
  const nullLinks = walk(nullNodes.at(-2), (n) => typeof n.href === "string");
  expect(nullLinks.map((n) => n.href)).toContain(
    "https://github.com/franprince/stitch-orchestrator",
  );
  const refreshBtns = walk(
    nullNodes.at(-2),
    (n) => typeof n.className === "string" && n.className.includes("deployment-refresh"),
  );
  expect(refreshBtns).toHaveLength(1);
  expect(typeof refreshBtns[0].onclick).toBe("function");
});

test("the live flow is private, groups the exact input revisions, and keeps retries before a PR exists", async () => {
  const { panel, send, login } = setup();
  const unauthenticated = await send("/data");
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.text()).toBe("");
  panel.lastTick = Date.now();
  const { db } = panel.worker.q;
  const inputs = [
    { pr: 42, head_sha: "original", paths: ["src/test.ts"] },
    { pr: 43, head_sha: "other", paths: ["src/other.ts"] },
  ];
  const first = {
    repo,
    id: "first",
    attempt: 1,
    base_sha: "base",
    items: inputs,
    started: 1,
    pr: 44,
    head: "result",
    state: "superseded",
    session: "cse_private",
  } as const;
  panel.worker.save(first, "superseded");
  panel.worker.save(
    {
      repo,
      id: "second",
      attempt: 2,
      previous_pr: 44,
      items: inputs,
      base_sha: "base",
      started: 2,
      state: "awaiting",
      review: { model: "opus", reasons: ["ci-retry"], lines: 145, files: 2 },
    },
    "awaiting",
  );
  panel.worker.save({ ...first, id: "inactive", repo: "asaichi-coffee" }, "hold");
  for (const [project, num, sha] of [
    [repo, 42, "original"],
    [repo, 43, "new-head"],
    ["spoty-stats", 42, "original"],
    ["asaichi-coffee", 42, "original"],
  ] as const) {
    const row = {
      repo: project,
      num,
      sha,
      updated: "2026-12-11T04:00:00Z",
      state: "OPEN",
      reviewed: false,
    };
    db.run("INSERT INTO metrics VALUES (?,?,?)", [project, num, JSON.stringify(row)]);
  }
  await login();
  const res = await send("/data");
  expect(res.headers.get("cache-control")).toBe("private, no-cache");
  expect(res.headers.get("etag")).toMatch(/^W\/"/);
  expect(res.headers.get("content-type")).toContain("application/json");
  const snapshot = await res.json();
  expect(snapshot.worker.healthy).toBeTrue();
  expect(snapshot.batches).toBeUndefined();
  expect(snapshot.batchesTotal).toBeUndefined();
  const allBatches = (await (await send("/batches")).json()).items;
  expect(allBatches.map((b: { id: string }) => b.id)).toEqual(["second", "first"]);
  expect(snapshot.currentBatches.map((b: { id: string }) => b.id)).toEqual(["second"]);
  expect(allBatches[0]).toMatchObject({
    previous_pr: 44,
    attempt: 2,
    state: "awaiting",
    review: { model: "opus", reasons: ["ci-retry"], lines: 145, files: 2 },
    items: [
      { pr: 42, sha: "original", files: 1 },
      { pr: 43, sha: "other", files: 1 },
    ],
  });
  expect(allBatches[0].pr).toBeUndefined();
  expect(allBatches[1].review).toBeUndefined();
  expect(snapshot.rows.length).toBe(3);
  expect(snapshot.rows.filter((r: any) => r.batchId)).toEqual([
    expect.objectContaining({
      repo,
      num: 42,
      batchId: "second",
      reviewed: false,
    }),
  ]);
  for (const value of ["src/test.ts", "cse_private", "inactive", "asaichi-coffee"])
    expect(JSON.stringify(snapshot)).not.toContain(value);
  expect((await send("/logout", { csrf: snapshot.csrf })).status).toBe(303);
  expect((await send("/data")).status).toBe(401);
});

test("a hold is not a PR rejection and releases are capped per project", async () => {
  const { panel } = setup();
  const { db } = panel.worker.q;
  panel.worker.save(
    {
      repo,
      id: "paused",
      attempt: 1,
      base_sha: "base",
      started: 1,
      state: "hold",
      items: [{ pr: 1, head_sha: "sha", paths: [] }],
    },
    "hold",
    "No result after 1h",
  );
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    1,
    JSON.stringify({
      repo,
      num: 1,
      sha: "sha",
      state: "OPEN",
      reviewed: false,
      rejected: false,
    }),
  ]);
  for (let i = 0; i < 15; i++) {
    const project = i === 0 ? "spoty-stats" : repo;
    db.run("INSERT INTO releases VALUES(?,?,?)", [
      project,
      String(i),
      JSON.stringify({
        repo: project,
        version: String(i),
        start: i,
        state: "done",
      }),
    ]);
  }
  const data = panel.snapshot("token");
  expect(data.rows[0]).toMatchObject({
    batchId: "paused",
    integrated: false,
    rejected: false,
  });
  expect(data.currentBatches[0].message).toBe("No result after 1h");
  expect(data.releases).toHaveLength(13);
  expect(data.releases.at(-1)?.repo).toBe("spoty-stats");
});
test("existing installations get five PRs per batch without resetting saved controls", () => {
  const { panel } = setup();
  const saved = { limit: 100, caps: { [repo]: 12 }, paused: true, revision: 7 };
  panel.worker.q.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(saved)]);
  expect(panel.snapshot("token").quota).toMatchObject({
    ...saved,
    batchSize: 5,
    parallelBatches: 4,
    busySeconds: 30,
    idleSeconds: 120,
    singleMinutes: 60,
  });
});
test("worker and Loops settings save together, reject partial or stale edits and survive restart", async () => {
  const { panel, send, login } = setup();
  const boot = () =>
    new Loops(
      panel.worker.q.db,
      [repo],
      new StitchLoops(
        "test",
        () => "",
        () => false,
      ),
      () => false,
      panel.metrics,
      undefined,
      undefined,
      { repos: panel.batchRepos },
    );
  panel.loops = boot();
  let wakes = 0;
  panel.loops.wake = () => {
    wakes++;
  };
  await login();
  const state = async () => (await send("/data")).json();
  const before = await state();
  const form = {
    csrf: before.csrf,
    revision: "0",
    action: "save",
    limit: "100",
    batchSize: "7",
    parallelBatches: "2",
    busySeconds: "45",
    idleSeconds: "90",
    singleMinutes: "0",
    loopRevision: "0",
    loopLimit: "8",
    loopCredit: "12",
  };
  const invalidEdits: Record<string, string>[] = [
    { parallelBatches: "0" },
    { parallelBatches: "5" },
    { busySeconds: "14" },
    { busySeconds: "91" },
    { idleSeconds: "241" },
    { singleMinutes: "-1" },
    { singleMinutes: "1.5" },
    { idleSeconds: "2e2" },
    { loopLimit: "21" },
    { loopCredit: "-1" },
    { loopCredit: "1.5" },
    { loopCredit: "10000" },
    { ["loopMode." + repo]: "other" },
    { ["loopMode." + ownRepo]: "auto" },
    { "loopMode.spoty-stats": "manual" },
  ];
  for (const invalid of invalidEdits) {
    expect((await send("/worker", { ...form, ...invalid })).status).toBe(400);
  }
  for (const key of ["revision", "loopRevision"])
    expect((await send("/worker", { ...form, [key]: "1" })).headers.get("location")).toContain(
      "stale",
    );
  expect((await state()).quota).toEqual(before.quota);
  expect((await state()).loopCapacity).toEqual(before.loopCapacity);
  expect(wakes).toBe(0);
  expect((await send("/worker", form)).status).toBe(303);
  expect(wakes).toBe(1);
  expect(boot().view()).toMatchObject({
    revision: 1,
    limit: 8,
    automation: { [repo]: { enabled: true } },
    credit: { limit: 12 },
  });
  expect((await state()).loopCapacity).toMatchObject({
    revision: 1,
    limit: 8,
    active: 0,
    pending: 0,
  });
  expect(new Worker(panel.worker.q).controls.read()).toMatchObject({
    revision: 1,
    parallelBatches: 2,
    busySeconds: 45,
    idleSeconds: 90,
    singleMinutes: 0,
    batchSize: 7,
    limit: 100,
  });
  const auto = { ...form, revision: "1", loopRevision: "1", loopCredit: "48" };
  expect((await send("/worker", auto)).status).toBe(303);
  expect(wakes).toBe(2);
  expect(boot().view()).toMatchObject({
    revision: 2,
    limit: 8,
    automation: { [repo]: { enabled: true } },
  });
});
test("only the owner can persist limits, resume immediately or pause without touching releases", async () => {
  const { panel, send, login } = setup();
  const state = async () => await (await send("/data")).json();
  let wake = 0;
  panel.wake = () => {
    wake++;
  };
  const save = {
    action: "resume",
    limit: "100",
    batchSize: "3",
    revision: "0",
    "cap.spoty-stats": "0",
    ["cap." + repo]: "15",
  };
  expect((await send("/worker", save)).status).toBe(403);
  await login();
  const { csrf, quota } = await state();
  expect(quota.batchSize).toBe(5);
  for (const batchSize of ["0", "-1", "16", "1.5", "1e1", "", "NaN"]) {
    expect((await send("/worker", { ...save, csrf, batchSize })).status).toBe(400);
  }
  expect((await state()).quota).toEqual(quota);
  expect((await send("/worker", { ...save, csrf }, "https://example.org")).status).toBe(403);
  expect((await send("/worker", { ...save, csrf: "wrong" })).status).toBe(403);
  for (const limit of ["-1", "1.5", "1e2", "10000", "", "NaN"])
    expect((await send("/worker", { ...save, csrf, limit })).status).toBe(400);
  expect((await send("/worker", { ...save, csrf, "cap.other": "1" })).status).toBe(400);
  expect((await send("/worker", { ...save, csrf, "cap.spoty-stats": "-1" })).status).toBe(400);
  expect(wake).toBe(0);
  expect((await send("/worker", { ...save, csrf })).status).toBe(303);
  expect(wake).toBe(1);
  // Replaying an outdated revision with the same session-scoped CSRF returns stale instead of 403.
  expect((await send("/worker", { ...save, csrf })).headers.get("location")).toContain("stale");
  const updated = await state();
  expect(updated.csrf).toBe(csrf);
  expect(updated.quota).toMatchObject({
    revision: 1,
    limit: 100,
    batchSize: 3,
    paused: false,
    order: [repo],
    caps: { [repo]: 15, "spoty-stats": 0 },
  });
  expect(new Worker(panel.worker.q).budget(panel.batchRepos)).toEqual(updated.quota);
  expect(
    (
      await send("/worker", {
        action: "pause",
        revision: "1",
        csrf: updated.csrf,
      })
    ).status,
  ).toBe(303);
  const paused = await state();
  expect(paused.quota).toMatchObject({ order: [], paused: true, limit: 100 });
  await send("/worker", {
    action: "save",
    limit: "90",
    revision: "2",
    csrf: paused.csrf,
    "cap.spoty-stats": "",
  });
  const edited = await state();
  expect(edited.quota.paused).toBeTrue();
  expect(edited.quota.caps).toEqual({ [repo]: 15 });
  expect(edited.quota.limit).toBe(90);
  expect(edited.quota.batchSize).toBe(3);
  expect(wake).toBe(1);
  expect(panel.releases.list()).toEqual([]);
});
test("full pause persists, blocks manual releases, and respects individual scopes on global resume", async () => {
  const { panel, send, login } = setup();
  await login();
  const state = async () => await (await send("/data")).json();
  async function control(action: string, scope: string) {
    const { csrf, quota } = await state();
    return send("/worker", {
      csrf,
      scope,
      action,
      revision: String(quota.revision),
    });
  }
  expect((await control("stop", "other")).status).toBe(400);
  expect((await control("stop", repo)).status).toBe(303);
  expect((await state()).quota.order).toEqual(["spoty-stats"]);
  const { csrf } = await state();
  const result = await send("/release", { repo, confirm: repo, csrf });
  expect(result.headers.get("location")).toBe("/dashboard?worker=blocked");
  expect(panel.releases.enqueue(repo, "cli-1")).toBeFalse();
  await control("stop", "*");
  expect((await state()).quota.order).toEqual([]);
  expect(new Worker(panel.worker.q).controls.stopped("spoty-stats")).toBeTrue();
  await control("start", "*");
  expect((await state()).stopped).toEqual([repo]);
  expect(panel.worker.controls.stopped(repo)).toBeTrue();
  expect(panel.worker.controls.stopped("spoty-stats")).toBeFalse();
  expect(panel.releases.list()).toEqual([]);
  await control("start", repo);
  expect((await state()).stopped).toEqual([]);
});

test("release notes are loaded on demand within the signed-in project's scope", async () => {
  const { panel, send, login } = setup();
  const db = panel.worker.q.db;
  const path = "/release-notes?version=v1&repo=";
  for (const name of [repo, "not-enabled"]) {
    db.run("INSERT INTO releases VALUES(?,?,?)", [
      name,
      "v1",
      JSON.stringify({
        repo: name,
        version: "v1",
        state: "done",
        main: "base",
        sha: "head",
        pr: 1,
      }),
    ]);
    db.run("INSERT INTO release_notes VALUES(?,?,?,?,?)", [
      name,
      "v1",
      "base",
      "head",
      JSON.stringify({ stats: "private notes" }),
    ]);
  }
  expect((await send(path + repo)).status).toBe(401);
  await login();
  expect((await send(path + "not-enabled")).status).toBe(404);
  expect((await send(path + "spoty-stats")).status).toBe(404);
  const r = await send(path + repo);
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(await r.json()).toEqual({ stats: "private notes" });
  expect(await (await send("/data")).text()).not.toContain("private notes");
});

test("OAuth login state is stateless across >1000 requests and rejects tampered or expired cookies", async () => {
  const { panel, send, login } = setup();
  for (let i = 0; i < 1005; i++) {
    const res = await panel.handle(new Request(origin + "/dashboard/login"));
    expect(res.status).toBe(303);
  }
  const loginRes = await panel.handle(new Request(origin + "/dashboard/login"));
  expect(loginRes.status).toBe(303);
  const setCookie = loginRes.headers.getSetCookie()[0];
  expect(setCookie).toContain("; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600");
  const cookiePair = setCookie.split(";")[0];
  expect(cookiePair.length).toBeLessThan(512);
  const state = new URL(loginRes.headers.get("location")!).searchParams.get("state")!;
  const [, token] = cookiePair.split("=");
  const [iv, ct, tag] = token.split(".");
  const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
  for (const badCookie of [
    `__Host-stitch-oauth=${iv}.${flip(ct)}.${tag}`,
    `__Host-stitch-oauth=${iv}.${ct}.${flip(tag)}`,
    `__Host-stitch-oauth=${flip(iv)}.${ct}.${tag}`,
    "__Host-stitch-oauth=not-a-valid-token",
    "",
  ]) {
    const badRes = await panel.handle(
      new Request(origin + "/dashboard/callback?code=test&state=" + state, {
        headers: badCookie ? { cookie: badCookie } : {},
      }),
    );
    expect(badRes.status).toBe(403);
    expect(badRes.headers.getSetCookie()[0]).toContain(
      "__Host-stitch-oauth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
    );
  }
  const mismatch = await panel.handle(
    new Request(origin + "/dashboard/callback?code=test&state=wrong", {
      headers: { cookie: cookiePair },
    }),
  );
  expect(mismatch.status).toBe(403);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 600001;
    const expired = await panel.handle(
      new Request(origin + "/dashboard/callback?code=test&state=" + state, {
        headers: { cookie: cookiePair },
      }),
    );
    expect(expired.status).toBe(403);
    expect(expired.headers.getSetCookie()[0]).toContain(
      "__Host-stitch-oauth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
    );
  } finally {
    Date.now = realNow;
  }
  const auth = await login();
  expect(auth.status).toBe(303);
  expect(auth.headers.get("location")).toBe("/dashboard");
  expect(auth.headers.getSetCookie()[0]).toContain(
    "__Host-stitch-oauth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
  );
  expect((await send("/data")).status).toBe(200);
});

test("metrics sync records ok, paused, and sanitized error outcomes in dashboard snapshots", async () => {
  const { panel, send, login } = setup();
  await login();
  const okFetch = (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      },
    })) as unknown as typeof fetch;

  await panel.metrics.sync(repo, okFetch);
  await panel.metrics.sync("spoty-stats", okFetch, () => true);

  let data = await (await send("/data")).json();
  expect(data.stamps.map((s: any) => s.repo)).toEqual([repo]);
  expect(data.sync).toEqual([
    expect.objectContaining({ repo, state: "ok", error: null }),
    expect.objectContaining({ repo: "spoty-stats", state: "ok", stamp: null }),
  ]);

  const failHttp = (async () =>
    new Response("secret ghp_1234567890", { status: 502 })) as unknown as typeof fetch;
  await expect(panel.metrics.sync(repo, failHttp)).rejects.toThrow("GitHub metrics 502");

  const failGraphql = (async () =>
    Response.json({
      errors: [{ message: "Bearer ghp_secret query PRs stack trace" }],
    })) as unknown as typeof fetch;
  await expect(panel.metrics.sync("spoty-stats", failGraphql)).rejects.toThrow(
    "GraphQL metrics unavailable",
  );

  data = await (await send("/data")).json();
  expect(data.sync).toEqual([
    expect.objectContaining({ repo, state: "error", error: "HTTP 502" }),
    expect.objectContaining({
      repo: "spoty-stats",
      state: "error",
      error: "Error de GraphQL",
    }),
  ]);
  expect(JSON.stringify(data.sync)).not.toContain("ghp_");
  expect(JSON.stringify(data.sync)).not.toContain("query PRs");

  // Pausing spoty-stats immediately reports paused in snapshot without touching nihongo-renshuu
  const { csrf, quota } = data;
  await send("/worker", {
    csrf,
    scope: "spoty-stats",
    action: "stop",
    revision: String(quota.revision),
  });
  data = await (await send("/data")).json();
  expect(data.sync).toEqual([
    expect.objectContaining({ repo, state: "error", error: "HTTP 502" }),
    expect.objectContaining({ repo: "spoty-stats", state: "paused", error: null }),
  ]);

  // Global pause sets worker.state = "paused" and healthy = true even without a recent tick
  await send("/worker", {
    csrf: data.csrf,
    scope: "*",
    action: "stop",
    revision: String(data.quota.revision),
  });
  data = await (await send("/data")).json();
  expect(data.worker).toMatchObject({ healthy: true, state: "paused" });
});

test("dashboard markup unifies unassigned toggle, decouples sort from filters, and renders chip container", async () => {
  const { send, login } = setup();
  await login();
  const html = await (await send("")).text();
  expect(html).not.toContain('id="unassigned"');
  expect(html).toContain('id="loose"');
  expect(html).toContain('id="search-clear"');
  expect(html).toContain('id="filter-chips"');
  const orderIdx = html.indexOf('id="order"');
  const filtersIdx = html.indexOf('id="filters"');
  expect(orderIdx).toBeGreaterThan(-1);
  expect(filtersIdx).toBeGreaterThan(orderIdx);
});

test("metrics sync computes preliminary eligibility without storing raw paths and snapshot prefers matching worker status", async () => {
  const { panel } = setup();
  const sha = (ch: string) => ch.repeat(40);
  const mkNode = (
    number: number,
    oid: string,
    files: { path: string; changeType: string }[],
    totalCount: number,
    additions: number,
    deletions = 0,
  ) => ({
    number,
    title: "PR #" + number,
    state: "OPEN",
    updatedAt: "2026-12-17T10:00:00Z",
    headRefName: "stitch/pr-" + number,
    headRefOid: oid,
    baseRefName: "develop",
    reviewDecision: null,
    isDraft: false,
    isCrossRepository: false,
    additions,
    deletions,
    mergeable: "MERGEABLE",
    files: { totalCount, nodes: files },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0 },
    labels: { nodes: [] },
  });

  await panel.metrics.sync(repo, (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              mkNode(101, sha("a"), [{ path: "package.json", changeType: "MODIFIED" }], 1, 10),
              mkNode(
                102,
                sha("b"),
                [{ path: ".github/workflows/ci.yml", changeType: "MODIFIED" }],
                1,
                12,
              ),
              mkNode(
                103,
                sha("c"),
                [{ path: "src/migrations/001.sql", changeType: "ADDED" }],
                1,
                20,
              ),
              mkNode(104, sha("d"), [{ path: "src/a.ts", changeType: "MODIFIED" }], 305, 200),
              mkNode(105, sha("e"), [{ path: "src/b.ts", changeType: "RENAMED" }], 1, 30),
              mkNode(106, sha("f"), [{ path: "src/clean.ts", changeType: "MODIFIED" }], 1, 40),
            ],
          },
        },
      },
    })) as unknown as typeof fetch);

  // Worker records authoritative solo-wait for #106 on current SHA,
  // integrating wait for #101 (must not mask permanent GraphQL exclusion),
  // and stale worker status for #105 on an old SHA (must fall back to preliminary).
  panel.worker.recordEligibility(repo, 106, sha("f"), {
    status: "waiting",
    reason: "solo-wait",
    until: Date.now() + 20 * 60000,
    source: "worker",
  });
  panel.worker.recordEligibility(repo, 101, sha("a"), {
    status: "waiting",
    reason: "integrating",
    source: "worker",
  });
  panel.worker.recordEligibility(repo, 105, sha("0"), {
    status: "waiting",
    reason: "file-overlap",
    source: "worker",
  });

  const snap = panel.snapshot("tok");
  const byNum = new Map(snap.rows.map((r) => [r.num, r]));
  expect(byNum.get(101)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
    source: "preliminary",
  });
  expect(byNum.get(102)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
    source: "preliminary",
  });
  expect(byNum.get(103)?.eligibility).toMatchObject({
    status: "eligible",
    source: "preliminary",
  });
  expect(byNum.get(104)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["too-many-files"],
    files: 305,
    source: "preliminary",
  });
  expect(byNum.get(105)?.eligibility).toMatchObject({
    status: "excluded",
    reasons: ["renamed-files"],
    source: "preliminary",
  });
  expect(byNum.get(106)?.eligibility).toMatchObject({
    status: "waiting",
    reason: "solo-wait",
    source: "worker",
  });

  // Data minimization: raw file paths must never be persisted in metrics or served in snapshot.
  const rawMetrics = panel.worker.q.db
    .query<{ data: string }, []>("SELECT data FROM metrics")
    .all()
    .map((x) => x.data)
    .join("\n");
  const serialized = JSON.stringify(snap) + "\n" + rawMetrics;
  for (const path of [
    "package.json",
    ".github/workflows/ci.yml",
    "src/migrations/001.sql",
    "src/clean.ts",
  ]) {
    expect(serialized).not.toContain(path);
  }
});

test("dashboard UI renders eligibility badges, blocker details without 1h wait text, and eligibility filter", async () => {
  const { panel, send, login } = setup();
  const db = panel.worker.q.db;
  const rows = [
    {
      repo,
      num: 201,
      title: "Touches restricted file",
      sha: "a".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:00:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "excluded",
        reasons: ["restricted-paths"],
        files: 1,
        lines: 20,
        restricted: 1,
        source: "preliminary",
      },
    },
    {
      repo,
      num: 202,
      title: "Too large and renamed",
      sha: "b".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:01:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "excluded",
        reasons: ["too-many-files", "too-many-lines", "renamed-files"],
        files: 305,
        lines: 2700,
        renamed: 2,
        source: "worker",
      },
    },
    {
      repo,
      num: 203,
      title: "Waiting solo PR",
      sha: "c".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:02:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "waiting",
        reason: "solo-wait",
        until: Date.now() + 25 * 60000,
        source: "worker",
      },
    },
    {
      repo,
      num: 204,
      title: "Blocked by integration PR",
      sha: "d".repeat(40),
      base: "develop",
      updated: "2026-12-17T10:03:00Z",
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
      eligibility: {
        status: "waiting",
        reason: "integrating",
        source: "worker",
      },
    },
  ];
  for (const r of rows) {
    db.run("INSERT INTO metrics VALUES(?,?,?)", [repo, r.num, JSON.stringify(r)]);
  }
  await login();
  const page = await (await send("")).text();
  expect(page).toContain('id="eligibility"');
  expect(page).toContain('value="excluded">Revisión manual</option>');
  expect(page).toContain('value="waiting">Esperando lote</option>');

  // Execute the panel script against a minimal DOM harness to verify rendering branches.
  const code = extractDashboardScript(page);
  const makeNode = (tag: string): any => {
    const node: any = {
      tagName: tag.toUpperCase(),
      className: "",
      children: [],
      dataset: {},
      attributes: {},
      value: "",
      hidden: false,
      open: false,
      disabled: false,
      title: "",
      selectedOptions: [{ text: "" }],
      parentElement: { hidden: false },
      classList: {
        toggle: () => {},
        add: () => {},
      },
      setAttribute(k: string, v: string) {
        this.attributes[k] = v;
      },
      removeAttribute(k: string) {
        delete this.attributes[k];
      },
      getAttribute(k: string) {
        return this.attributes[k];
      },
      hasAttribute(k: string) {
        return k in this.attributes;
      },
      get lastElementChild() {
        return this.children[this.children.length - 1];
      },
      append(...items: any[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: any[]) {
        this.children = [...items];
      },
      querySelector: () => makeNode("div"),
      querySelectorAll: () => [],
      add() {},
      focus() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      get textContent(): string {
        return this.children
          .map((c: any) =>
            typeof c === "string" || typeof c === "number" ? String(c) : c.textContent,
          )
          .join(" ");
      },
      set textContent(v: string) {
        this.children = [v];
      },
    };
    return node;
  };
  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeNode("div"));
    return elements.get(id);
  };
  getEl("unblock").append(makeNode("span"));
  const doc: any = {
    hidden: false,
    activeElement: { isConnected: true },
    getElementById: getEl,
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const fn = new Function(
    "document",
    "window",
    "location",
    "history",
    "Option",
    "setInterval",
    "setTimeout",
    "clearTimeout",
    "fetch",
    code +
      "\nreturn { reason, prDetail: (pr,scopeDecision) => renderPRDetail({pr,scopeDecision}), displayList, data, $ };",
  );
  const api = fn(
    doc,
    { scrollTo: () => {} },
    { hash: "", search: "", replace: () => {}, reload: () => {} },
    { replaceState: () => {} },
    function Option(text: string, value: string) {
      return { text, value };
    },
    () => 0,
    () => 0,
    () => {},
    async (url: string) => {
      const { pathname, searchParams } = new URL(url, origin);
      return Response.json(
        pathname.endsWith("/prs") ? panel.listPRs(searchParams) : panel.listBatches(searchParams),
      );
    },
  );
  const snapRows = api.data.rows;
  const r201 = snapRows.find((r: any) => r.num === 201);
  const r202 = snapRows.find((r: any) => r.num === 202);
  const r203 = snapRows.find((r: any) => r.num === 203);
  const r204 = snapRows.find((r: any) => r.num === 204);

  expect(api.reason(r201).textContent).toContain("Revisión manual");
  expect(api.reason(r201).textContent).toContain("Ruta protegida");
  expect(api.reason(r202).textContent).toContain("Revisión manual");
  expect(api.reason(r202).textContent).toContain("Más de 299 archivos · 305 archivos");
  expect(api.reason(r203).textContent).toContain("Esperando lote");
  expect(api.reason(r203).textContent).toContain("En espera · faltan");
  expect(api.reason(r204).textContent).toContain("Esperando lote");
  expect(api.reason(r204).textContent).toContain("Lote en integración");

  // Detail dialog for excluded PRs must list blockers and NEVER show the 1h batching message
  api.prDetail(r201);
  const detail201 = getEl("detail-content").textContent;
  expect(detail201).toContain("Revisión manual");
  expect(detail201).toContain("ruta protegida");
  expect(detail201).not.toContain("después de una hora");

  const manual = {
    ...r201,
    eligibility: { status: "excluded", source: "worker", reasons: ["astra-manual"] },
  };
  api.prDetail(manual, {
    model: "Astra",
    base: "a".repeat(40),
    updated: Date.now(),
    verdict: "manual",
    reason: "El diff cambia los permisos.",
  });
  expect(getEl("detail-content").textContent).toContain("El diff cambia los permisos.");
  expect(getEl("detail-content").textContent).toContain("develop aaaaaaa");
  expect(getEl("detail-content").textContent).toContain("Astra no confirmó");
  expect(
    api.reason({
      ...r201,
      eligibility: { status: "waiting", source: "worker", reason: "astra-pending" },
    }).textContent,
  ).toContain("Astra está evaluando");
  api.prDetail(r202);
  const detail202 = getEl("detail-content").textContent;
  expect(detail202).toContain("299 archivos");
  expect(detail202).toContain("2500 líneas");
  expect(detail202).toContain("renombrados");
  expect(detail202).not.toContain("después de una hora");

  // Detail dialog for waiting PRs displays accurate wait states
  api.prDetail(r203);
  expect(getEl("detail-content").textContent).toContain("en espera (faltan");
  api.prDetail(r204);
  expect(getEl("detail-content").textContent).toContain("PR de integración abierto");

  // Unified waitInfo coverage across all WaitReason values, eligible, solo-wait variants, and fallbacks
  const assertWaitState = (eligibility: any, expectedSummary: string, expectedDetail: string) => {
    const row = { ...r203, eligibility };
    const cell = api.reason(row);
    expect(cell.textContent).toContain("Esperando lote");
    expect(cell.textContent).toContain(expectedSummary);
    expect(cell.title).toBe(expectedDetail);
    api.prDetail(row);
    expect(getEl("detail-content").textContent).toContain(
      `No hay lote asociado a este SHA. ${expectedDetail}`,
    );
  };

  assertWaitState(
    { status: "waiting", source: "worker", reason: "astra-pending" },
    "Astra está evaluando el diff",
    "Astra evaluará el diff antes de la revisión configurada.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "astra-unavailable" },
    "Evaluación sin confirmar",
    "Falta confirmar el diff o la respuesta de Astra. El worker volverá a comprobarlo.",
  );
  // Precedence: astra-pending and astra-unavailable take priority over status === "eligible"
  assertWaitState(
    { status: "eligible", source: "worker", reason: "astra-pending" },
    "Astra está evaluando el diff",
    "Astra evaluará el diff antes de la revisión configurada.",
  );
  assertWaitState(
    { status: "eligible", source: "worker", reason: "astra-unavailable" },
    "Evaluación sin confirmar",
    "Falta confirmar el diff o la respuesta de Astra. El worker volverá a comprobarlo.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "integrating" },
    "Lote en integración",
    "Este PR es apto, pero hay un PR de integración abierto en este proyecto. Stitch retomará la cola cuando termine.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "file-overlap" },
    "Comparte archivos con otro PR",
    "Este PR es apto, pero comparte archivos con otro PR seleccionado en el último ciclo. Entrará en un lote posterior.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "batch-capacity" },
    "Sin espacio en el lote actual",
    "Este PR es apto, pero no entró en la capacidad del último lote. Esperará al próximo ciclo.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "reserved" },
    "En recuperación de lote previo",
    "Este PR está reservado mientras se resuelve la recuperación de un lote anterior.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "incomplete-files" },
    "Archivos pendientes de validar",
    "GitHub no devolvió el listado completo de archivos para validar este PR. El worker volverá a comprobarlo.",
  );

  // solo-wait: positive minutes, expired until, and missing until
  const soloPositive = {
    status: "waiting",
    source: "worker",
    reason: "solo-wait",
    until: Date.now() + 7 * 60_000,
  };
  const soloCell = api.reason({ ...r203, eligibility: soloPositive });
  expect(soloCell.textContent).toContain("En espera · faltan 7 min");
  expect(soloCell.title).toBe(
    "Este PR es apto para agrupación. Está en espera (faltan 7 min) por si aparece otro PR compatible antes de revisarlo solo.",
  );
  api.prDetail({ ...r203, eligibility: soloPositive });
  expect(getEl("detail-content").textContent).toContain(
    `No hay lote asociado a este SHA. ${soloCell.title}`,
  );

  assertWaitState(
    { status: "waiting", source: "worker", reason: "solo-wait", until: Date.now() - 60_000 },
    "Listo para el próximo ciclo",
    "Este PR ya cumplió la espera y puede entrar en el próximo ciclo.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "solo-wait" },
    "Listo para el próximo ciclo",
    "Este PR ya cumplió la espera y puede entrar en el próximo ciclo.",
  );

  // eligible and unknown fallback reflect dynamic data.quota changes via batchRule()
  const prevQuota = api.data.quota;
  api.data.quota = { ...prevQuota, batchSize: 3, singleMinutes: 15 };
  assertWaitState(
    { status: "eligible", source: "worker" },
    "Apto · próximo ciclo",
    "Este PR es apto para agrupación automática. Se agrupan hasta 3 PRs sin archivos en común. Un PR solo espera 15 min desde su creación.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "unknown-reason" },
    "En espera",
    "Se agrupan hasta 3 PRs sin archivos en común. Un PR solo espera 15 min desde su creación.",
  );
  assertWaitState(
    { status: "waiting", source: "worker", reason: "toString" },
    "En espera",
    "Se agrupan hasta 3 PRs sin archivos en común. Un PR solo espera 15 min desde su creación.",
  );
  api.data.quota = { ...prevQuota, batchSize: 1, singleMinutes: 0 };
  assertWaitState(
    { status: "eligible", source: "worker" },
    "Apto · próximo ciclo",
    "Este PR es apto para agrupación automática. Se revisa un PR por lote. Un PR puede ir solo desde su creación.",
  );
  api.data.quota = prevQuota;

  // Eligibility filter isolates excluded vs waiting PRs
  const eligibleNumbers = (eligibility: string) =>
    panel
      .listPRs(new URLSearchParams({ eligibility }))
      .items.map((r) => r.num)
      .sort();
  expect(eligibleNumbers("excluded")).toEqual([201, 202]);
  expect(eligibleNumbers("waiting")).toEqual([203, 204]);

  // Verify hoisted eligibility filter and active filter label via displayList()
  getEl("eligibility").value = "excluded";
  getEl("eligibility").selectedOptions = [{ text: "Revisión manual" }];
  await api.displayList();
  expect(getEl("filter-chips").textContent).toContain("Elegibilidad: Revisión manual");
});

test("JSON fetch mutations return snapshots, preserve session CSRF, report conflicts, and handle expired sessions", async () => {
  const { panel, send, login } = setup();
  const acceptJson = { accept: "application/json" };
  let wake = 0;
  panel.wake = () => {
    wake++;
  };

  // Expired/missing session returns 401 JSON for fetch mutations.
  const unauth = await send("/worker", { action: "pause", revision: "0" }, origin, acceptJson);
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("content-type")).toContain("application/json");

  await login();
  const initial = await (await send("/data")).json();
  const csrf = initial.csrf;

  // Invalid worker mutation returns 400 JSON with error text and snapshot.
  const invalidWorker = await send(
    "/worker",
    { action: "save", limit: "-1", batchSize: "3", revision: "0", csrf },
    origin,
    acceptJson,
  );
  expect(invalidWorker.status).toBe(400);
  expect(invalidWorker.headers.get("content-type")).toContain("application/json");
  expect(await invalidWorker.json()).toMatchObject({
    result: "invalid",
    error: "Límites inválidos",
    snapshot: { csrf, quota: { revision: 0 } },
  });

  // Valid worker mutation returns 200 JSON with updated snapshot and stable CSRF.
  const saved = await send(
    "/worker",
    { action: "resume", limit: "50", batchSize: "4", revision: "0", csrf },
    origin,
    acceptJson,
  );
  expect(saved.status).toBe(200);
  expect(wake).toBe(1);
  const savedBody = await saved.json();
  expect(savedBody).toMatchObject({
    result: "resume",
    snapshot: {
      csrf,
      quota: { revision: 1, limit: 50, batchSize: 4, paused: false },
    },
  });

  // Stale revision returns 409 JSON with the latest server snapshot.
  const stale = await send(
    "/worker",
    { action: "save", limit: "25", batchSize: "2", revision: "0", csrf },
    origin,
    acceptJson,
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    result: "stale",
    snapshot: {
      csrf,
      quota: { revision: 1, limit: 50, batchSize: 4 },
    },
  });

  // Pause repo and verify release returns 409 blocked JSON with snapshot.
  const stopped = await send(
    "/worker",
    { action: "stop", scope: repo, revision: "1", csrf },
    origin,
    acceptJson,
  );
  expect(stopped.status).toBe(200);
  expect((await stopped.json()).snapshot.stopped).toEqual([repo]);

  const blocked = await send("/release", { repo, confirm: repo, csrf }, origin, acceptJson);
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({
    result: "blocked",
    snapshot: { csrf, stopped: [repo] },
  });

  // Resume repo, enqueue release (queued), then enqueue again (busy) with same session CSRF.
  const resumed = await send(
    "/worker",
    { action: "start", scope: repo, revision: "2", csrf },
    origin,
    acceptJson,
  );
  expect(resumed.status).toBe(200);
  expect(wake).toBe(2);

  const queued = await send("/release", { repo, confirm: repo, csrf }, origin, acceptJson);
  expect(queued.status).toBe(200);
  expect(await queued.json()).toMatchObject({
    result: "queued",
    snapshot: {
      csrf,
      releases: [expect.objectContaining({ repo, state: "queued" })],
    },
  });

  const busy = await send("/release", { repo, confirm: repo, csrf }, origin, acceptJson);
  expect(busy.status).toBe(200);
  expect(await busy.json()).toMatchObject({
    result: "busy",
    snapshot: { csrf },
  });

  // Invalid release project returns 400 JSON with error and snapshot.
  const invalidRelease = await send(
    "/release",
    { repo: "spoty-stats", confirm: "spoty-stats", csrf },
    origin,
    acceptJson,
  );
  expect(invalidRelease.status).toBe(400);
  expect(await invalidRelease.json()).toMatchObject({
    result: "invalid",
    error: "Proyecto no habilitado",
    snapshot: { csrf },
  });

  // Bad CSRF still returns 403 JSON.
  const badCsrf = await send(
    "/release",
    { repo, confirm: repo, csrf: "wrong" },
    origin,
    acceptJson,
  );
  expect(badCsrf.status).toBe(403);
  expect(badCsrf.headers.get("content-type")).toContain("application/json");

  // Non-JSON worker validation error returns styled gatePage HTML with link to /dashboard.
  const htmlInvalid = await send("/worker", {
    action: "save",
    limit: "-1",
    revision: "3",
    csrf,
  });
  expect(htmlInvalid.status).toBe(400);
  const html = await htmlInvalid.text();
  expect(html).toContain("Límites inválidos");
  expect(html).toContain('href="/dashboard"');
  expect(html).toContain('class="gate"');

  // Logout remains a full-page 303 redirect and invalidates the session.
  expect((await send("/logout", { csrf })).status).toBe(303);
  expect(
    (await send("/worker", { action: "pause", revision: "3", csrf }, origin, acceptJson)).status,
  ).toBe(401);
});

test("Dashboard.snapshot() scans batches at most once and new endpoints require auth with security headers", async () => {
  const { panel, send, login } = setup();
  let calls = 0;
  const originalAll = panel.worker.all.bind(panel.worker);
  panel.worker.all = () => {
    calls++;
    return originalAll();
  };
  panel.snapshot("tok");
  expect(calls).toBe(1);

  for (const path of ["/batches", "/prs", "/batch?id=missing", "/pr?repo=" + repo + "&num=1"]) {
    const res = await send(path);
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  }

  await login();
  expect((await send("/batch?id=nonexistent")).status).toBe(404);
  expect((await send("/pr?repo=asaichi-coffee&num=1")).status).toBe(404);
  expect((await send("/pr?repo=" + repo + "&num=0")).status).toBe(404);
  expect((await send("/pr?repo=" + repo + "&num=999")).status).toBe(404);
});

test("server-side batch and PR filtering, search, sorting, pagination, and detail links match client semantics", async () => {
  const { panel, send, login } = setup();
  const { db } = panel.worker.q;
  const now = Date.now();
  const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();

  // Seed batches: parent -> isolated child, retry pair (b1 -> b2), and a done batch in spoty-stats
  const b1 = {
    id: "batch-attempt-1",
    repo,
    base_sha: "base",
    attempt: 1,
    started: now - 5000,
    state: "superseded",
    pr: 500,
    session: "cse_secret_1",
    review: { model: "sonnet" as const, reasons: [], lines: 40, files: 1 },
    items: [
      {
        pr: 101,
        head_sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        paths: ["src/secret/a.ts"],
        lines: 40,
        classification: { level: "standard" as const, reasons: [], lines: 40, files: 1 },
      },
    ],
  };
  const b2 = {
    id: "batch-attempt-2",
    repo,
    base_sha: "base",
    attempt: 2,
    previous_pr: 500,
    started: now - 4000,
    state: "checking",
    pr: 501,
    review: { model: "opus" as const, reasons: ["ci-retry"], lines: 40, files: 1 },
    reviewVerdict: "ok" as const,
    items: [
      {
        pr: 101,
        head_sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        paths: ["src/secret/a.ts"],
        lines: 40,
        classification: { level: "standard" as const, reasons: [], lines: 40, files: 1 },
      },
    ],
  };
  const bParent = {
    id: "batch-parent",
    repo,
    base_sha: "base",
    attempt: 1,
    started: now - 3000,
    state: "recovering",
    recovery: [
      {
        pr: 102,
        status: "sent" as const,
        next: "batch-isolated",
        reason: "Revisión individual iniciada.",
      },
    ],
    review: { model: "opus" as const, reasons: ["backend"], lines: 120, files: 2 },
    reviewVerdict: "blocked" as const,
    items: [
      {
        pr: 102,
        head_sha: "1234567890abcdef1234567890abcdef12345678",
        paths: ["src/server/b.ts"],
        lines: 120,
        classification: { level: "backend" as const, reasons: ["backend"], lines: 120, files: 2 },
      },
    ],
  };
  const bIsolated = {
    id: "batch-isolated",
    repo,
    base_sha: "base",
    attempt: 1,
    isolatedFrom: "batch-parent",
    started: now - 2000,
    state: "hold",
    review: { model: "opus" as const, reasons: ["isolated-recovery"], lines: 120, files: 2 },
    items: [
      {
        pr: 102,
        head_sha: "9999999999999999999999999999999999999999",
        paths: ["src/server/b.ts"],
        lines: 120,
        queuedReview: { parent: "batch-parent" },
        classification: { level: "backend" as const, reasons: ["backend"], lines: 120, files: 2 },
      },
    ],
  };
  const bSpoty = {
    id: "batch-spoty-done",
    repo: "spoty-stats",
    base_sha: "base",
    attempt: 1,
    started: now - 1000,
    state: "done",
    pr: 600,
    review: { model: "sonnet" as const, reasons: [], lines: 20, files: 1 },
    reviewVerdict: "ok" as const,
    items: [
      {
        pr: 201,
        head_sha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        paths: ["src/spoty.ts"],
        lines: 20,
        classification: { level: "standard" as const, reasons: [], lines: 20, files: 1 },
      },
    ],
  };
  for (const b of [b1, b2, bParent, bIsolated, bSpoty]) {
    db.run("INSERT INTO batches VALUES(?,?)", [b.id, JSON.stringify(b)]);
  }

  const rows = [
    {
      repo,
      num: 101,
      title: "Fix kanji deck",
      sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      base: "develop",
      updated: iso(0),
      state: "OPEN",
      draft: false,
      reviewed: false,
      modified: false,
      rejected: false,
    },
    {
      repo,
      num: 102,
      title: "Backend API change",
      sha: "9999999999999999999999999999999999999999",
      base: "develop",
      updated: iso(1),
      state: "OPEN",
      draft: false,
      conflict: true,
      reviewed: false,
      modified: true,
      rejected: false,
    },
    {
      repo,
      num: 103,
      title: "Loose draft PR",
      sha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
      base: "main",
      updated: iso(2),
      state: "OPEN",
      draft: true,
      reviewed: false,
      modified: false,
      rejected: true,
      reviewDecision: "CHANGES_REQUESTED",
      preliminary: { level: "complex", reasons: ["large-diff"], lines: 450, files: 3 },
    },
    {
      repo: "spoty-stats",
      num: 201,
      title: "Spotify chart tweak",
      sha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
      base: "develop",
      updated: iso(0),
      state: "CLOSED",
      draft: false,
      reviewed: true,
      modified: false,
      rejected: false,
    },
  ];
  for (const r of rows) {
    db.run("INSERT INTO metrics VALUES(?,?,?)", [r.repo, r.num, JSON.stringify(r)]);
  }

  await login();

  // Summary and 14-day charts
  const snap = await (await send("/data")).json();
  expect(snap.summary[""]).toEqual({
    open: 3,
    actionable: 0,
    integrations: 0,
    unassigned: 1,
    integrated: 1,
    onHold: 1,
    integratedBatches: 1,
  });
  expect(snap.summary[repo]).toEqual({
    open: 3,
    actionable: 0,
    integrations: 0,
    unassigned: 1,
    integrated: 0,
    onHold: 1,
    integratedBatches: 0,
  });
  expect(snap.unmergedTotal).toBe(3);
  expect(snap.integratedTotal).toBe(1);
  expect(snap.charts[""].open.total).toBe(3);
  expect(snap.charts[""].open.counts).toHaveLength(14);
  expect(snap.charts[""].rejected.total).toBe(1);
  expect(snap.charts[""].modified.total).toBe(1);

  // Batch filters: stage=active, model=opus, level=backend, verdict=blocked
  const activeBatches = await (await send("/batches?stage=active")).json();
  expect(activeBatches.items.map((b: any) => b.id)).toEqual(["batch-attempt-2"]);
  expect(activeBatches.items[0].items[0].title).toBe("Fix kanji deck");

  const backendBlocked = await (
    await send("/batches?level=backend&verdict=blocked&model=opus")
  ).json();
  expect(backendBlocked.items.map((b: any) => b.id)).toEqual(["batch-parent"]);

  // Exact numeric search should NOT match digits inside SHA ("123456" is in bParent's SHA)
  const shaDigits = await (await send("/batches?q=123456")).json();
  expect(shaDigits.total).toBe(0);
  const exactPrSearch = await (await send("/batches?q=%23500")).json();
  expect(exactPrSearch.items.map((b: any) => b.id)).toEqual(["batch-attempt-2", "batch-attempt-1"]);

  // Text search matches current PR title, and order=old reverses order
  const textSearch = await (await send("/batches?q=kanji&order=old")).json();
  expect(textSearch.items.map((b: any) => b.id)).toEqual(["batch-attempt-1", "batch-attempt-2"]);

  // Pagination & pageSize clamping
  const pagedBatches = await (await send("/batches?page=1&pageSize=2")).json();
  expect(pagedBatches.total).toBe(5);
  expect(pagedBatches.pages).toBe(3);
  expect(pagedBatches.page).toBe(1);
  expect(pagedBatches.items).toHaveLength(2);

  const clampedBatches = await (await send("/batches?pageSize=999")).json();
  expect(clampedBatches.pageSize).toBe(50);

  // latest=1 deduplicates PRs across attempts while stage=superseded and 7+ char ID prefix search full history
  const latestOnly = await (await send("/batches?latest=1")).json();
  expect(latestOnly.items.map((b: any) => b.id)).toEqual([
    "batch-spoty-done",
    "batch-isolated",
    "batch-attempt-2",
  ]);
  const supersededHistory = await (await send("/batches?latest=1&stage=superseded")).json();
  expect(supersededHistory.items.map((b: any) => b.id)).toEqual(["batch-attempt-1"]);
  const idPrefixHistory = await (await send("/batches?latest=1&q=batch-p")).json();
  expect(idPrefixHistory.items.map((b: any) => b.id)).toEqual(["batch-parent"]);

  // PR filters: loose, state (including conflict), integrated split, review, base, level, exact numeric search
  const loosePRs = await (await send("/prs?loose=1")).json();
  expect(loosePRs.items.map((r: any) => r.num)).toEqual([103]);

  const conflictPRs = await (await send("/prs?state=conflict")).json();
  expect(conflictPRs.items.map((r: any) => r.num)).toEqual([102]);

  const draftMainComplex = await (
    await send("/prs?state=draft&base=main&level=complex&review=rejected")
  ).json();
  expect(draftMainComplex.items.map((r: any) => r.num)).toEqual([103]);

  const pendingPRs = await (await send("/prs?review=pending")).json();
  expect(pendingPRs.items.map((r: any) => r.num)).toEqual([102]);

  const mergedPRs = await (await send("/prs?integrated=1")).json();
  expect(mergedPRs.items.map((r: any) => r.num)).toEqual([201]);
  expect(mergedPRs.unmergedTotal).toBe(3);
  expect(mergedPRs.integratedTotal).toBe(1);
  expect(mergedPRs.batches["batch-spoty-done"]).toBeDefined();

  const exactPrQuery = await (await send("/prs?q=%23501")).json();
  expect(exactPrQuery.items.map((r: any) => r.num)).toEqual([101]);

  // Detail endpoints resolve cross-page links, conflict/reviewAction, and never leak paths or sessions
  const retryDetailRes = await send("/batch?id=batch-attempt-2");
  const retryDetailText = await retryDetailRes.text();
  expect(retryDetailText).not.toContain("src/secret/a.ts");
  expect(retryDetailText).not.toContain("cse_secret_1");
  const retryDetail = JSON.parse(retryDetailText);
  expect(retryDetail.previous).toEqual({ id: "batch-attempt-1", pr: 500 });

  const firstDetail = await (await send("/batch?id=batch-attempt-1")).json();
  expect(firstDetail.next).toEqual({ id: "batch-attempt-2", pr: 501 });

  const parentDetail = await (await send("/batch?id=batch-parent")).json();
  expect(parentDetail.recoveryNext["batch-isolated"]).toEqual({
    id: "batch-isolated",
  });

  const isolatedDetail = await (await send("/batch?id=batch-isolated")).json();
  expect(isolatedDetail.parent).toEqual({ id: "batch-parent" });
  expect(isolatedDetail.itemParents["batch-parent"]).toEqual({
    id: "batch-parent",
  });
  expect(isolatedDetail.batch.items[0].parentBatch).toBe("batch-parent");
  expect(isolatedDetail.batch.items[0].conflict).toBeTrue();
  expect(isolatedDetail.batch.items[0].prRow?.num).toBe(102);

  const pr102Detail = await (await send("/pr?repo=" + repo + "&num=102")).json();
  expect(pr102Detail.pr.num).toBe(102);
  expect(pr102Detail.pr.conflict).toBeTrue();
  expect(pr102Detail.batch.id).toBe("batch-isolated");
  expect(pr102Detail.history.map((h: any) => h.id)).toEqual(["batch-isolated", "batch-parent"]);
});

test("payload sizes for /dashboard/data, /dashboard/batches, and /dashboard/prs stay bounded across 50 to 1000 records", async () => {
  const sizes: Record<number, { data: number; batches: number; prs: number }> = {};

  for (const count of [50, 200, 500, 1000]) {
    const { panel, send, login } = setup();
    const { db } = panel.worker.q;
    const now = Date.now();
    db.transaction(() => {
      for (let i = 1; i <= count; i++) {
        const project = i % 2 === 0 ? "spoty-stats" : repo;
        const sha = String(i).padStart(40, "a");
        const b = {
          id: "batch-" + String(i).padStart(6, "0"),
          repo: project,
          base_sha: "b".repeat(40),
          attempt: 1,
          started: now - i * 60_000,
          state: i % 5 === 0 ? "hold" : "done",
          pr: 10000 + i,
          review: { model: "sonnet", reasons: [], lines: 50, files: 2 },
          reviewVerdict: "ok",
          items: [
            {
              pr: i,
              head_sha: sha,
              paths: ["src/file-" + i + ".ts"],
              lines: 50,
              classification: { level: "standard", reasons: [], lines: 50, files: 2 },
            },
          ],
        };
        db.run("INSERT INTO batches VALUES(?,?)", [b.id, JSON.stringify(b)]);
        db.run("INSERT INTO metrics VALUES(?,?,?)", [
          project,
          i,
          JSON.stringify({
            repo: project,
            num: i,
            title: "Historical pull request #" + i + " with descriptive title",
            sha,
            base: "develop",
            updated: new Date(now - (i % 14) * 86_400_000).toISOString(),
            state: i % 3 === 0 ? "OPEN" : "CLOSED",
            draft: false,
            reviewed: true,
            modified: i % 4 === 0,
            rejected: false,
          }),
        ]);
      }
    })();

    await login();
    const dataText = await (await send("/data")).text();
    const batchesText = await (await send("/batches")).text();
    const prsText = await (await send("/prs")).text();
    sizes[count] = {
      data: Buffer.byteLength(dataText, "utf8"),
      batches: Buffer.byteLength(batchesText, "utf8"),
      prs: Buffer.byteLength(prsText, "utf8"),
    };

    const parsedData = JSON.parse(dataText);
    expect(parsedData.batches).toBeUndefined();
    expect(parsedData.batchesTotal).toBeUndefined();
    expect(parsedData.currentBatches).toHaveLength(6);
    expect(parsedData.rows).toHaveLength(10);
    expect(parsedData.currentBatchesTotal).toBe(count);
    expect(parsedData.unmergedTotal + parsedData.integratedTotal).toBe(count);
    expect(parsedData.rowsTotal).toBe(parsedData.unmergedTotal);
  }

  // Payloads at 1,000 records must stay bounded and nearly identical to 50 records
  expect(sizes[1000].data).toBeLessThan(25_000);
  expect(sizes[1000].batches).toBeLessThan(8_000);
  expect(sizes[1000].prs).toBeLessThan(12_000);
  expect(Math.abs(sizes[1000].data - sizes[50].data)).toBeLessThan(2_000);
  expect(Math.abs(sizes[1000].batches - sizes[50].batches)).toBeLessThan(1_000);
  expect(Math.abs(sizes[1000].prs - sizes[50].prs)).toBeLessThan(1_000);
});

test("batch recovery route enforces auth/origin/CSRF, respects pauses, and reports precondition reasons", async () => {
  const { panel, send, login } = setup();
  const sha = "a".repeat(40);
  panel.worker.save(
    {
      repo,
      id: "held1",
      attempt: 1,
      base_sha: "base",
      started: 1,
      state: "hold",
      head: sha,
      ciUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/99",
      items: [{ pr: 1, head_sha: "src", paths: ["src/a.ts"] }],
    },
    "hold",
    "Review required",
    { code: "review_required" },
  );
  expect((await send("/batch-recover", { id: "held1" })).status).toBe(403);
  await login();
  const state = async () => await (await send("/data")).json();
  const first = await state();
  expect(first.currentBatches[0]).toMatchObject({
    id: "held1",
    inspected: sha,
    ciUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/99",
  });
  expect(
    (await send("/batch-recover", { csrf: first.csrf, id: "held1" }, "https://example.org")).status,
  ).toBe(403);
  expect((await send("/batch-recover", { csrf: "wrong", id: "held1" })).status).toBe(403);
  expect((await send("/batch-recover", { csrf: first.csrf, id: "missing" })).status).toBe(404);
  panel.batchRepos = [repo];
  panel.worker.save(
    { ...panel.worker.findById("held1")!, repo: "spoty-stats", id: "disabled" },
    "hold",
  );
  expect((await send("/batch-recover", { csrf: first.csrf, id: "disabled" })).status).toBe(404);
  const noSession = await send("/batch-recover", { csrf: first.csrf, id: "held1" });
  expect(noSession.status).toBe(303);
  expect(noSession.headers.get("location")).toBe("/dashboard?recover=no-session");
  expect((await send("/batch-recover", { csrf: first.csrf, id: "held1" })).status).toBe(403);
  const second = await state();
  panel.worker.controls.change(
    new URLSearchParams({ action: "stop", scope: repo, revision: String(second.quota.revision) }),
    panel.batchRepos,
    panel.scopes,
  );
  const paused = await send("/batch-recover", { csrf: second.csrf, id: "held1" });
  expect(paused.status).toBe(303);
  expect(paused.headers.get("location")).toBe("/dashboard?recover=paused");
});

test("snapshot serializes structured batch, release, and onboarding reasons", () => {
  const { panel } = setup();
  panel.worker.save(
    {
      repo,
      id: "held-reason",
      attempt: 1,
      base_sha: "base",
      started: 1,
      state: "hold",
      items: [{ pr: 7, head_sha: "sha7", paths: ["src/a.ts"] }],
    },
    "hold",
    "No result after 1h",
    { code: "result_timeout" },
  );
  panel.releases.enqueue(repo, "v2", new Date(1000));
  const rel = panel.releases.list()[0];
  panel.releases.save(rel, "blocked", "Timeout in checking", {
    code: "timeout",
    params: { state: "checking" },
  });
  panel.onboarding["sample-project"] = {
    status: "ok",
    routinesReady: true,
    redirectedPRs: 1,
    policyDelivery: "retry",
  };
  panel.onboarding["broken-project"] = {
    status: "error",
    errorCode: classifyOnboardingError(Error("GET branches/main HTTP 404")),
  };
  const data = panel.snapshot("token");
  expect(data.currentBatches[0].reason).toEqual({ code: "result_timeout" });
  expect(data.releases[0].reason).toEqual({
    code: "timeout",
    params: { state: "checking" },
  });
  expect(data.onboarding["sample-project"]).toEqual({
    status: "ok",
    routinesReady: true,
    redirectedPRs: 1,
    policyDelivery: "retry",
  });
  expect(data.onboarding["broken-project"]).toEqual({
    status: "error",
    errorCode: "github_not_found",
  });
  expect(classifyOnboardingError(Error("Invalid workspace ID"))).toBe("invalid_workspace_id");
  expect(classifyOnboardingError(Error("GET pulls HTTP 403"))).toBe("github_auth_error");
  expect(classifyOnboardingError(Error("GET pulls HTTP 429"))).toBe("github_rate_limited");
  expect(classifyOnboardingError(Error("POST git/refs HTTP 500"))).toBe("github_api_error");
  expect(classifyOnboardingError(Error("Workflow de CI inactivo"))).toBe("ci_workflow_inactive");
});

test("panel formatters localize all structured reasons, legacy English rows, and onboarding states", () => {
  const reasonsCode = uiText("reasons.js");
  const source = uiText("panel.js");
  const start = source.indexOf("const policyDeliveryStates = {");
  const end = source.indexOf("const active = [");
  const slice = source.slice(start, end);
  const helpers = new Function(
    "span",
    `${reasonsCode}
    ${slice}
    return {
      batchReasons,
      legacyBatchMessages,
      formatBatchReason,
      releaseReasons,
      legacyReleaseMessages,
      formatReleaseReason,
      formatReleaseTechnicalDetail,
      policyDeliveryStates,
      onboardingErrors,
      formatOnboarding,
    };`,
  )((cls: string, text: string) => ({ cls, text }));

  // Every BatchReasonCode in src/reasons.ts produces localized Spanish copy
  for (const code of BATCH_REASON_CODES) {
    expect(Object.hasOwn(helpers.batchReasons, code)).toBeTrue();
    const text = helpers.formatBatchReason({
      reason: { code, params: { path: "a.ts", paths: ["a.ts"], limit: 2500, next: "1234567" } },
    });
    expect(text.length).toBeGreaterThan(10);
  }

  // Every structured batch reason produces localized Spanish copy
  for (const code of Object.keys(helpers.batchReasons)) {
    const text = helpers.formatBatchReason({
      reason: { code, params: { path: "a.ts", paths: ["a.ts"], limit: 2500, next: "1234567" } },
    });
    expect(text.length).toBeGreaterThan(10);
  }

  // All 14 legacy English batch hold messages map to Spanish
  for (const legacy of [
    "No result after 1h",
    "Blocked or unexpected result",
    "Inputs changed",
    "Candidate changed",
    "Externally merged",
    "Candidate or inputs stale",
    "CI timeout",
    "Too many checks",
    "External or infrastructure failure",
    "Required CI unavailable",
    "CI failed twice",
    "Missing Opus routine",
    "Review required",
    "Merge declined",
  ]) {
    const text = helpers.formatBatchReason({ message: legacy });
    expect(text).not.toBe(legacy);
    expect(text.length).toBeGreaterThan(15);
  }

  // Every ReleaseReasonCode in src/reasons.ts produces localized Spanish copy
  for (const code of RELEASE_REASON_CODES) {
    expect(Object.hasOwn(helpers.releaseReasons, code)).toBeTrue();
    const text = helpers.formatReleaseReason({
      state: "failed",
      reason: {
        code,
        params: {
          state: "checking",
          workflow: "ci.yml",
          jobs: ["build"],
          conclusion: "failure",
          sha: "deadbee",
          target: "production",
          vercelState: "error",
          technicalDetail: "Build failed on edge",
        },
      },
    });
    expect(text.length).toBeGreaterThan(10);
    expect(text).not.toMatch(/\b(failure|error|cancelled|timed_out|Build failed on edge)\b/);
  }
  expect(
    helpers.formatReleaseTechnicalDetail({
      reason: {
        code: "production_vercel_failed",
        params: { target: "production", vercelState: "error", technicalDetail: "Build failed" },
      },
    }),
  ).toBe("Build failed");

  // Every structured release reason produces localized Spanish copy
  for (const code of Object.keys(helpers.releaseReasons)) {
    const text = helpers.formatReleaseReason({
      state: "blocked",
      reason: { code, params: { state: "checking" } },
    });
    expect(text.length).toBeGreaterThan(10);
  }

  // All 17 legacy English release messages map to Spanish
  for (const [legacy, state] of [
    ["Timeout in checking", "blocked"],
    ["No changes", "skipped"],
    ["Open release", "blocked"],
    ["CI disabled", "blocked"],
    ["Existing branch", "blocked"],
    ["Unexpected branch", "blocked"],
    ["Branches moved during pause", "blocked"],
    ["Cannot reconcile main", "blocked"],
    ["Branches moved while preparing notes", "blocked"],
    ["Creation interrupted. Inspect branch before retrying.", "blocked"],
    ["Production deployment done", "done"],
    ["Production deployment failed", "failed"],
    ["Production deployment blocked", "blocked"],
    ["Candidate changed", "blocked"],
    ["Base or PR changed", "blocked"],
    ["Release CI", "failed"],
    ["Release CI", "blocked"],
    ["Review requested", "blocked"],
    ["Branches moved", "blocked"],
    ["Merge rejected", "blocked"],
  ] as const) {
    const text = helpers.formatReleaseReason({ state, message: legacy });
    expect(text).not.toBe(legacy);
    expect(text.length).toBeGreaterThan(15);
  }
  expect(
    helpers.formatReleaseReason({ state: "blocked", message: "Timeout in checking" }),
  ).toContain("Validando CI");
  expect(
    helpers.formatReleaseReason({ state: "failed", message: "Production deployment failed" }),
  ).toContain("Falló el despliegue");

  // Onboarding delivery tokens and errors render in Spanish without raw tokens/HTTP traces
  for (const token of ["sent", "pending", "sending", "retry", "unknown"]) {
    const rendered = helpers.formatOnboarding({
      status: "ok",
      routinesReady: true,
      redirectedPRs: 2,
      policyDelivery: token,
    });
    expect(rendered).toContain("Lotes activos");
    expect(rendered).toContain("2 PRs redirigidos");
    expect(rendered).not.toContain(token);
  }
  const invalidWorkspace = helpers.formatOnboarding({
    status: "error",
    errorCode: "invalid_workspace_id",
  });
  expect(invalidWorkspace.cls).toBe("orange");
  expect(invalidWorkspace.text).not.toContain("Invalid workspace ID");
  const legacyHttp = helpers.formatOnboarding("GET branches/main HTTP 404");
  expect(legacyHttp.cls).toBe("orange");
  expect(legacyHttp.text).not.toContain("HTTP 404");
});

const classificationSource = uiText("classification.js");
const batchMapSource = await Bun.file(new URL("./ui/batch-map.js", import.meta.url)).text();
const processingSource = await Bun.file(new URL("./ui/processing.js", import.meta.url)).text();
const resolutionSource = await Bun.file(new URL("./ui/resolution.js", import.meta.url)).text();
const unblockSource = await Bun.file(new URL("./ui/unblock.js", import.meta.url)).text();
const reasonsSource = await Bun.file(new URL("./ui/reasons.js", import.meta.url)).text();
const panelSource = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
const loopsSource = uiText("loops.js");
const selectorSource = uiText("selector.js");

function createPanelHarness(
  initialData: Record<string, any>,
  opts: {
    hash?: string;
    search?: string;
    fetchImpl?: (url: string, init?: any) => Promise<Response>;
    formData?: any;
    manualTimers?: boolean;
    hasDialog?: () => boolean;
    icons?: string[];
  } = {},
) {
  const elements = new Map<string, any>();
  for (const id of opts.icons ?? []) elements.set(id, { id });
  let idReads = 0;
  let listRebuilds = 0;
  let metricsRebuilds = 0;
  let reloads = 0;
  const replaces: string[] = [];

  function makeClassList() {
    const set = new Set<string>();
    return {
      add: (...c: string[]) => {
        for (const x of c) set.add(x);
      },
      remove: (...c: string[]) => {
        for (const x of c) set.delete(x);
      },
      toggle: (c: string, force = !set.has(c)) => {
        if (force) set.add(c);
        else set.delete(c);
        return force;
      },
      contains: (c: string) => set.has(c),
    };
  }

  function setConnected(node: any, connected: boolean) {
    if (!node || typeof node !== "object") return;
    node.isConnected = connected;
    for (const child of node.children ?? []) setConnected(child, connected);
  }

  function matchAttrSelector(node: any, sel: string): boolean {
    if (!node || typeof node !== "object") return false;
    const m = sel.match(/^\[(data-focus-key|aria-label|href)="([^"]*)"\]$/);
    if (!m) return false;
    const [, attr, val] = m;
    if (attr === "data-focus-key") return node.dataset?.focusKey === val;
    if (attr === "href") return node.href === val || node.getAttribute?.("href") === val;
    return node.getAttribute?.(attr) === val;
  }

  function findInTree(root: any, sel: string): any {
    if (!root || typeof root !== "object") return null;
    for (const child of root.children ?? []) {
      if (matchAttrSelector(child, sel)) return child;
      const found = findInTree(child, sel);
      if (found) return found;
    }
    return null;
  }

  function makeElement(id = "", tag = "div") {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, { fn: (e?: any) => void; once?: boolean }[]>();
    const options: any[] = [];
    const el: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      value: "",
      validity: { valid: true },
      get valueAsNumber() {
        return Number(this.value);
      },
      setCustomValidity(_msg: string) {},
      get elements() {
        const named: Record<string, any> = {};
        const visit = (node: any) => {
          if (!node || typeof node !== "object") return;
          if (node.name) named[node.name] = node;
          for (const child of node.children ?? []) visit(child);
        };
        visit(this);
        return named;
      },
      dataset: {} as Record<string, string>,
      children: [] as any[],
      classList: makeClassList(),
      parentElement: { hidden: false },
      get firstElementChild() {
        if (!this._first) this._first = makeElement("", "span");
        return this._first;
      },
      get lastElementChild() {
        for (let i = this.children.length - 1; i >= 0; i--) {
          if (typeof this.children[i] === "object" && this.children[i] !== null)
            return this.children[i];
        }
        if (!this._last) this._last = makeElement("", "span");
        return this._last;
      },
      get selectedOptions() {
        const match = options.find((o) => o.value === this.value);
        return [{ text: match?.text || this.value || "Todos" }];
      },
      get selectedIndex() {
        return options.findIndex((o) => o.value === this.value);
      },
      add(opt: any) {
        if (!options.length && !this.value) this.value = opt.value;
        options.push(opt);
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n && typeof n === "object") n._parent = this;
          this.children.push(n);
        }
      },
      insertBefore(node: any, _ref: any) {
        if (node && typeof node === "object") node._parent = this;
        this.children.push(node);
        return node;
      },
      remove() {
        if (this._parent?.children) {
          const idx = this._parent.children.indexOf(this);
          if (idx >= 0) this._parent.children.splice(idx, 1);
        }
      },
      replaceChildren(...nodes: any[]) {
        for (const prev of this.children) {
          if (prev && typeof prev === "object") {
            prev._parent = null;
            setConnected(prev, false);
          }
        }
        this.children = [...nodes];
        for (const n of nodes) {
          if (n && typeof n === "object") {
            n._parent = this;
            setConnected(n, this.isConnected);
          }
        }
        if (id === "list") listRebuilds++;
        if (id === "metrics") metricsRebuilds++;
      },
      contains(node: any) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur._parent ?? null;
        }
        return false;
      },
      closest(sel: string) {
        if (sel !== "[hidden]") return null;
        let cur: any = this;
        while (cur) {
          if (cur.hidden) return cur;
          cur = cur._parent ?? null;
        }
        return null;
      },
      addEventListener(type: string, fn: (e?: any) => void, eventOpts?: { once?: boolean }) {
        const list = listeners.get(type) ?? [];
        list.push({ fn, once: eventOpts?.once });
        listeners.set(type, list);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      hasAttribute(k: string) {
        return attrs.has(k);
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      querySelector(sel?: string) {
        if (sel === ".notice-action") {
          return (
            this.children.find(
              (c: any) => typeof c?.className === "string" && c.className.includes("notice-action"),
            ) ?? null
          );
        }
        if (sel && /^\[(data-focus-key|aria-label|href)="[^"]*"\]$/.test(sel)) {
          return findInTree(this, sel);
        }
        return makeElement();
      },
      querySelectorAll(sel = "") {
        const tags = new Set(
          sel
            .split(",")
            .map((s) => s.trim().toUpperCase())
            .filter((s) => /^[A-Z]+$/.test(s)),
        );
        if (!tags.size) return [];
        const out: any[] = [];
        const visit = (node: any) => {
          if (!node || typeof node !== "object") return;
          for (const child of node.children ?? []) {
            if (child && typeof child === "object") {
              if (tags.has(child.tagName)) out.push(child);
              visit(child);
            }
          }
        };
        visit(this);
        return out;
      },
      getBoundingClientRect() {
        return { top: 0 };
      },
      scrollIntoView() {},
      focus() {
        document.activeElement = this;
      },
      click() {
        this.onclick?.({ target: { closest: () => null } });
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.onclose?.();
        const list = listeners.get("close");
        if (list) {
          const remaining = list.filter((entry) => !entry.once);
          listeners.set("close", remaining);
          for (const entry of list) entry.fn();
        }
      },
    };
    return el;
  }

  const docListeners = new Map<string, ((e: any) => void)[]>();
  const document: any = {
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML" },
    hidden: false,
    activeElement: null,
    getElementById(id: string) {
      idReads++;
      if (id.startsWith("i-")) return elements.get(id) ?? null;
      if (!elements.has(id)) {
        const created = makeElement(id);
        elements.set(id, created);
        if (id.startsWith("loop-") && id !== "loop-panel" && id !== "loop-settings") {
          if (!elements.has("loop-panel")) elements.set("loop-panel", makeElement("loop-panel"));
          elements.get("loop-panel").append(created);
        }
      }
      return elements.get(id);
    },
    createElement(tag: string) {
      return makeElement("", tag);
    },
    createElementNS(_ns: string, tag: string) {
      return makeElement("", tag);
    },
    querySelector(selector: string) {
      if (selector === "dialog[open]") {
        if (opts.hasDialog?.()) return makeElement("", "dialog");
        for (const id of ["detail", "help", "modal"]) {
          const dialogEl = elements.get(id);
          if (dialogEl?.open) return dialogEl;
        }
        return null;
      }
      if (/^\[(data-focus-key|aria-label|href)="[^"]*"\]$/.test(selector)) {
        for (const root of elements.values()) {
          if (matchAttrSelector(root, selector)) return root;
          const found = findInTree(root, selector);
          if (found) return found;
        }
        return null;
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type: string, handler: (e: any) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(handler);
      docListeners.set(type, list);
    },
  };

  const windowObj: any = {
    onhashchange: null,
    scrollTo() {},
  };
  const locationObj: any = {
    hash: opts.hash ?? "#resumen",
    search: opts.search ?? "",
    replace(url: string) {
      replaces.push(url);
    },
    reload() {
      reloads++;
    },
  };
  const historyCalls: string[] = [];
  const historyObj = {
    replaceState(_state: unknown, _title: string, url: string) {
      historyCalls.push(url);
      const parsed = new URL(url, origin);
      locationObj.search = parsed.search;
      locationObj.hash = parsed.hash;
    },
  };

  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const fakeSetTimeout = (fn: () => void, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id: number) => {
    timers.delete(id);
  };

  class FakeOption {
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  class FakeFormData {
    private entries: [string, string][];
    constructor(form: any) {
      const out: [string, string][] = [];
      const visit = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (
          (node.tagName === "INPUT" || node.tagName === "SELECT" || node.tagName === "TEXTAREA") &&
          node.name &&
          !node.disabled
        ) {
          out.push([node.name, String(node.value ?? "")]);
        }
        for (const child of node.children ?? []) visit(child);
      };
      visit(form);
      this.entries = out;
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  const fn = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    `${classificationSource}
    ${batchMapSource}
    ${loopsSource}
    ${selectorSource}
    ${processingSource}
    ${resolutionSource}
    ${unblockSource}
    ${reasonsSource}
    ${panelSource}
    return {
      refresh,
      metrics,
      display,
      displayList,
      reviewNode,
      batchMap,
      modelLabel,
      paginate,
      batchDetail,
      prDetail,
      resetFilters,
      mode,
      showStatus,
      healthDetail,
      openHelp,
      showDetail,
      confirmMerge,
      confirmReview,
      resolutionDialog,
      fetchDashboard,
      fetchDetail,
      batchDetail,
      prDetail,
      modalRetryForm,
      releaseNotes,
      releaseDetail,
      editReleasePolicy,
      showReleases,
      submitMutation,
      restoreDetailFocus,
      loopPanel,
      getData: () => data,
      getPage: () => page,
      setPage: (p) => { page = p; },
      setCategory: (c) => { category = c; },
      getLastPayload: () => lastPayload,
      getSearchTimer: () => searchTimer,
      getDetailAbort: () => detailAbort,
      getDetailSeq: () => detailSeq,
      getDetailBeforeClose: () => detailBeforeClose,
    };`,
  );

  const rawAllRows = initialData._allRows ?? [];
  const extraRows = (initialData.rows ?? []).filter(
    (r: any) => !rawAllRows.some((x: any) => x.repo === r.repo && x.num === r.num),
  );
  const allRows = rawAllRows.length ? [...rawAllRows, ...extraRows] : (initialData.rows ?? []);
  const allBatches = initialData._allBatches ?? initialData.batches ?? [];
  const enabledRepos = new Set<string>(initialData.repos ?? []);
  const defaultFetch = async (url: string) => {
    const u = new URL(url, origin);
    if (u.pathname === "/dashboard/batches") {
      return Response.json(
        queryBatches(allBatches, allRows, u.searchParams, initialData.stopped ?? []),
      );
    }
    if (u.pathname === "/dashboard/batch") {
      const id = u.searchParams.get("id") ?? "";
      const detail = batchDetailData(id, allBatches, allRows);
      return detail ? Response.json(detail) : new Response("Not found", { status: 404 });
    }
    if (u.pathname === "/dashboard/prs") {
      return Response.json(queryPRs(allRows, allBatches, u.searchParams, enabledRepos));
    }
    return new Response(JSON.stringify(initialData));
  };

  const api = fn(
    structuredClone(initialData),
    document,
    windowObj,
    locationObj,
    historyObj,
    opts.fetchImpl ?? defaultFetch,
    opts.formData ?? FakeFormData,
    FakeOption,
    { escape: (s: string) => s },
    opts.manualTimers ? fakeSetTimeout : setTimeout,
    opts.manualTimers ? fakeClearTimeout : clearTimeout,
    () => 0,
  );

  return {
    api,
    document,
    window: windowObj,
    location: locationObj,
    elements,
    timers,
    historyCalls,
    docListeners,
    get idReads() {
      return idReads;
    },
    resetIdReads() {
      idReads = 0;
    },
    get listRebuilds() {
      return listRebuilds;
    },
    resetListRebuilds() {
      listRebuilds = 0;
    },
    get metricsRebuilds() {
      return metricsRebuilds;
    },
    get reloads() {
      return reloads;
    },
    replaces,
  };
}

function sampleSnapshot(overrides: Record<string, any> = {}) {
  const now = Date.now();
  const baseRows = overrides.rows ?? [
    {
      repo,
      num: 101,
      sha: "aaaa111",
      title: "Add kanji practice filter",
      updated: new Date(now - 2 * 3600000).toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
      modified: false,
      rejected: false,
      integrated: false,
      draft: false,
      batchId: "batch-1",
      batch: 201,
      preliminary: { level: "standard", reasons: [] },
    },
    {
      repo: "spoty-stats",
      num: 102,
      sha: "bbbb222",
      title: "Optimize artist chart",
      updated: new Date(now - 40 * 86400000).toISOString(),
      state: "CLOSED",
      base: "main",
      reviewed: true,
      modified: true,
      rejected: false,
      integrated: true,
      draft: false,
      preliminary: { level: "complex", reasons: ["large-diff"] },
    },
  ];
  const baseBatches = overrides.batches ?? [
    {
      id: "batch-1",
      repo,
      state: "checking",
      attempt: 1,
      started: now - 3600000,
      pr: 201,
      verdict: "ok",
      review: { model: "sonnet", reasons: [], lines: 40, files: 2 },
      items: [
        {
          pr: 101,
          sha: "aaaa111",
          files: 2,
          classification: { level: "standard", reasons: [], lines: 40 },
        },
      ],
    },
  ];
  const prRepos = overrides.prRepos ?? [repo, "spoty-stats"];
  const repos = overrides.repos ?? [repo, "spoty-stats"];
  const stopped = overrides.stopped ?? [];
  const initialBatches = queryBatches(baseBatches, baseRows, new URLSearchParams(), stopped);
  const currentBatches = queryBatches(
    baseBatches,
    baseRows,
    new URLSearchParams({ latest: "1" }),
    stopped,
  );
  const initialPRs = queryPRs(
    baseRows,
    baseBatches,
    new URLSearchParams({ integrated: "0" }),
    new Set<string>(repos),
  );
  return {
    _allRows: baseRows,
    _allBatches: baseBatches,
    rowsTotal: initialPRs.total,
    unmergedTotal: initialPRs.unmergedTotal,
    integratedTotal: initialPRs.integratedTotal,
    prBatches: initialPRs.batches,
    batchesTotal: initialBatches.total,
    currentBatches: currentBatches.items,
    currentBatchesTotal: currentBatches.total,
    unblockTargets: currentBatches.unblockTargets,
    unblockCount: currentBatches.unblockCount,
    summary: computeSummary(prRepos, baseRows, baseBatches),
    processingCounts: computeProcessingCounts(prRepos, baseRows, baseBatches),
    charts: computeCharts(prRepos, baseRows, now),
    batchRepos: [repo, "spoty-stats"],
    quota: {
      limit: 50,
      used: 2,
      remaining: 48,
      paused: false,
      revision: 1,
      batchSize: 5,
      maxBatchSize: 15,
      parallelBatches: 2,
      activeRepos: [],
      caps: {},
      counts: {},
    },
    stopped,
    onboarding: {},
    stamps: [
      { repo, stamp: new Date(now - 120000).toISOString() },
      { repo: "spoty-stats", stamp: new Date(now - 120000).toISOString() },
    ],
    worker: { healthy: true, updated: now - 60000 },
    repos,
    prRepos,
    loopRepos: [],
    publish: [repo],
    releases: [],
    csrf: "csrf-token-1",
    ...overrides,
    rows: initialPRs.items,
    batches: initialBatches.items,
  };
}

function sampleLoopSolutions() {
  const first = {
    key: "first",
    rank: 1,
    title: "Opción original",
    problem: "Foco de la tarjeta",
    goals: ["g"],
    insights: ["i"],
    updated: 1,
    risk: "LOW",
    advice: { verdict: "reject", reason: "Ya tiene un PR.", pr: 24 },
  };
  return [
    first,
    {
      ...first,
      key: "alt",
      title: "Alternativa",
      rank: 2,
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    { ...first, key: "another", insights: ["j"], problem: "Teclado", updated: 2 },
  ];
}

async function loopPanel(
  solutions = sampleLoopSolutions(),
  { initialOffline = false, tasks = [] as any[], waiting = [] as WaitingInsight[] } = {},
) {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        tasks,
        waiting,
        goals: [{ id: "g", title: "Foco" }],
        solutions,
      },
    ],
  };
  let offline = initialOffline;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url !== "/dashboard/loops") return Response.json(snapshot);
      return offline ? new Response(null, { status: 503 }) : Response.json(board);
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string")
      .join(" ");
  return {
    h,
    get,
    nodes,
    text,
    board,
    solutions,
    disconnect: () => {
      offline = true;
    },
    reconnect: () => {
      offline = false;
    },
  };
}

test("Loops counts waiting insights without start controls and keeps review PRs out of history", async () => {
  const title = "Unbounded scans on batches slow worker and dashboard";
  const problem = "Five backend modules duplicate bounded concurrency helpers";
  const waiting = [{ id: "wait", title, goals: ["g"], updated: 42 }];
  const tasks = [
    {
      id: "done",
      title: "Extract shared concurrency utility",
      problem,
      goals: ["g"],
      insights: ["health"],
      state: "COMPLETED",
      updated: 12,
      pr: 85,
      readyForReview: true,
    },
  ];
  const { get, nodes, text } = await loopPanel(sampleLoopSolutions(), { waiting, tasks });
  const list = () => nodes(get("loop-list"));
  expect(get("loop-count").textContent).toBe("3 sugerencias");
  expect(get("loop-select").children[1].children[0].text).toBe("Foco (3)");
  expect(list().filter((n) => n.type === "checkbox")).toHaveLength(2);
  nodes(get("loop-advisor"))
    .find((n) => n.dataset?.focusKey === "loop-verdict:waiting")
    .click();
  expect(get("loop-count").textContent).toBe("1 sugerencia");
  expect(text(get("loop-list"))).toContain(title);
  expect(text(get("loop-list"))).not.toContain("Iniciar");
  expect(get("loop-selection").hidden).toBeTrue();
  expect(list().some((n) => n.type === "checkbox")).toBeFalse();
  expect(list().find((n) => n.tagName === "A").href).toBe(
    "https://stitch.google.com/loop/franprince/" + repo + "/loops/g/insights/wait",
  );
  list()
    .find((n) => n.className === "loop-name")
    .click();
  expect(text(get("detail-content"))).toContain("Todavía no hay una solución disponible");
  get("loop-tabs").children[2].click();
  expect(get("loop-metric").textContent).toBe("PRs por revisar");
  expect(get("loop-select").children[1].children[0].text).toBe("Foco (1)");
  expect(text(get("loop-list"))).toContain(problem);
  expect(list().find((n) => n.tagName === "A").href).toEndWith("/pull/85");
  get("loop-search").value = "shared concurrency";
  get("loop-search").oninput();
  expect(text(get("loop-list"))).toContain(problem);
  get("loop-search-clear").click();
  get("loop-tabs").children[3].click();
  expect(get("loop-count").textContent).toBe("0 tareas");
});

test("Loops highlights the suggested alternative and explains the user's choice before starting", async () => {
  const { get, nodes, text } = await loopPanel();
  expect(get("loop-count").textContent).toBe("2 sugerencias");
  expect(text(get("loop-list"))).toContain("Sin coincidencias.");
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  const detail = get("detail-content");
  const choice = nodes(detail).find((e) => e.tagName === "SELECT");
  expect(choice.value).toBe("alt");
  expect(text(detail)).toContain("Sin coincidencias.");
  choice.value = "first";
  choice.onchange();
  expect(text(detail)).toContain("Ya tiene un PR.");
  expect(text(detail)).not.toContain("Sin coincidencias.");
  expect(nodes(detail).find((e) => e.tagName === "A").href).toBe(
    "https://github.com/franprince/" + repo + "/pull/24",
  );
});

test("advisor filters count suggestions once and drop picks when a refresh changes the advice", async () => {
  const { h, get, nodes, text, solutions } = await loopPanel();
  const filters = () => nodes(get("loop-advisor")).filter((n) => n.tagName === "BUTTON");
  const suggested = filters().find((b) => text(b).includes("Sugeridas"));
  expect(suggested.getAttribute("aria-label")).toBe("Sugeridas (1)");
  suggested.click();
  expect(get("loop-count").textContent).toBe("1 sugerencia");
  expect(text(get("loop-list"))).not.toContain("Teclado");
  const pick = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  pick.checked = true;
  pick.onchange();
  expect(get("loop-selection").hidden).toBeFalse();
  solutions[1].advice = { verdict: "review", reason: "En pausa." };
  await h.api.refresh();
  expect(get("loop-selection").hidden).toBeTrue();
  expect(get("loop-count").textContent).toBe("0 sugerencias");
  filters()
    .find((b) => text(b).includes("Descartar"))
    .click();
  expect(text(get("loop-list"))).toContain("Teclado");
  get("loop-search").value = "tarjeta";
  get("loop-search").oninput();
  expect(get("loop-count").textContent).toBe("0 sugerencias");
  get("loop-tabs").children[1].click();
  expect(get("loop-advisor").hidden).toBeTrue();
});

test("a failed Loop refresh never presents a cached suggestion as current advice", async () => {
  const { h, get, text, disconnect } = await loopPanel();
  expect(text(get("loop-list"))).toContain("Sin coincidencias.");
  disconnect();
  await h.api.refresh();
  expect(text(get("loop-alerts"))).toContain("No se pudieron actualizar");
  expect(text(get("loop-list"))).not.toContain("Sin coincidencias.");
  expect(get("loop-advisor").hidden).toBeTrue();
});

test("returning to Loops refreshes the advice before offering tasks", async () => {
  const { h, get, solutions, text } = await loopPanel();
  h.location.hash = "#prs";
  h.window.onhashchange();
  solutions[1].advice = { verdict: "stale", reason: "Esperá la actualización de GitHub." };
  h.location.hash = "#loops";
  h.window.onhashchange();
  expect(text(get("loop-list"))).not.toContain("Sin coincidencias.");
  await h.api.refresh();
  expect(text(get("loop-list"))).toContain("Esperá la actualización de GitHub.");
});

test("safe bulk select in Todas selects only Sugerida rows and keeps Seleccionar todas for explicit filters or all-suggested lists", async () => {
  const mixed = [
    {
      key: "s1",
      rank: 1,
      title: "Solución segura 1",
      problem: "Orden del foco",
      summary: "Mantener el foco.",
      goals: ["g"],
      insights: ["i1"],
      updated: 3,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "s2",
      rank: 1,
      title: "Solución segura 2",
      problem: "Anuncio de progreso",
      summary: "Informar al lector.",
      goals: ["g"],
      insights: ["i2"],
      updated: 2,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "r1",
      rank: 1,
      title: "Reutilizar lista",
      problem: "Tiempos de carga",
      summary: "Evitar consulta.",
      goals: ["g"],
      insights: ["i3"],
      updated: 1,
      risk: "MEDIUM",
      advice: { verdict: "review", reason: "Tiene un PR con conflictos.", pr: 264 },
    },
    {
      key: "x1",
      rank: 1,
      title: "Aumentar contraste",
      problem: "Lectura del menú",
      summary: "Subir contraste.",
      goals: ["g"],
      insights: ["i4"],
      updated: 0,
      risk: "LOW",
      advice: { verdict: "reject", reason: "PR integrado.", pr: 316 },
    },
  ];
  const { get, nodes, text } = await loopPanel(mixed);
  const bulkBtn = () => nodes(get("loop-selection")).find((n) => n.tagName === "BUTTON");
  expect(text(bulkBtn())).toBe("Seleccionar sugeridas (2)");
  bulkBtn().click();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");
  const checkboxes = nodes(get("loop-list")).filter((n) => n.type === "checkbox");
  expect(checkboxes.map((c) => c.checked)).toEqual([true, true, false, false]);

  // Clear selection and switch to explicit Descartar filter (with 2 reject items) -> Seleccionar todas
  const twoRejects = [
    mixed[3],
    {
      ...mixed[3],
      key: "x2",
      insights: ["i5"],
      problem: "Otro duplicado",
    },
  ];
  const onlyRejects = await loopPanel(twoRejects);
  // In Todas with zero suggest rows, bulk select is hidden so Descartar rows are never bulk-selected by default.
  expect(onlyRejects.get("loop-selection").hidden).toBeTrue();
  const rejectFilter = onlyRejects
    .nodes(onlyRejects.get("loop-advisor"))
    .find((n) => n.tagName === "BUTTON" && onlyRejects.text(n).includes("Descartar"));
  rejectFilter.click();
  const explicitBulk = onlyRejects
    .nodes(onlyRejects.get("loop-selection"))
    .find((n) => n.tagName === "BUTTON");
  expect(onlyRejects.text(explicitBulk)).toBe("Seleccionar todas");

  // All-suggested list in Todas keeps Seleccionar todas.
  const allSuggested = await loopPanel([mixed[0], mixed[1]]);
  const allBulk = allSuggested
    .nodes(allSuggested.get("loop-selection"))
    .find((n) => n.tagName === "BUTTON");
  expect(allSuggested.text(allBulk)).toBe("Seleccionar todas");
});

test("confirmation warns about unverified choices until the user chooses a verified alternative", async () => {
  const solutions = sampleLoopSolutions();
  solutions[0].advice = { verdict: "stale", reason: "Esperá la actualización de GitHub." };
  const { get, nodes, text } = await loopPanel(solutions);
  nodes(get("loop-list"))
    .find((node) => node.className === "loop-name")
    .click();
  const detail = get("detail-content");
  const select = nodes(detail).find((node) => node.tagName === "SELECT");
  const warning = nodes(detail).find((node) => node.className === "loop-warning flex");
  expect(warning.hidden).toBeTrue();
  select.value = "first";
  select.onchange();
  expect(warning.hidden).toBeFalse();
  expect(text(warning)).toContain("1 tarea sin verificar");
  select.value = "alt";
  select.onchange();
  expect(warning.hidden).toBeTrue();
});

test("advisor filter switches preserve manual picks and show hidden-selection indicator", async () => {
  const mixed = [
    {
      key: "s1",
      rank: 1,
      title: "Solución segura",
      problem: "Orden del foco",
      summary: "Mantener el foco.",
      goals: ["g"],
      insights: ["i1"],
      updated: 3,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "r1",
      rank: 1,
      title: "Reutilizar lista",
      problem: "Tiempos de carga",
      summary: "Evitar consulta.",
      goals: ["g"],
      insights: ["i2"],
      updated: 2,
      risk: "MEDIUM",
      advice: { verdict: "review", reason: "PR con conflictos.", pr: 264 },
    },
    {
      key: "x1",
      rank: 1,
      title: "Aumentar contraste",
      problem: "Lectura del menú",
      summary: "Subir contraste.",
      goals: ["g"],
      insights: ["i3"],
      updated: 1,
      risk: "LOW",
      advice: { verdict: "reject", reason: "PR integrado.", pr: 316 },
    },
  ];
  const { get, nodes, text } = await loopPanel(mixed);
  const filterBtn = (label: string) =>
    nodes(get("loop-advisor")).find((n) => n.tagName === "BUTTON" && text(n).includes(label));

  // Pick one Sugerida and one Descartar in Todas view.
  const boxes = nodes(get("loop-list")).filter((n) => n.type === "checkbox");
  boxes[0].checked = true;
  boxes[0].onchange();
  boxes[2].checked = true;
  boxes[2].onchange();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");
  expect(text(get("loop-selection"))).not.toContain("oculta por filtro");

  // Switch to Sugeridas: picks persist and 1 picked item is hidden by filter.
  filterBtn("Sugeridas").click();
  expect(get("loop-selection").hidden).toBeFalse();
  expect(text(get("loop-selection"))).toContain("2 seleccionadas (1 oculta por filtro)");
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");

  // Switch to Revisar: both picked items are hidden by filter.
  filterBtn("Revisar").click();
  expect(text(get("loop-selection"))).toContain("2 seleccionadas (2 ocultas por filtro)");

  // Switch back to Todas: both picks remain checked and hidden indicator disappears.
  filterBtn("Todas").click();
  expect(text(get("loop-selection"))).not.toContain("oculta por filtro");
  const afterBoxes = nodes(get("loop-list")).filter((n) => n.type === "checkbox");
  expect(afterBoxes.map((c) => c.checked)).toEqual([true, false, true]);
});

test("guarded confirm modal sorts risk-first, warns on Descartar/Revisar, and supports inline removal", async () => {
  const mixed = [
    {
      key: "s1",
      rank: 1,
      title: "Mantener el foco",
      problem: "Orden del foco",
      summary: "Foco dentro de la tarjeta.",
      goals: ["g"],
      insights: ["i1"],
      updated: 3,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "r1",
      rank: 1,
      title: "Reutilizar lista",
      problem: "Tiempos de carga",
      summary: "Evitar consulta.",
      goals: ["g"],
      insights: ["i2"],
      updated: 2,
      risk: "MEDIUM",
      advice: { verdict: "review", reason: "PR con conflictos.", pr: 264 },
    },
    {
      key: "x1",
      rank: 1,
      title: "Aumentar contraste",
      problem: "Lectura del menú",
      summary: "Subir contraste.",
      goals: ["g"],
      insights: ["i3"],
      updated: 1,
      risk: "LOW",
      advice: { verdict: "reject", reason: "PR integrado.", pr: 316 },
    },
  ];
  const { get, nodes, text } = await loopPanel(mixed);
  for (const box of nodes(get("loop-list")).filter((n) => n.type === "checkbox")) {
    box.checked = true;
    box.onchange();
  }
  const startSelection = nodes(get("loop-selection")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Iniciar selección (3)"),
  );
  startSelection.click();

  const detail = get("detail-content");
  const form = nodes(detail).find((n) => n.tagName === "FORM");
  const choices = () => nodes(detail).filter((n) => n.className === "loop-choice");
  const warning = () => nodes(detail).find((n) => n.className.includes("loop-warning"));
  const submitBtn = () =>
    nodes(detail).find((n) => n.tagName === "BUTTON" && n.className.includes("primary"));
  const heading = () => detail.children[0];

  // Risk-first ordering: Descartar -> Revisar -> Sugerida.
  expect(choices().map((c) => text(c))).toEqual([
    expect.stringContaining("Lectura del menú"),
    expect.stringContaining("Tiempos de carga"),
    expect.stringContaining("Orden del foco"),
  ]);
  expect(heading().textContent).toBe("Iniciar 3 tareas");
  expect(submitBtn().textContent).toBe("Iniciar 3 tareas");
  expect(form.elements.confirm.value).toBe("3");
  expect(warning().hidden).toBeFalse();
  expect(text(warning())).toContain("1 tarea marcada para Descartar");
  expect(text(warning())).toContain("1 para Revisar");

  // Click Quitar Descartar (1).
  const dropReject = nodes(warning()).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Quitar Descartar (1)"),
  );
  expect(dropReject.type).toBe("button");
  dropReject.click();

  expect(choices()).toHaveLength(2);
  expect(heading().textContent).toBe("Iniciar 2 tareas");
  expect(submitBtn().textContent).toBe("Iniciar 2 tareas");
  expect(form.elements.confirm.value).toBe("2");
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");
  expect(warning().hidden).toBeFalse();
  expect(text(warning())).toContain("1 tarea marcada para Revisar");
  expect(text(warning())).not.toContain("Quitar Descartar");

  // Remove the Revisar card individually via its Quitar button.
  const removeReview = nodes(choices()[0]).find(
    (n) => n.tagName === "BUTTON" && n.className.includes("loop-choice-remove"),
  );
  expect(removeReview.type).toBe("button");
  removeReview.click();

  expect(choices()).toHaveLength(1);
  expect(heading().textContent).toBe("Iniciar tarea");
  expect(submitBtn().textContent).toBe("Iniciar tarea");
  expect(form.elements.confirm.value).toBe("1");
  expect(warning().hidden).toBeTrue();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");

  // Remove the last card -> closes #detail and updates selection bar.
  const removeLast = nodes(choices()[0]).find(
    (n) => n.tagName === "BUTTON" && n.className.includes("loop-choice-remove"),
  );
  removeLast.click();
  expect(get("detail").open).toBeFalse();
  expect(text(get("loop-selection"))).toContain("Seleccionar sugeridas (1)");
});

test("#loop-search matches visible advisor verdict labels (Sugerida, Revisar, Descartar)", async () => {
  const mixed = [
    {
      key: "s1",
      rank: 1,
      title: "Mantener el foco",
      problem: "Orden del foco",
      summary: "Foco dentro de la tarjeta.",
      goals: ["g"],
      insights: ["i1"],
      updated: 3,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "r1",
      rank: 1,
      title: "Reutilizar lista",
      problem: "Tiempos de carga",
      summary: "Evitar consulta.",
      goals: ["g"],
      insights: ["i2"],
      updated: 2,
      risk: "MEDIUM",
      advice: { verdict: "review", reason: "PR con conflictos.", pr: 264 },
    },
    {
      key: "x1",
      rank: 1,
      title: "Aumentar contraste",
      problem: "Lectura del menú",
      summary: "Subir contraste.",
      goals: ["g"],
      insights: ["i3"],
      updated: 1,
      risk: "LOW",
      advice: { verdict: "reject", reason: "PR integrado.", pr: 316 },
    },
  ];
  const { get, text } = await loopPanel(mixed);
  for (const [query, expectedProblem] of [
    ["Descartar", "Lectura del menú"],
    ["Revisar", "Tiempos de carga"],
    ["Sugerida", "Orden del foco"],
  ] as const) {
    get("loop-search").value = query;
    get("loop-search").oninput();
    expect(get("loop-count").textContent).toBe("1 sugerencia");
    expect(text(get("loop-list"))).toContain(expectedProblem);
    expect(text(get("loop-list"))).not.toContain("No hay resultados");
  }
});

test("pending rows and confirm modal render scope badges, Stitch insight links, option updates, and scope search", async () => {
  const items = [
    {
      key: "opt-small",
      rank: 1,
      title: "Solución chica",
      problem: "Orden del foco",
      summary: "Mantener el foco.",
      goals: ["goal-1"],
      insights: ["ins-1"],
      updated: 4,
      risk: "LOW",
      size: "SMALL",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "opt-large",
      rank: 2,
      title: "Solución grande",
      problem: "Orden del foco",
      summary: "Reescribir la gestión del foco.",
      goals: ["goal-1"],
      insights: ["ins-1"],
      updated: 4,
      risk: "HIGH",
      size: "LARGE",
      advice: { verdict: "review", reason: "Stitch señala riesgo alto." },
    },
    {
      key: "opt-multi",
      rank: 1,
      title: "Optimizar consultas",
      problem: "Latencia en tabla · Caché expirada",
      summary: "Unificar lecturas.",
      goals: ["goal-1"],
      insights: ["ins-a", "ins-b"],
      updated: 3,
      risk: "MEDIUM",
      size: "MEDIUM",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "opt-unknown",
      rank: 1,
      title: "Ajustar espaciado",
      problem: "Espaciado en tarjetas",
      summary: "Normalizar padding.",
      goals: [],
      insights: [],
      updated: 2,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
  ];
  const { get, nodes, text } = await loopPanel(items);
  const rows = nodes(get("loop-list")).filter((n) => n.className.includes("loop-row"));
  expect(rows).toHaveLength(3);

  // Row 1: SMALL scope + LOW risk + Ver en Stitch link.
  expect(text(rows[0])).toContain("Alcance chico");
  expect(text(rows[0])).toContain("Riesgo bajo");
  const row0Link = nodes(rows[0]).find(
    (n) => n.tagName === "A" && n.className.includes("loop-stitch-link"),
  );
  expect(row0Link).toBeDefined();
  expect(text(row0Link)).toContain("Ver en Stitch");
  expect(row0Link.href).toBe(
    "https://stitch.google.com/loop/franprince/nihongo-renshuu/loops/goal-1/insights/ins-1",
  );
  expect(row0Link.target).toBe("_blank");
  expect(row0Link.rel).toBe("noopener noreferrer");

  // Row 2: MEDIUM scope + Ver en Stitch link.
  expect(text(rows[1])).toContain("Alcance medio");
  expect(text(rows[1])).toContain("Riesgo medio");
  const row1Link = nodes(rows[1]).find(
    (n) => n.tagName === "A" && n.className.includes("loop-stitch-link"),
  );
  expect(row1Link.href).toBe(
    "https://stitch.google.com/loop/franprince/nihongo-renshuu/loops/goal-1/insights/ins-a",
  );

  // Row 3: Missing size -> fallback badge; missing goals/insights -> no Stitch link.
  expect(text(rows[2])).toContain("Alcance sin evaluar");
  expect(
    nodes(rows[2]).find((n) => n.tagName === "A" && n.className.includes("loop-stitch-link")),
  ).toBeUndefined();

  // Open confirm modal for row 1 (two options with different scope) and switch options.
  nodes(rows[0])
    .find((n) => n.className === "loop-name")
    .click();
  const detail = get("detail-content");
  const meta = nodes(detail).find((n) => n.className.includes("loop-choice-meta"));
  const choiceLinks = () =>
    nodes(detail).filter((n) => n.tagName === "A" && n.className.includes("loop-choice-link"));
  expect(text(meta)).toContain("Riesgo bajo");
  expect(text(meta)).toContain("Alcance chico");
  expect(choiceLinks()).toHaveLength(1);
  expect(text(choiceLinks()[0])).toContain("Ver sugerencia en Stitch");
  expect(choiceLinks()[0].href).toBe(
    "https://stitch.google.com/loop/franprince/nihongo-renshuu/loops/goal-1/insights/ins-1",
  );
  expect(choiceLinks()[0].target).toBe("_blank");
  expect(choiceLinks()[0].rel).toBe("noopener noreferrer");

  const select = nodes(detail).find((n) => n.tagName === "SELECT");
  select.value = "opt-large";
  select.onchange();
  expect(text(meta)).toContain("Riesgo alto");
  expect(text(meta)).toContain("Alcance grande");

  // Open confirm modal for multi-insight row 2 -> exposes one labeled link per insight.
  nodes(rows[1])
    .find((n) => n.className === "loop-name")
    .click();
  const multiLinks = nodes(detail).filter(
    (n) => n.tagName === "A" && n.className.includes("loop-choice-link"),
  );
  expect(multiLinks).toHaveLength(2);
  expect(text(multiLinks[0])).toContain("Ver sugerencia 1 en Stitch");
  expect(multiLinks[0].href).toBe(
    "https://stitch.google.com/loop/franprince/nihongo-renshuu/loops/goal-1/insights/ins-a",
  );
  expect(text(multiLinks[1])).toContain("Ver sugerencia 2 en Stitch");
  expect(multiLinks[1].href).toBe(
    "https://stitch.google.com/loop/franprince/nihongo-renshuu/loops/goal-1/insights/ins-b",
  );

  // Open confirm modal for row 3 (missing size and missing insights) -> fallback badge, links hidden.
  nodes(rows[2])
    .find((n) => n.className === "loop-name")
    .click();
  expect(text(detail)).toContain("Alcance sin evaluar");
  const linksWrap = nodes(detail).find((n) => n.className.includes("loop-choice-links"));
  expect(linksWrap.hidden).toBeTrue();

  // Client-side search matches localized scope labels.
  for (const [query, expectedProblem] of [
    ["alcance grande", "Orden del foco"],
    ["alcance medio", "Latencia en tabla"],
    ["alcance sin evaluar", "Espaciado en tarjetas"],
  ] as const) {
    get("loop-search").value = query;
    get("loop-search").oninput();
    expect(get("loop-count").textContent).toBe("1 sugerencia");
    expect(text(get("loop-list"))).toContain(expectedProblem);
  }
});

test("stale verdict shows Sin verificar without inflating Revisar and drops stale picks on refresh", async () => {
  const { h, get, nodes, text, solutions } = await loopPanel();
  const filters = () => nodes(get("loop-advisor")).filter((n) => n.tagName === "BUTTON");
  const filterLabels = () => filters().map((b) => b.getAttribute("aria-label"));

  // Fresh data: no Sin verificar chip.
  expect(filterLabels().some((l) => l?.startsWith("Sin verificar"))).toBeFalse();
  expect(filterLabels()).toContain("Revisar (0)");

  // Mark one suggestion stale and verify Sin verificar appears without inflating Revisar.
  solutions[0].advice = { verdict: "stale", reason: "Esperá la actualización de GitHub." };
  solutions[1].advice = { verdict: "stale", reason: "Esperá la actualización de GitHub." };
  await h.api.refresh();
  expect(filterLabels()).toContain("Revisar (0)");
  expect(filterLabels()).toContain("Sin verificar (1)");
  expect(text(get("loop-list"))).toContain("Sin verificar");

  // Select Sin verificar chip, pick the stale suggestion, then refresh to fresh advice.
  filters()
    .find((b) => text(b).includes("Sin verificar"))
    .click();
  expect(get("loop-count").textContent).toBe("1 sugerencia");
  const pick = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  pick.checked = true;
  pick.onchange();
  expect(get("loop-selection").hidden).toBeFalse();

  solutions[1].advice = { verdict: "suggest", reason: "Sin coincidencias." };
  await h.api.refresh();
  // Stale selection drops automatically when verdict changes, and chip stays visible while selected.
  expect(get("loop-selection").hidden).toBeTrue();
  expect(filterLabels()).toContain("Sin verificar (0)");
  expect(get("loop-count").textContent).toBe("0 sugerencias");

  // Help dialog documents Sin verificar.
  filters()
    .find((b) => b.className.includes("loop-help"))
    .click();
  expect(text(get("detail-content"))).toContain("Sin verificar");
});

test("Loops header and alerts surface GitHub freshness, errors, never-synced repos, and paused projects", async () => {
  const { h, get, text, board } = await loopPanel();
  const now = Date.now();
  const project = Object.assign(board.projects[0], {
    githubAt: now - 60_000,
    githubStale: false,
    githubError: "",
    paused: false,
  });

  // Fresh GitHub sync: no stale-sync class and no alerts.
  await h.api.refresh();
  expect(get("stamp").textContent).toContain("GitHub actualizado");
  expect(get("refresh").classList.contains("stale-sync")).toBeFalse();
  expect(text(get("loop-alerts"))).toBe("");

  // Never-synced GitHub (githubAt === 0): shows GitHub sin sincronizar instead of bogus timestamp.
  project.githubAt = 0;
  project.githubStale = true;
  await h.api.refresh();
  expect(get("stamp").textContent).toContain("GitHub sin sincronizar");
  expect(get("refresh").classList.contains("stale-sync")).toBeTrue();
  expect(text(get("loop-alerts"))).toContain(repo + " · GitHub sin sincronizar");

  // Stale GitHub sync with a real timestamp: shows GitHub desactualizado.
  project.githubAt = now - 25 * 60_000;
  project.githubStale = true;
  await h.api.refresh();
  expect(get("stamp").textContent).toContain("GitHub desactualizado");
  expect(get("refresh").classList.contains("stale-sync")).toBeTrue();
  expect(text(get("loop-alerts"))).toContain(repo + " · GitHub desactualizado");

  // GitHub sync error: shows Error de sincronización de GitHub.
  project.githubError = "HTTP 502";
  await h.api.refresh();
  expect(get("stamp").textContent).toContain("GitHub con error");
  expect(get("refresh").classList.contains("stale-sync")).toBeTrue();
  expect(text(get("loop-alerts"))).toContain(
    repo + " · Error de sincronización de GitHub (HTTP 502)",
  );

  // Paused project does not duplicate stale GitHub warnings or toggle stale-sync.
  project.paused = true;
  project.ready = false;
  await h.api.refresh();
  expect(get("refresh").classList.contains("stale-sync")).toBeFalse();
  expect(text(get("loop-alerts"))).toContain(repo + " · En pausa");
  expect(text(get("loop-alerts"))).not.toContain("GitHub");
});

test("healthDetail validates feedback, routes #loop-settings to Límites, unifies pause controls, and matches selector back link", async () => {
  const walk = (node: any, visit: (el: any) => void) => {
    if (!node || typeof node !== "object") return;
    visit(node);
    for (const child of node.children ?? []) walk(child, visit);
  };
  const findAll = (root: any, pred: (el: any) => boolean) => {
    const out: any[] = [];
    walk(root, (el) => {
      if (pred(el)) out.push(el);
    });
    return out;
  };
  const textOf = (node: any): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };

  const snap = sampleSnapshot({
    stopped: [],
    apiQuotas: [
      {
        provider: "GitHub REST",
        at: 1000,
        limits: [{ unit: "pedidos", remaining: 134, limit: 5000, reset: null }],
      },
      { provider: "Stitch", at: 0, limits: [] },
    ],
    loopCapacity: {
      active: 0,
      pending: 0,
      limit: 5,
      revision: 0,
      credit: {
        limit: 48,
        used: 2,
        remaining: 46,
        purposes: {},
        counts: {},
        errors: 0,
        unconfirmed: 0,
      },
      automation: {
        [repo]: { enabled: true, astra: true },
        "spoty-stats": { enabled: true, astra: false },
      },
    },
    quota: {
      limit: 10,
      used: 2,
      remaining: 8,
      paused: false,
      revision: 3,
      caps: {},
      counts: { [repo]: 2 },
      activeRepos: [],
      nextAt: null,
      busySeconds: 30,
      idleSeconds: 120,
      singleMinutes: 60,
      batchSize: 5,
      parallelBatches: 4,
      ranges: {
        busySeconds: [5, 300],
        idleSeconds: [10, 600],
        singleMinutes: [0, 1440],
        batchSize: [1, 10],
        parallelBatches: [1, 8],
        loopLimit: [1, 20],
      },
    },
    selectors: [
      {
        repo,
        mode: "github",
        revision: 0,
        models: ["haiku", "codex"],
        integrations: ["sonnet", "opus"],
        bounds: { complexLines: [1, 5000], complexFiles: [1, 100] },
        defaults: {
          simple: "haiku",
          standard: "codex",
          complex: "codex",
          standardBatch: "sonnet",
          complexBatch: "opus",
          complexLines: 400,
          complexFiles: 8,
        },
        settings: {
          simple: "haiku",
          standard: "codex",
          complex: "codex",
          standardBatch: "sonnet",
          complexBatch: "opus",
          complexLines: 400,
          complexFiles: 8,
        },
      },
    ],
  });
  const h = createPanelHarness(snap);

  // 1. Clicking #worker with a click event never renders <p role="status">undefined</p>.
  h.elements.get("worker").onclick({ type: "click" });
  const detailContent = h.elements.get("detail-content");
  expect(textOf(findAll(detailContent, (el) => el.id === "detail-title")[0])).toBe(
    "Estado del servicio",
  );
  expect(findAll(detailContent, (el) => el.role === "status")).toHaveLength(0);

  // 2. Selector de modelos back button matches modal title and returns to Estado without undefined banner.
  const selectorLink = findAll(
    detailContent,
    (el) => el.tagName === "BUTTON" && textOf(el).includes("Selector de modelos"),
  )[0];
  expect(selectorLink).toBeDefined();
  selectorLink.onclick({ type: "click" });
  const backLink = findAll(
    detailContent,
    (el) => el.tagName === "BUTTON" && el.className.includes("text-link"),
  )[0];
  expect(textOf(backLink)).toBe("← Estado del servicio");
  expect(backLink.getAttribute("aria-label")).toBe("Volver a Estado del servicio");
  backLink.onclick({ type: "click" });
  expect(textOf(findAll(detailContent, (el) => el.id === "detail-title")[0])).toBe(
    "Estado del servicio",
  );
  expect(findAll(detailContent, (el) => el.role === "status")).toHaveLength(0);
  const statusTab = findAll(detailContent, (el) => el.id === "service-tab-status")[0];
  expect(statusTab.getAttribute("aria-selected")).toBe("true");

  // 3. Clicking #loop-settings routes directly to Límites with no undefined banner and only Guardar cambios.
  h.elements.get("detail").open = false;
  h.elements.get("loop-settings").onclick({ type: "click" });
  expect(findAll(detailContent, (el) => el.role === "status")).toHaveLength(0);
  const limitsTab = findAll(detailContent, (el) => el.id === "service-tab-limits")[0];
  expect(limitsTab.getAttribute("aria-selected")).toBe("true");
  const limitsPanel = findAll(detailContent, (el) => el.id === "service-panel-limits")[0];
  expect(findAll(limitsPanel, (el) => el.name === "loopCredit")[0].value).toBe(48);
  expect(findAll(limitsPanel, (el) => el.name?.startsWith("loopMode."))).toHaveLength(0);
  expect(textOf(limitsPanel)).toContain("Sin Astra");
  expect(textOf(limitsPanel)).toContain("134 de 5000 pedidos");
  expect(textOf(limitsPanel)).toContain("Cupo no disponible");
  const limitSubmits = findAll(
    limitsPanel,
    (el) => el.tagName === "BUTTON" && el.type === "submit",
  );
  expect(limitSubmits).toHaveLength(1);
  expect(textOf(limitSubmits[0])).toBe("Guardar cambios");

  // 4. Pausa tab includes Revisiones de PRs with inline confirmation.
  const pausePanel = findAll(detailContent, (el) => el.id === "service-panel-pause")[0];
  const pauseReviewsBtn = findAll(
    pausePanel,
    (el) => el.getAttribute?.("aria-label") === "Pausar Revisiones de PRs",
  )[0];
  const confirmReviewsBtn = findAll(
    pausePanel,
    (el) => el.getAttribute?.("aria-label") === "Confirmar pausa de Revisiones de PRs",
  )[0];
  expect(pauseReviewsBtn).toBeDefined();
  expect(confirmReviewsBtn).toBeDefined();
  expect(confirmReviewsBtn.dataset.action).toBe("pause");

  // 5. During global pause, Revisiones de PRs resume button is disabled while #loop-settings still opens Límites.
  const pausedSnap = structuredClone(snap);
  pausedSnap.stopped = ["*"];
  pausedSnap.quota.paused = true;
  const hPaused = createPanelHarness(pausedSnap);
  hPaused.elements.get("loop-settings").onclick({ type: "click" });
  const pausedContent = hPaused.elements.get("detail-content");
  expect(
    findAll(pausedContent, (el) => el.id === "service-tab-limits")[0].getAttribute("aria-selected"),
  ).toBe("true");
  const pausedPausePanel = findAll(pausedContent, (el) => el.id === "service-panel-pause")[0];
  const resumeReviewsBtn = findAll(
    pausedPausePanel,
    (el) => el.getAttribute?.("aria-label") === "Reanudar Revisiones de PRs",
  )[0];
  expect(resumeReviewsBtn).toBeDefined();
  expect(resumeReviewsBtn.dataset.action).toBe("resume");
  expect(resumeReviewsBtn.disabled).toBeTrue();

  // 6. Backend /dashboard/worker contract supports pause and resume with current limit preserved.
  const { panel, login, send } = setup();
  await login();
  const initial = panel.snapshot("tok");
  const csrf = (await (await send("/data")).json()).csrf;
  const pausedRes = await send(
    "/worker",
    {
      csrf,
      revision: String(initial.quota.revision),
      action: "pause",
    },
    origin,
    { accept: "application/json" },
  );
  expect(pausedRes.status).toBe(200);
  const pausedBody = await pausedRes.json();
  expect(pausedBody.result).toBe("pause");
  expect(pausedBody.snapshot.quota.paused).toBeTrue();

  const resumedRes = await send(
    "/worker",
    {
      csrf: pausedBody.snapshot.csrf,
      revision: String(pausedBody.snapshot.quota.revision),
      action: "resume",
      limit: String(pausedBody.snapshot.quota.limit),
    },
    origin,
    { accept: "application/json" },
  );
  expect(resumedRes.status).toBe(200);
  const resumedBody = await resumedRes.json();
  expect(resumedBody.result).toBe("resume");
  expect(resumedBody.snapshot.quota.paused).toBeFalse();
  expect(resumedBody.snapshot.quota.limit).toBe(initial.quota.limit);
});

test("project counts span pages and project shortcuts discard the map search", async () => {
  const base = sampleSnapshot().rows[0];
  const rows = Array.from({ length: 14 }, (_, i) => ({
    ...base,
    repo: i < 12 ? repo : "spoty-stats",
    num: i + 1,
    batchId: undefined,
    batch: undefined,
    processing: { status: "blocked", reason: "Reintento automático pendiente." },
  }));
  const initial = sampleSnapshot({ rows, batches: [] });
  expect(initial.rows).toHaveLength(10);
  const h = createPanelHarness(initial);
  const get = (id: string) => h.elements.get(id);
  get("search").value = "missing";
  await h.api.displayList();
  expect(get("count").textContent).toBe("0 resultados");
  const buttons = collectNodes(get("project-board"), (n) => n.dataset?.status === "blocked");
  expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
    "Bloqueados · 14",
    repo + " · Bloqueados · 12",
    "spoty-stats · Bloqueados · 2",
  ]);
  expect(get("actionable-pr").disabled).toBeTrue();
  buttons[1].click();
  expect(h.location.hash).toBe("prs");
  h.location.hash = "#prs";
  await h.window.onhashchange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(get("repo").value).toBe(repo);
  expect(get("search").value).toBe("");
  expect(collectText(get("filter-chips"))).toContain("Procesamiento: Bloqueados");
  expect(get("count").textContent).toBe("1–10 de 12 PRs");
  expect(get("overview").hidden).toBeTrue();
});

test("bulk actions overlap queues while open worker integrations stay read-only", async () => {
  const base = { ...sampleSnapshot().rows[0], batch: undefined, batchId: undefined };
  const conflict = {
    ...base,
    conflict: true,
    conflictFix: { result: "ready" },
    processing: { status: "eligible", reason: "Admite revisión con conflictos." },
  };
  const rows = [
    conflict,
    { ...conflict, repo: "spoty-stats" },
    { ...base, num: 102, processing: { status: "manual", reason: "Requiere inspección." } },
    { ...base, num: 103, processing: { status: "blocked", reason: "Espera el CI." } },
    { ...base, num: 201, integration: true, processing: { status: "active", reason: "En CI." } },
    { ...base, num: 202, integration: true, state: "CLOSED" },
  ];
  const snapshot = sampleSnapshot({ rows, batches: [] });
  expect(snapshot.summary[""].actionable).toBe(2);
  expect(snapshot.summary[repo]).toMatchObject({
    open: 3,
    unassigned: 3,
    integrations: 1,
    actionable: 1,
  });
  expect(snapshot.processingCounts[repo]).toMatchObject({ manual: 1, blocked: 1, eligible: 1 });
  for (const state of ["actionable", "integration"]) {
    const h = createPanelHarness(snapshot, { search: "?repo=" + repo });
    const get = (id: string) => h.elements.get(id);
    const shortcut = get(state + "-pr");
    expect(shortcut.hidden).toBeFalsy();
    shortcut.click();
    expect(h.location.hash).toBe("prs");
    h.location.hash = "#prs";
    await h.window.onhashchange();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(get("state").value).toBe(state);
    expect(get("repo").value).toBe(repo);
    expect(get("count").textContent).toBe("1–1 de 1 PR");
    if (state === "integration") {
      expect(collectText(get("list"))).toContain("Integración · Solo lectura");
      expect(get("unblock").hidden).toBeTrue();
    } else {
      expect(get("unblock").lastElementChild.textContent).toBe(1);
      expect(collectText(get("list"))).toContain("#101");
    }
  }
});

test("Resumen links off-page PC checks, Loop status, direct deployments and global limits", () => {
  const sample = sampleSnapshot();
  const at = Date.now();
  const other = "spoty-stats";
  const h = createPanelHarness({
    ...sample,
    currentBatches: [],
    turnBatches: { "batch-1": sample._allBatches[0] },
    turns: [{ repo, status: "pc", batchId: "batch-1", pcUntil: at + 120000 }],
    loopRepos: [repo],
    loopCapacity: {
      active: 1,
      limit: 5,
      projects: { [repo]: { at, goals: 3, optimal: 1, blocked: 1, active: 1 } },
    },
    deployments: {
      [other]: { branch: "develop", automatic: true, status: "done", staleSince: at },
    },
    releaseSettings: { [repo]: { nextAt: at + 300000 } },
  });
  const get = (id: string) => h.elements.get(id);
  const board = get("project-board");
  const text = collectText(board);
  expect(text).toContain("Óptimos 1/3");
  expect(text).toContain("1 bloqueado · 1 tarea en curso");
  expect(text).toContain("CI en PC · no ocupa turno");
  expect(text).toContain("PR #201 · hasta");
  expect(text).toContain("Próxima · ");
  expect(text).toContain("Sin actualizar");
  expect(text).not.toContain("Desplegado");
  expect(collectText(get("global-limits"))).toContain("Lotes0/2");
  get("jump-map").click();
  expect(h.document.activeElement).toBe(get("heading"));
  collectNodes(board, (n) => n.className === "board-loops")[0].click();
  expect(get("repo").value).toBe(repo);
  expect(h.location.hash).toBe("loops");
  collectNodes(board, (n) => n.className === "board-release")
    .at(-1)
    .click();
  expect(get("repo").value).toBe(other);
  expect(h.location.hash).toBe("releases");
});

test("global limits renders unlimited review quota without a warning meter and distinguishes capped states", () => {
  const base = sampleSnapshot();
  const renderQuota = (quota: { limit: number; used: number; remaining: number | null }) => {
    const h = createPanelHarness({
      ...base,
      quota: { ...base.quota, ...quota },
    });
    const limits = h.elements.get("global-limits");
    const reviewItem = collectNodes(
      limits,
      (n) => n.className === "limit flex" && collectText(n).includes("Revisiones · 24 h"),
    )[0];
    const meters = collectNodes(reviewItem, (n) => n.tagName === "METER");
    return { limits, reviewItem, meters };
  };

  const unlimited = renderQuota({ limit: 0, used: 12, remaining: null });
  expect(collectText(unlimited.reviewItem)).toBe("Revisiones · 24 h12 · Sin límite");
  expect(collectText(unlimited.limits)).not.toContain("12/0");
  expect(unlimited.meters).toHaveLength(0);
  expect(collectNodes(unlimited.limits, (n) => n.className === "orange")).toHaveLength(0);

  const unlimitedZero = renderQuota({ limit: 0, used: 0, remaining: null });
  expect(collectText(unlimitedZero.reviewItem)).toBe("Revisiones · 24 h0 · Sin límite");
  expect(unlimitedZero.meters).toHaveLength(0);
  expect(collectNodes(unlimitedZero.limits, (n) => n.className === "orange")).toHaveLength(0);

  const available = renderQuota({ limit: 10, used: 9, remaining: 1 });
  expect(collectText(available.reviewItem)).toBe("Revisiones · 24 h9/10");
  expect(available.meters).toHaveLength(1);
  expect(available.meters[0].className).toBe("purple");
  expect(available.meters[0].value).toBe(9);
  expect(available.meters[0].max).toBe(10);

  const exhausted = renderQuota({ limit: 10, used: 10, remaining: 0 });
  expect(collectText(exhausted.reviewItem)).toBe("Revisiones · 24 h10/10");
  expect(exhausted.meters).toHaveLength(1);
  expect(exhausted.meters[0].className).toBe("orange");
  expect(exhausted.meters[0].value).toBe(10);
  expect(exhausted.meters[0].max).toBe(10);

  const overLimit = renderQuota({ limit: 10, used: 12, remaining: 0 });
  expect(collectText(overLimit.reviewItem)).toBe("Revisiones · 24 h12/10");
  expect(overLimit.meters).toHaveLength(1);
  expect(overLimit.meters[0].className).toBe("orange");
  expect(overLimit.meters[0].value).toBe(12);
  expect(overLimit.meters[0].max).toBe(12);
});

test("project activity preserves Loop metrics, paused batches, and N/A labels", () => {
  const at = Date.now();
  for (const [progress, message, symbol, isPaused] of [
    [undefined, "Sin sincronizar", "#i-clock", false],
    [{ failed: true }, "Error de Stitch", "#i-warning", false],
    [undefined, "En pausa", "#i-pause", true],
  ] as const) {
    const h = createPanelHarness(
      sampleSnapshot({
        loopRepos: [repo],
        stopped: isPaused ? [repo] : [],
        loopCapacity: {
          active: 0,
          limit: 5,
          projects: { [repo]: progress },
        },
        sync: [{ repo, state: "error", error: "GitHub no disponible" }],
      }),
      { icons: ["i-clock", "i-warning", "i-pause"] },
    );
    const board = h.elements.get("project-board");
    const loops = collectNodes(board, (n) => n.className === "board-loops")[0];
    expect(collectText(loops)).toContain(message);
    expect(collectText(loops)).toContain("Ver Loops");
    expect(collectText(loops)).not.toContain("Óptimos");
    expect(collectNodes(loops, (n) => n.getAttribute?.("class") === "goal-ring")).toHaveLength(0);
    expect(collectNodes(loops, (n) => n.tagName === "USE")[0].getAttribute("href")).toBe(symbol);
    expect(collectText(board)).toContain(isPaused ? "Ver pausas" : "Error de GitHub");
  }
  for (const [progress, message, isPaused, expectAge] of [
    [{ at: at - 370000, goals: 3, optimal: 1, blocked: 1 }, "Sin actualizar", false, true],
    [{ at, failed: true, goals: 3, optimal: 1, blocked: 1 }, "Error de Stitch", false, false],
    [
      { at: at - 370000, failed: true, goals: 3, optimal: 1, blocked: 1, active: 1 },
      "Error de Stitch",
      false,
      true,
    ],
    [{ at, goals: 3, optimal: 1, blocked: 1 }, "En pausa", true, false],
    [{ at: at - 370000, goals: 3, optimal: 1, blocked: 1, active: 1 }, "En pausa", true, true],
  ] as const) {
    const base = sampleSnapshot();
    const h = createPanelHarness(
      sampleSnapshot({
        loopRepos: [repo],
        stopped: isPaused ? [repo] : [],
        quota: {
          ...base.quota,
          ranges: {
            limit: [1, 100],
            busySeconds: [5, 300],
            idleSeconds: [10, 600],
            singleMinutes: [0, 1440],
            batchSize: [1, 10],
            parallelBatches: [1, 8],
            loopLimit: [1, 20],
            loopCredit: [1, 100],
          },
        },
        loopCapacity: {
          active: 0,
          limit: 5,
          projects: { [repo]: progress },
        },
        sync: [{ repo, state: "error", error: "GitHub no disponible" }],
      }),
    );
    const board = h.elements.get("project-board");
    const loops = collectNodes(board, (n) => n.className === "board-loops")[0];
    expect(collectText(loops)).toContain("Óptimos 1/3");
    expect(collectText(loops)).toContain(message);
    expect(collectText(loops)).toContain("1 bloqueado");
    expect(loops.getAttribute("aria-label")).toContain("Óptimos 1/3");
    expect(loops.getAttribute("aria-label")).toContain(message);
    expect(collectNodes(loops, (n) => n.getAttribute?.("class") === "goal-ring")).toHaveLength(1);
    const warningNode = collectNodes(loops, (n) => n.className === "board-warning")[0];
    expect(collectText(warningNode)).toContain(message);
    if (expectAge) {
      expect(collectText(warningNode)).toContain("hace 6 min");
      expect(loops.getAttribute("aria-label")).toContain("hace 6 min");
    } else {
      expect(collectText(warningNode)).not.toContain("hace ");
      expect(loops.getAttribute("aria-label")).not.toContain("hace ");
    }
    if (isPaused) {
      const work = collectNodes(board, (n) => n.className === "board-work")[0];
      expect(collectText(work)).toContain("Ver pausas");
      work.click();
      expect(h.elements.get("detail").open).toBeTrue();
      const pauseTab = collectNodes(
        h.elements.get("detail-content"),
        (n) => n.id === "service-tab-pause",
      )[0];
      expect(pauseTab.getAttribute("aria-selected")).toBe("true");
    }
  }
  const sample = sampleSnapshot();
  const pausedBatchHarness = createPanelHarness(
    {
      ...sample,
      stopped: [repo],
      currentBatches: [],
      turnBatches: { "batch-1": sample._allBatches[0] },
      turns: [
        {
          repo,
          status: "active",
          batchId: "batch-1",
          eligible: 0,
          reason: "El proyecto está en pausa.",
        },
      ],
    },
    { icons: ["i-pause", "i-pulse", "i-clock"] },
  );
  const pausedBoard = pausedBatchHarness.elements.get("project-board");
  const pausedWork = collectNodes(pausedBoard, (n) => n.className === "board-work")[0];
  expect(collectText(pausedWork)).toContain("En pausa");
  expect(collectText(pausedWork)).toContain("1 PR → #201");
  expect(collectText(pausedWork)).not.toContain("Ver pausas");
  expect(collectText(pausedWork)).not.toContain("El proyecto está en pausa.");
  expect(pausedWork.getAttribute("aria-label")).toContain("En pausa");
  expect(pausedWork.getAttribute("aria-label")).toContain("1 PR → #201");
  expect(pausedWork.getAttribute("aria-label")).not.toContain("El proyecto está en pausa.");
  expect(collectNodes(pausedWork, (n) => n.tagName === "USE")[0].getAttribute("href")).toBe(
    "#i-pause",
  );
  pausedWork.click();
  expect(pausedBatchHarness.elements.get("detail").open).toBeTrue();
  const batchDetailTitle = collectNodes(
    pausedBatchHarness.elements.get("detail-content"),
    (n) => n.id === "detail-title",
  )[0];
  expect(collectText(batchDetailTitle)).toContain("Lote batch-1");

  const pausedSourcesHarness = createPanelHarness(
    {
      ...sample,
      stopped: ["*"],
      currentBatches: [],
      turnBatches: {
        "batch-2": {
          ...sample._allBatches[0],
          id: "batch-2",
          state: "awaiting",
          pr: undefined,
        },
      },
      turns: [
        {
          repo,
          status: "blocked",
          batchId: "batch-2",
          eligible: 0,
          reason: "El worker está en pausa.",
        },
      ],
    },
    { icons: ["i-pause", "i-pulse", "i-clock"] },
  );
  const pausedSourcesBoard = pausedSourcesHarness.elements.get("project-board");
  const pausedSourcesWork = collectNodes(
    pausedSourcesBoard,
    (n) => n.className === "board-work",
  )[0];
  expect(collectText(pausedSourcesWork)).toContain("En pausa");
  expect(collectText(pausedSourcesWork)).toContain("Sonnet · 1 PR");
  expect(collectText(pausedSourcesWork)).not.toContain("El worker está en pausa.");
  expect(pausedSourcesWork.getAttribute("aria-label")).toContain("En pausa");
  expect(pausedSourcesWork.getAttribute("aria-label")).toContain("Sonnet · 1 PR");
  expect(pausedSourcesWork.getAttribute("aria-label")).not.toContain("El worker está en pausa.");
  expect(collectNodes(pausedSourcesWork, (n) => n.tagName === "USE")[0].getAttribute("href")).toBe(
    "#i-pause",
  );

  const idleRepo = "bookmark-save";
  const idleHarness = createPanelHarness(
    sampleSnapshot({
      repos: [idleRepo],
      prRepos: [idleRepo],
      publish: [],
      loopRepos: [],
      rows: [],
      batches: [],
      postMerge: {},
      deployments: {},
      stamps: [{ repo: idleRepo, stamp: new Date(at).toISOString() }],
    }),
  );
  const idleBoard = idleHarness.elements.get("project-board");
  const naCells = collectNodes(idleBoard, (n) =>
    String(n.className || "")
      .split(" ")
      .includes("board-na"),
  );
  expect(naCells).toHaveLength(4);
  for (const [cell, area, text, hasLoops] of [
    [naCells[0], "Loops", "Sin Loops", true],
    [naCells[1], "Revisión y CI", "Sin actividad", false],
    [naCells[2], "Post-merge", "Sin datos", false],
    [naCells[3], "Última publicación", "Sin releases", false],
  ] as const) {
    const classes = String(cell.className || "").split(" ");
    expect(classes).toContain("board-copy");
    expect(classes).toContain("board-na");
    expect(classes.includes("board-loops")).toBe(hasLoops);
    const areaNode = collectNodes(cell, (n) => n.className === "board-area")[0];
    expect(collectText(areaNode)).toBe(area);
    expect(collectText(cell)).toContain(text);
  }

  const empty = createPanelHarness(
    sampleSnapshot({ prRepos: [], repos: [], stamps: [], rows: [], batches: [] }),
  );
  expect(collectText(empty.elements.get("project-board"))).toContain(
    "No hay proyectos habilitados",
  );
  expect(empty.elements.get("summary").hidden).toBeTrue();
});

test("global capacity survives map filters and links to the exact project queue", async () => {
  const data = sampleSnapshot();
  const other = "spoty-stats";
  const h = createPanelHarness({
    ...data,
    quota: { ...data.quota, activeRepos: [repo] },
    rows: [
      ...data.rows,
      {
        ...data.rows[0],
        num: 103,
        repo: other,
        batchId: undefined,
        processing: { status: "eligible", reason: "Espera otro PR compatible." },
      },
    ],
    turns: [
      { repo, status: "active", batchId: "batch-1", eligible: 0 },
      { repo: other, status: "waiting", eligible: 1, reason: "#103 · Espera otro PR compatible." },
    ],
  });
  const get = (id: string) => h.elements.get(id);
  get("search").value = "missing";
  get("repo").value = repo;
  await get("repo").onchange();
  await new Promise((r) => setTimeout(r, 0));
  expect(get("count").textContent).toBe("0 resultados");
  expect(get("turn-count").textContent).toContain("1/2 lotes activos");
  expect(get("turn-free").textContent).toContain("1 turno libre");
  const [active, waiting] = get("turns").children;
  expect(active.children[1].getAttribute("aria-label")).toContain("Validando CI");
  expect(waiting.lastElementChild.children[0]).toContain("compatible");
  waiting.children[0].lastElementChild.click();
  expect(h.location.hash).toBe("prs");
  // The browser normalizes location.hash before delivering hashchange.
  h.location.hash = "#prs";
  await h.window.onhashchange();
  await new Promise((r) => setTimeout(r, 0));
  expect(get("repo").value).toBe(other);
  expect(get("search").value).toBe("");
  expect(get("filter-chips").children).toHaveLength(1);
  expect(get("filter-chips").children[0].children[0].children[0]).toBe("Procesamiento: Elegibles");
  expect(get("count").textContent).toBe("1–1 de 1 PR");
  expect(get("batch-capacity").hidden).toBeTrue();
});

test("refresh() skips display() on unchanged payloads, updates status, and clears sync error notices", async () => {
  const initial = sampleSnapshot();
  let nextResponse: Response = new Response(JSON.stringify(initial));
  const h = createPanelHarness(initial, {
    manualTimers: true,
    fetchImpl: async () => nextResponse,
  });

  // Initial load builds the list once.
  expect(h.listRebuilds).toBe(1);
  h.resetListRebuilds();

  // Simulate a prior sync error notice.
  const notice = h.elements.get("notice");
  notice.hidden = false;
  notice.dataset.sync = "error";

  // Unchanged payload must NOT rebuild #list, MUST update #stamp and clear sync error.
  h.elements.get("stamp").textContent = "stale-marker";
  await h.api.refresh();
  expect(h.listRebuilds).toBe(0);
  expect(h.elements.get("stamp").textContent).toContain("Sincronizado");
  expect(notice.hidden).toBeTrue();
  expect(notice.dataset.sync).toBeUndefined();

  // Changed payload MUST rebuild #list and update data/lastPayload.
  const updated = sampleSnapshot({
    worker: { healthy: true, updated: Date.now() + 1000 },
  });
  nextResponse = new Response(JSON.stringify(updated));
  await h.api.refresh();
  expect(h.listRebuilds).toBe(1);
  expect(h.api.getData().worker.updated).toBe(updated.worker.updated);
  expect(h.api.getLastPayload()).toBe(JSON.stringify(updated));

  // Subsequent poll with the new unchanged payload skips rebuild again.
  h.resetListRebuilds();
  nextResponse = new Response(JSON.stringify(updated));
  await h.api.refresh();
  expect(h.listRebuilds).toBe(0);
});

test("discarded PRs stay out of normal totals and remain accessible in the explicit closed filters", async () => {
  const { panel } = setup();
  const { worker } = panel;
  const sha = (n: number) => n.toString(16).padStart(40, "0");
  await panel.metrics.sync(repo, (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: 101,
                title: "Open eligible PR",
                state: "OPEN",
                isDraft: false,
                baseRefName: "develop",
                headRefName: "stitch/101",
                headRefOid: sha(101),
                updatedAt: "2026-12-16T02:00:00Z",
                additions: 10,
                deletions: 0,
                files: { totalCount: 1, nodes: [{ path: "src/a.ts", changeType: "MODIFIED" }] },
                labels: { nodes: [] },
                reviews: { totalCount: 0 },
                commits: { totalCount: 1 },
              },
              {
                number: 102,
                title: "Regular closed PR",
                state: "CLOSED",
                isDraft: false,
                baseRefName: "develop",
                headRefName: "stitch/102",
                headRefOid: sha(102),
                updatedAt: "2026-12-16T02:00:00Z",
                additions: 10,
                deletions: 0,
                files: { totalCount: 1, nodes: [{ path: "src/b.ts", changeType: "MODIFIED" }] },
                labels: { nodes: [] },
                reviews: { totalCount: 0 },
                commits: { totalCount: 1 },
              },
              {
                number: 103,
                title: "Discarded closed PR",
                state: "CLOSED",
                isDraft: false,
                baseRefName: "develop",
                headRefName: "stitch/103",
                headRefOid: sha(103),
                updatedAt: "2026-12-16T02:00:00Z",
                additions: 10,
                deletions: 0,
                files: { totalCount: 1, nodes: [{ path: "src/c.ts", changeType: "MODIFIED" }] },
                labels: { nodes: [] },
                reviews: { totalCount: 0 },
                commits: { totalCount: 1 },
              },
            ],
          },
        },
      },
    })) as unknown as typeof fetch);

  worker.save(
    {
      id: "batch-discarded-103",
      repo,
      started: Date.now(),
      attempt: 1,
      state: "hold",
      base_sha: "base",
      items: [{ pr: 103, head_sha: sha(103), paths: ["src/c.ts"] }],
      recovery: [{ pr: 103, sha: sha(103), status: "discarded", reason: "Descartado." }],
    },
    "hold",
  );

  const snap = panel.snapshot("csrf-token");
  expect(snap.unmergedTotal).toBe(2);
  expect(snap.rowsTotal).toBe(2);
  expect(snap.rows.map((r) => r.num)).toEqual([101, 102]);
  expect(snap.processingCounts[""]).toEqual({
    "": 2,
    eligible: 1,
    active: 0,
    blocked: 0,
    manual: 0,
    closed: 1,
  });
  expect(snap.processingCounts[repo]).toEqual(snap.processingCounts[""]);

  const listAll = panel.listPRs(new URLSearchParams({ integrated: "0", hideDiscarded: "1" }));
  expect(listAll.unmergedTotal).toBe(2);
  expect(listAll.total).toBe(2);
  expect(listAll.processingCounts).toEqual(snap.processingCounts[""]);

  for (const filter of ["processing", "state"]) {
    const closed = panel.listPRs(
      new URLSearchParams({ integrated: "0", hideDiscarded: "1", [filter]: "closed" }),
    );
    expect(closed.total).toBe(2);
    expect(closed.items.map((r) => r.num).sort()).toEqual([102, 103]);
  }

  // Initial panel load via snapshotListPage renders matching Sin integrar and Todos counts
  const h = createPanelHarness(snap, {
    hash: "#prs",
    fetchImpl: async (url) => {
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/prs") return Response.json(panel.listPRs(u.searchParams));
      return Response.json(snap);
    },
  });
  await h.api.displayList();
  expect(Number(h.elements.get("unmerged-count").textContent)).toBe(2);
  const chips = Object.fromEntries(
    h.elements
      .get("processing-options")
      .children.map((btn: any) => [btn.dataset.status, btn.lastElementChild.textContent]),
  );
  expect(chips[""]).toBe(2);
  expect(chips.eligible).toBe(1);
  expect(chips.closed).toBe(1);
});

test("metrics() renders server-precomputed Buenos Aires sparklines without client-side Intl.DateTimeFormat calls", () => {
  const realNow = Date.now;
  // Pin to 01:30 UTC (22:30 previous day in America/Argentina/Buenos_Aires, UTC-3)
  // to stress timezone boundary handling near midnight.
  const fixedNow = Date.parse("2026-12-18T01:30:00Z");
  Date.now = () => fixedNow;

  const tzFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
  });
  const expectedDays = Array.from({ length: 14 }, (_, i) =>
    tzFormatter.format(fixedNow - (13 - i) * 86400000),
  );

  // Build rows spanning: inside window, near UTC midnight boundary of day 0,
  // just outside window, 200 days old, invalid date, and missing date.
  const stamps = [
    "2026-12-18T01:15:00Z", // today in BA (2026-12-17 22:15 ART)
    "2026-12-04T03:00:01Z", // start of earliest 14-day bucket in BA (2026-12-04 00:00:01 ART)
    "2026-12-04T02:59:59Z", // 1 second before earliest bucket in BA (2026-12-03 23:59:59 ART)
    "2026-12-03T12:00:00Z", // 14.5 days ago (within 15-day cutoff, outside 14 buckets)
    "2026-06-01T12:00:00Z", // ~200 days old (must skip Intl.DateTimeFormat)
    "not-a-date", // invalid
    "", // missing
  ];

  const rows = stamps.map((updated, idx) => ({
    repo,
    num: idx + 1,
    sha: "sha" + idx,
    title: "PR " + idx,
    updated,
    state: "OPEN",
    base: "develop",
    reviewed: false,
    modified: false,
    rejected: false,
    integrated: false,
    draft: false,
  }));

  const snap = sampleSnapshot({ rows, batches: [] });
  const h = createPanelHarness(snap, { hash: "#resumen", manualTimers: true });

  try {
    h.api.metrics();
  } finally {
    Date.now = realNow;
  }

  // Verify exact counts on the "Abiertos" card match reference days.indexOf(day.format(new Date(r.updated))).
  const expectedCounts = expectedDays.map(() => 0);
  for (const s of stamps) {
    if (!s || Number.isNaN(Date.parse(s))) continue;
    const idx = expectedDays.indexOf(tzFormatter.format(new Date(s)));
    if (idx >= 0) expectedCounts[idx]++;
  }
  const openCard = h.elements.get("metrics").children[0];
  expect(openCard.title).toContain(expectedCounts.join(" · "));
});

test("paginate clamps bounds, ignores in-flight clicks, and displayList manages aria-busy and #unblock stability", async () => {
  const initial = sampleSnapshot();
  const example = initial._allRows[0];
  const rows = Array.from({ length: 25 }, (_, i) => ({
    ...example,
    num: 100 + i,
    state: "OPEN",
    integrated: false,
    conflict: false,
    resolution: { status: "blocked", stopped: false },
  }));
  initial._allRows = rows;
  initial.rows = rows.slice(0, 10);
  initial.rowsTotal = rows.length;
  initial.unmergedTotal = rows.length;
  initial.unblockCount = rows.length;

  const requestedPages: string[] = [];
  let resolveSlow!: (res: Response) => void;
  let holdNext = false;

  const h = createPanelHarness(initial, {
    hash: "#prs",
    fetchImpl: async (url) => {
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/prs") {
        requestedPages.push(u.searchParams.get("page") ?? "");
        if (holdNext) {
          holdNext = false;
          return new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return Response.json(queryPRs(rows, initial._allBatches, u.searchParams));
      }
      return Response.json(initial);
    },
  });

  // Initial snapshot render (page 0 of 3, unblock visible with count 25).
  await h.api.displayList();
  expect(h.api.getPage()).toBe(0);
  expect(h.elements.get("prev").disabled).toBeTrue();
  expect(h.elements.get("next").disabled).toBeFalse();
  expect(h.elements.get("unblock").hidden).toBeFalse();
  expect(h.elements.get("list").getAttribute("aria-busy")).toBeNull();

  // Repeatedly paginating backward on page 0 never goes negative or triggers a fetch.
  h.api.paginate(-1);
  h.api.paginate(-1);
  expect(h.api.getPage()).toBe(0);
  expect(requestedPages).toEqual([]);

  // Start a slow fetch for page 1; verify controls lock, aria-busy="true", and #unblock stays visible but disabled.
  holdNext = true;
  h.api.paginate(1);
  expect(h.api.getPage()).toBe(1);
  expect(h.elements.get("prev").disabled).toBeTrue();
  expect(h.elements.get("next").disabled).toBeTrue();
  expect(h.elements.get("unblock").hidden).toBeFalse();
  expect(h.elements.get("unblock").disabled).toBeTrue();
  expect(h.elements.get("list").getAttribute("aria-busy")).toBe("true");

  // Rapid clicks while in flight are ignored.
  h.api.paginate(-1);
  h.api.paginate(1);
  expect(h.api.getPage()).toBe(1);
  expect(requestedPages).toEqual(["1"]);

  // Resolve slow fetch and verify busy clears and pagination updates.
  const page1Params = new URLSearchParams({ page: "1", pageSize: "10" });
  resolveSlow(Response.json(queryPRs(rows, initial._allBatches, page1Params)));
  await new Promise((r) => setTimeout(r, 0));
  expect(h.elements.get("list").getAttribute("aria-busy")).toBeNull();
  expect(h.elements.get("prev").disabled).toBeFalse();
  expect(h.elements.get("next").disabled).toBeFalse();
  expect(h.elements.get("unblock").disabled).toBeFalse();
});

test("a failed tab and project change keeps the selected tab and filters with an inline error state until retry", async () => {
  const initial = sampleSnapshot();
  let failed = true;
  const h = createPanelHarness(initial, {
    hash: "#prs",
    fetchImpl: async (url) =>
      failed
        ? new Response("error", { status: 500 })
        : Response.json(
            queryPRs(initial._allRows, initial._allBatches, new URL(url, origin).searchParams),
          ),
  });
  await h.api.displayList();
  const metrics = h.metricsRebuilds;
  const renders = h.listRebuilds;
  h.location.hash = "#prs-integrados";
  h.elements.get("repo").value = repo;
  h.api.display();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.location.hash).toBe("#prs-integrados");
  expect(h.elements.get("repo").value).toBe(repo);
  expect(h.listRebuilds).toBe(renders + 1);
  expect(h.metricsRebuilds).toBe(metrics + 1);
  expect(h.elements.get("list").children).toHaveLength(1);
  expect(h.elements.get("list").children[0].className).toBe("empty");
  expect(h.elements.get("count").textContent).toBe("Sin datos");
  expect(h.elements.get("page").textContent).toBe("–");
  const noticeEl = h.elements.get("notice");
  expect(noticeEl.firstElementChild.textContent).toBe("No se pudo cargar la lista.");
  failed = false;
  noticeEl.querySelector(".notice-action").click();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.location.hash).toBe("#prs-integrados");
  expect(h.elements.get("repo").value).toBe(repo);
  expect(h.listRebuilds).toBe(renders + 2);
});

test("displayList preserves search, repo, order, and filters on error and provides a working Reintentar action", async () => {
  const initial = sampleSnapshot();
  const example = initial._allRows[0];
  const rows = Array.from({ length: 15 }, (_, i) => ({
    ...example,
    repo,
    num: 200 + i,
    state: "OPEN",
    integrated: false,
    conflict: false,
    resolution: { status: "blocked", stopped: false },
  }));
  initial._allRows = rows;
  initial.rows = rows.slice(0, 10);
  initial.rowsTotal = rows.length;
  initial.unmergedTotal = rows.length;
  initial.unblockCount = rows.length;

  let failFetch = false;
  let fetchCount = 0;
  const requestedParams: URLSearchParams[] = [];
  const h = createPanelHarness(initial, {
    hash: "#prs",
    fetchImpl: async (url) => {
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/prs") {
        fetchCount++;
        requestedParams.push(u.searchParams);
        if (failFetch) return new Response("error", { status: 500 });
        return Response.json(queryPRs(rows, initial._allBatches, u.searchParams));
      }
      return Response.json(initial);
    },
  });

  await h.api.displayList();
  expect(h.api.getPage()).toBe(0);
  expect(h.elements.get("search").value).toBe("");
  expect(h.elements.get("unblock").hidden).toBeFalse();
  const renders = h.listRebuilds;

  // Trigger a failing fetch after changing search, repo, order, filter dropdown, and page.
  failFetch = true;
  h.elements.get("search").value = "205";
  h.elements.get("repo").value = repo;
  h.elements.get("order").value = "old";
  h.elements.get("state").value = "open";
  h.api.setPage(1);
  await h.api.displayList();

  // Toolbar inputs and active filter chips remain intact while pagination reflects the kept rows.
  expect(h.elements.get("search").value).toBe("205");
  expect(h.elements.get("repo").value).toBe(repo);
  expect(h.elements.get("order").value).toBe("old");
  expect(h.elements.get("state").value).toBe("open");
  expect(h.elements.get("filter-bar").hidden).toBeFalse();
  expect(h.elements.get("filter-chips").children).toHaveLength(1);
  expect(h.listRebuilds).toBe(renders);
  expect(h.api.getPage()).toBe(0);
  expect(h.elements.get("prev").disabled).toBeTrue();
  expect(h.elements.get("next").disabled).toBeFalse();
  expect(h.elements.get("unblock").hidden).toBeFalse();
  expect(h.elements.get("unblock").disabled).toBeFalse();
  expect(h.elements.get("list").getAttribute("aria-busy")).toBeNull();

  // Notice displays a Reintentar button that repeats the failed fetch with preserved inputs.
  const retryBtn = h.elements.get("notice").querySelector(".notice-action");
  expect(retryBtn).not.toBeNull();
  expect(retryBtn.getAttribute("aria-label")).toBe("Reintentar");
  expect(retryBtn.children).toContain("Reintentar");

  failFetch = false;
  retryBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(fetchCount).toBe(2);
  const retryParams = requestedParams.at(-1);
  expect(retryParams?.get("q")).toBe("205");
  expect(retryParams?.get("repo")).toBe(repo);
  expect(retryParams?.get("order")).toBe("old");
  expect(retryParams?.get("state")).toBe("open");
  expect(retryParams?.get("page")).toBe("1");
  expect(h.elements.get("search").value).toBe("205");
  expect(h.elements.get("repo").value).toBe(repo);
  expect(h.elements.get("order").value).toBe("old");
  expect(h.elements.get("state").value).toBe("open");
  expect(h.elements.get("notice").hidden).toBeTrue();
  expect(h.elements.get("notice").querySelector(".notice-action")).toBeNull();

  // Editing #search after an error invalidates any stale Reintentar callback.
  failFetch = true;
  h.elements.get("search").value = "206";
  await h.api.displayList();
  expect(fetchCount).toBe(3);
  const staleRetryBtn = h.elements.get("notice").querySelector(".notice-action");
  expect(staleRetryBtn).not.toBeNull();

  h.elements.get("search").value = "207";
  h.elements.get("search").oninput();
  h.api.resetFilters();
  failFetch = false;
  staleRetryBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(fetchCount).toBe(3);
});

test("batchDetail and prDetail open #detail immediately with aria-busy loading state and clear it on completion", async () => {
  const initial = sampleSnapshot();
  const batch = {
    id: "abcdef1234567890",
    repo: initial.repos[0] || "nihongo-renshuu",
    state: "done",
    started: Date.now() - 60000,
    items: [],
  };
  const pr = initial._allRows[0];

  let resolveBatch!: (res: Response) => void;
  let resolvePR!: (res: Response) => void;

  const h = createPanelHarness(initial, {
    hash: "#resumen",
    fetchImpl: async (url) => {
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/batch") {
        return new Promise<Response>((resolve) => {
          resolveBatch = resolve;
        });
      }
      if (u.pathname === "/dashboard/pr") {
        return new Promise<Response>((resolve) => {
          resolvePR = resolve;
        });
      }
      return Response.json(initial);
    },
  });

  // Batch detail opens immediately with loading state and aria-busy="true".
  const batchPending = h.api.batchDetail(batch);
  expect(h.elements.get("detail").open).toBeTrue();
  expect(h.elements.get("detail-content").getAttribute("aria-busy")).toBe("true");
  resolveBatch(Response.json({ batch, recoveryNext: {} }));
  await batchPending;
  expect(h.elements.get("detail-content").getAttribute("aria-busy")).toBeNull();

  // PR detail opens immediately with loading state and clears aria-busy even on fallback error.
  const prPending = h.api.prDetail(pr);
  expect(h.elements.get("detail").open).toBeTrue();
  expect(h.elements.get("detail-content").getAttribute("aria-busy")).toBe("true");
  resolvePR(new Response("err", { status: 500 }));
  await prPending;
  expect(h.elements.get("detail-content").getAttribute("aria-busy")).toBeNull();
});

test("panel.css adopts a flex-column dialog shell with pinned header, scroll body, and docked footers", async () => {
  const css = await Bun.file(new URL("./ui/panel.css", import.meta.url)).text();
  expect(css).toMatch(/dialog\s*\{[^}]*max-height:\s*88dvh;[^}]*overflow:\s*hidden;/s);
  expect(css).toMatch(/dialog\[open\]\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s);
  expect(css).toMatch(/\.dialog-header\s*\{[^}]*flex:\s*0 0 auto;[^}]*display:\s*flex;/s);
  expect(css).toMatch(
    /\.dialog-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s,
  );
  const actionsRule = css.match(/(?:^|\n)\.dialog-actions\s*\{([^}]*)\}/s);
  expect(actionsRule).not.toBeNull();
  expect(actionsRule?.[1]).toMatch(/flex:\s*0 0 auto;/);
  expect(actionsRule?.[1]).not.toMatch(/position:\s*sticky/i);
  expect(actionsRule?.[1]).toMatch(/background:\s*var\(--dialog-surface,\s*var\(--panel\)\);/);
  expect(actionsRule?.[1]).toMatch(/border-top:\s*1px solid var\(--line\);/);
  const resolutionBodyRule = css.match(
    /\.dialog-body:has\(\.resolution-panel \.dialog-actions\)\s*\{([^}]*)\}/s,
  );
  expect(resolutionBodyRule).not.toBeNull();
  expect(resolutionBodyRule?.[1]).toMatch(/padding-bottom:\s*0;/);
  expect(resolutionBodyRule?.[1]).toMatch(/scroll-padding-bottom:/);
  const resolutionActionsRule = css.match(
    /\.dialog-body \.resolution-panel \.dialog-actions\s*\{([^}]*)\}/s,
  );
  expect(resolutionActionsRule).not.toBeNull();
  expect(resolutionActionsRule?.[1]).toMatch(/position:\s*sticky;/);
  expect(resolutionActionsRule?.[1]).toMatch(/bottom:\s*0;/);
  expect(resolutionActionsRule?.[1]).toMatch(
    /background:\s*var\(--dialog-surface,\s*var\(--panel\)\);/,
  );
  expect(resolutionActionsRule?.[1]).toMatch(/border-top:\s*1px solid var\(--line\);/);
  const selectorActionsRule = css.match(/\.selector-panel \.selector-actions\s*\{([^}]*)\}/s);
  expect(selectorActionsRule).not.toBeNull();
  expect(selectorActionsRule?.[1]).toMatch(/flex:\s*0 0 auto;/);
  expect(selectorActionsRule?.[1]).not.toMatch(/position:\s*sticky/i);
  expect(selectorActionsRule?.[1]).toMatch(
    /background:\s*var\(--dialog-surface,\s*var\(--panel\)\);/,
  );
  const lowHeightBlock = css.match(/@media\s*\(max-height:\s*\d+px\)\s*\{([\s\S]*?)\n\}/);
  expect(lowHeightBlock).not.toBeNull();
  expect(lowHeightBlock?.[1]).toMatch(/dialog\s*\{[^}]*overflow-y:\s*auto;/s);
  expect(lowHeightBlock?.[1]).toMatch(
    /dialog \.dialog-body[\s\S]*?\{[^}]*flex:\s*0 0 auto;[^}]*overflow:\s*visible;/s,
  );
  expect(lowHeightBlock?.[1]).toMatch(
    /dialog \.dialog-body \.resolution-panel \.dialog-actions\s*\{[^}]*position:\s*static;/s,
  );
  expect(css).toMatch(/#list\[aria-busy="true"\]/);
});

test("selectorDetail renders .modal-feedback inside .selector-actions for preview, save, validation, and error states", async () => {
  type FakeNode = {
    tag: string;
    className: string;
    textContent: string;
    type: string;
    name: string;
    value: string;
    checked: boolean;
    disabled: boolean;
    hidden: boolean;
    isConnected: boolean;
    parentNode: FakeNode | null;
    children: (FakeNode | string)[];
    options: { text: string; value: string; disabled: boolean }[];
    attrs: Map<string, string>;
    onclick?: () => void;
    onchange?: () => void;
    oninput?: () => void;
    onsubmit?: (event: {
      preventDefault: () => void;
      submitter?: { value: string };
    }) => Promise<void>;
    classList: {
      toggle: (cls: string, force?: boolean) => boolean;
      contains: (cls: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    removeAttribute: (k: string) => void;
    remove: () => void;
    add: (opt: { text: string; value: string; disabled: boolean }) => void;
    append: (...nodes: (FakeNode | string)[]) => void;
    replaceChildren: (...nodes: (FakeNode | string)[]) => void;
    querySelector: (sel: string) => FakeNode | null;
    readonly selectedOptions: { text: string; value: string; disabled: boolean }[];
    readonly elements: FakeNode[];
  };

  function makeNode(tag: string, cls = "", ...kids: (FakeNode | string)[]): FakeNode {
    const node: FakeNode = {
      tag,
      className: cls,
      textContent: "",
      type: "",
      name: "",
      value: "",
      checked: false,
      disabled: false,
      hidden: false,
      isConnected: true,
      parentNode: null,
      children: [],
      options: [],
      attrs: new Map(),
      classList: {
        toggle(c: string, force?: boolean) {
          const list = node.className.split(/\s+/).filter(Boolean);
          const has = list.includes(c);
          const next = force ?? !has;
          if (next && !has) list.push(c);
          if (!next && has) list.splice(list.indexOf(c), 1);
          node.className = list.join(" ");
          return next;
        },
        contains(c: string) {
          return node.className.split(/\s+/).includes(c);
        },
      },
      setAttribute(k: string, v: string) {
        node.attrs.set(k, v);
      },
      getAttribute(k: string) {
        return node.attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        node.attrs.delete(k);
      },
      remove() {
        if (node.parentNode) {
          node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
          node.parentNode = null;
        }
      },
      add(opt) {
        if (!node.options.length && !node.value) node.value = opt.value;
        node.options.push(opt);
      },
      append(...items) {
        for (const item of items) {
          if (typeof item === "string") {
            node.textContent += item;
          } else if (item) {
            item.parentNode = node;
            node.children.push(item);
          }
        }
      },
      replaceChildren(...items) {
        for (const child of node.children) {
          if (typeof child !== "string") child.parentNode = null;
        }
        node.children = [];
        node.textContent = "";
        node.append(...items);
      },
      querySelector(sel: string) {
        const clsName = sel.startsWith(".") ? sel.slice(1) : sel;
        const find = (cur: FakeNode): FakeNode | null => {
          for (const child of cur.children) {
            if (typeof child === "string") continue;
            if (child.className.split(/\s+/).includes(clsName)) return child;
            const found = find(child);
            if (found) return found;
          }
          return null;
        };
        return find(node);
      },
      get selectedOptions() {
        const match = node.options.find((o) => o.value === node.value);
        return match ? [match] : [];
      },
      get elements() {
        const out: FakeNode[] = [];
        const visit = (cur: FakeNode) => {
          for (const child of cur.children) {
            if (typeof child === "string") continue;
            if (["input", "select", "button"].includes(child.tag)) out.push(child);
            visit(child);
          }
        };
        visit(node);
        return out;
      },
    };
    node.append(...kids);
    return node;
  }

  class FakeOption {
    disabled = false;
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  class FakeFormData {
    private pairs: [string, string][];
    constructor(form: FakeNode) {
      this.pairs = form.elements
        .filter((f) => f.name && !f.disabled && (f.type !== "checkbox" || f.checked))
        .map((f) => [f.name, f.value]);
    }
    [Symbol.iterator]() {
      return this.pairs[Symbol.iterator]();
    }
  }

  const panelSource = uiText("panel.js");
  const modalMutationHelper = panelSource.slice(
    panelSource.indexOf("function createModalMutation("),
    panelSource.indexOf("function mergeAction("),
  );

  let shownSection: FakeNode | null = null;
  let refreshCount = 0;
  const detailObj = {
    open: true,
    close() {
      detailObj.open = false;
    },
  };
  let nextPostResult: () => Promise<Record<string, unknown>> = async () => ({
    ok: true,
    data: { result: "preview", counts: { opus: 3, sonnet: 2, changed: 1, forced: 1 } },
  });

  const selectorItem = {
    repo,
    mode: "github",
    revision: 1,
    models: ["haiku", "codex", "sonnet", "opus"],
    integrations: ["sonnet", "opus"],
    bounds: { lines: 5000, files: 200 },
    defaults: {
      simple: "haiku",
      standard: "sonnet",
      complex: "opus",
      lines: 300,
      files: 10,
      standardBatch: "sonnet",
      complexBatch: "opus",
    },
    settings: {
      simple: "haiku",
      standard: "sonnet",
      complex: "opus",
      lines: 300,
      files: 10,
      standardBatch: "sonnet",
      complexBatch: "opus",
    },
  };

  const { selectorDetail } = new Function(
    "data",
    "reviewModels",
    "$",
    "el",
    "div",
    "span",
    "button",
    "healthDetail",
    "showDetail",
    "postForm",
    "refresh",
    "Option",
    "FormData",
    `${modalMutationHelper}
    ${selectorSource}
    return { selectorDetail };`,
  )(
    { selectors: [structuredClone(selectorItem)] },
    { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" },
    (id: string) => (id === "detail" ? detailObj : { value: repo }),
    (tag: string, cls = "", ...kids: (FakeNode | string)[]) => makeNode(tag, cls, ...kids),
    (cls = "", ...kids: (FakeNode | string)[]) => makeNode("div", cls, ...kids),
    (cls = "", ...kids: (FakeNode | string)[]) => makeNode("span", cls, ...kids),
    (cls: string, _title: string, onclick: () => void, label: string) => {
      const btn = makeNode("button", cls, label);
      btn.onclick = onclick;
      return btn;
    },
    () => {},
    (_title: string, section: FakeNode) => {
      shownSection = section;
    },
    async () => nextPostResult(),
    async () => {
      refreshCount++;
    },
    FakeOption,
    FakeFormData,
  );

  selectorDetail();
  expect(shownSection).not.toBeNull();
  const root = shownSection!;
  const getForm = () => root.children[2] as FakeNode;
  const getActions = () => root.querySelector(".selector-actions")!;
  const getFeedback = () => root.querySelector(".modal-feedback")!;
  const getStatus = () => root.querySelector(".modal-status")!;
  const getAlert = () => root.querySelector(".modal-alert")!;
  const textOfNode = (n: FakeNode | string): string =>
    typeof n === "string" ? n : n.textContent + n.children.map(textOfNode).join("");

  // Feedback is the first child inside .selector-actions (followed by consent, dirty confirm, reset, preview, save) with status + alert regions.
  const actions = getActions();
  const feedback = getFeedback();
  const status = getStatus();
  const alert = getAlert();
  expect(actions.children[0]).toBe(feedback);
  expect(actions.children.length).toBe(6);
  expect(status.getAttribute("role")).toBe("status");
  expect(alert.getAttribute("role")).toBe("alert");
  expect(textOfNode(status)).toBe("");
  expect(textOfNode(alert)).toBe("");

  // Preview state shows spinner while simulating, then writes simulation summary into role="status".
  let resolvePreview!: () => void;
  nextPostResult = () =>
    new Promise((resolve) => {
      resolvePreview = () =>
        resolve({
          ok: true,
          data: { result: "preview", counts: { opus: 3, sonnet: 2, changed: 1, forced: 1 } },
        });
    });
  const form = getForm().children[0] as FakeNode;
  const previewRun = form.onsubmit!({ preventDefault: () => {}, submitter: { value: "preview" } });
  expect(status.querySelector(".spinner")).not.toBeNull();
  expect(textOfNode(status)).toContain("Simulando…");
  resolvePreview();
  await previewRun;
  expect(actions.children[0]).toBe(feedback);
  expect(status.querySelector(".spinner")).toBeNull();
  expect(textOfNode(status)).toContain("Integración · 5 lotes · Opus 3 · Sonnet 2");
  expect(textOfNode(alert)).toBe("");

  // Validation 400 error writes alert message with role="alert", keeps Guardar retryable, and clears refresh button.
  const saveBtn = actions.children.find(
    (c) => typeof c !== "string" && c.tag === "button" && c.value === "save",
  ) as FakeNode;
  expect(saveBtn).toBeDefined();
  nextPostResult = async () => ({ ok: false, stale: true, status: 400 });
  await form.onsubmit!({ preventDefault: () => {}, submitter: { value: "save" } });
  expect(textOfNode(alert)).toContain("Revisá los modelos y los umbrales disponibles");
  expect(saveBtn.disabled).toBeFalse();
  expect(saveBtn.hidden).toBeFalse();
  expect(
    actions.children.some(
      (c) => typeof c !== "string" && c.tag === "button" && c.textContent === "Actualizar panel",
    ),
  ).toBeFalse();

  // Save state shows spinner while saving, re-renders the form, and writes confirmation into role="status".
  let resolveSave!: () => void;
  nextPostResult = () =>
    new Promise((resolve) => {
      resolveSave = () =>
        resolve({
          ok: true,
          data: {
            result: "saved",
            selector: { ...structuredClone(selectorItem), revision: 2 },
          },
        });
    });
  const saveRun = form.onsubmit!({ preventDefault: () => {}, submitter: { value: "save" } });
  expect(status.querySelector(".spinner")).not.toBeNull();
  expect(textOfNode(status)).toContain("Guardando…");
  resolveSave();
  await saveRun;
  const actionsAfterSave = getActions();
  const feedbackAfterSave = getFeedback();
  const statusAfterSave = getStatus();
  const alertAfterSave = getAlert();
  expect(actionsAfterSave).not.toBe(actions);
  expect(actionsAfterSave.children[0]).toBe(feedbackAfterSave);
  expect(statusAfterSave.getAttribute("role")).toBe("status");
  expect(textOfNode(statusAfterSave)).toBe(`Configuración guardada para ${repo}.`);
  expect(textOfNode(alertAfterSave)).toBe("");

  // Updating form input clears feedback cleanly.
  const formAfterSave = getForm().children[0] as FakeNode;
  formAfterSave.oninput!();
  expect(textOfNode(statusAfterSave)).toBe("");
  expect(textOfNode(alertAfterSave)).toBe("");

  // Stale 409 error hides and disables Guardar, promotes Actualizar panel to primary, and stays locked on input edits.
  const saveAfterSave = actionsAfterSave.children.find(
    (c) => typeof c !== "string" && c.tag === "button" && c.value === "save",
  ) as FakeNode;
  const previewAfterSave = actionsAfterSave.children.find(
    (c) => typeof c !== "string" && c.tag === "button" && c.value === "preview",
  ) as FakeNode;
  nextPostResult = async () => ({ ok: false, stale: true, status: 409 });
  await formAfterSave.onsubmit!({ preventDefault: () => {}, submitter: { value: "save" } });
  expect(textOfNode(alertAfterSave)).toContain("La configuración cambió");
  expect(textOfNode(statusAfterSave)).toBe("");
  expect(saveAfterSave.disabled).toBeTrue();
  expect(saveAfterSave.hidden).toBeTrue();
  expect(previewAfterSave.disabled).toBeTrue();
  const refreshBtn = actionsAfterSave.children.find(
    (c) => typeof c !== "string" && c.tag === "button" && c.textContent === "Actualizar panel",
  ) as FakeNode | undefined;
  expect(refreshBtn).toBeDefined();
  expect(refreshBtn!.className).toContain("primary");

  // Editing inputs after 409 stale does not re-enable Guardar or clear the stale alert.
  formAfterSave.oninput!();
  expect(saveAfterSave.disabled).toBeTrue();
  expect(saveAfterSave.hidden).toBeTrue();
  expect(textOfNode(alertAfterSave)).toContain("La configuración cambió");

  refreshBtn!.onclick!();
  expect(detailObj.open).toBeFalse();
  expect(refreshCount).toBe(1);
  detailObj.open = true;

  // Network timeout on fresh selectorDetail locks Guardar and promotes Actualizar panel to primary.
  selectorDetail();
  const timeoutRoot = shownSection!;
  const timeoutForm = (timeoutRoot.children[2] as FakeNode).children[0] as FakeNode;
  const timeoutActions = timeoutRoot.querySelector(".selector-actions")!;
  const timeoutAlert = timeoutRoot.querySelector(".modal-alert")!;
  const timeoutSave = timeoutActions.children.find(
    (c) => typeof c !== "string" && c.tag === "button" && c.value === "save",
  ) as FakeNode;
  nextPostResult = () => Promise.reject(new Error("timeout"));
  await timeoutForm.onsubmit!({ preventDefault: () => {}, submitter: { value: "save" } });
  expect(textOfNode(timeoutAlert)).toContain("No se pudo confirmar la operación");
  expect(timeoutSave.disabled).toBeTrue();
  expect(timeoutSave.hidden).toBeTrue();
  const timeoutRefreshBtn = timeoutActions.children.find(
    (c) => typeof c !== "string" && c.tag === "button" && c.textContent === "Actualizar panel",
  ) as FakeNode | undefined;
  expect(timeoutRefreshBtn).toBeDefined();
  expect(timeoutRefreshBtn!.className).toContain("primary");
  timeoutForm.oninput!();
  expect(timeoutSave.disabled).toBeTrue();
  expect(timeoutSave.hidden).toBeTrue();
});

test("selectorDetail guards dirty navigation inline, keeps Astra consent in sticky footer, and defaults submit to save", async () => {
  type FakeNode = {
    tag: string;
    className: string;
    textContent: string;
    type: string;
    name: string;
    value: string;
    checked: boolean;
    disabled: boolean;
    hidden: boolean;
    isConnected: boolean;
    focused: number;
    children: (FakeNode | string)[];
    options: { text: string; value: string; disabled: boolean }[];
    attrs: Map<string, string>;
    onclick?: () => void;
    onchange?: () => void;
    oninput?: () => void;
    onsubmit?: (event: {
      preventDefault: () => void;
      submitter?: { value: string };
    }) => Promise<void>;
    focus: () => void;
    reportValidity?: () => boolean;
    classList: {
      toggle: (cls: string, force?: boolean) => boolean;
      contains: (cls: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    add: (opt: { text: string; value: string; disabled: boolean }) => void;
    append: (...nodes: (FakeNode | string)[]) => void;
    replaceChildren: (...nodes: (FakeNode | string)[]) => void;
    contains: (target: FakeNode | null | undefined) => boolean;
    querySelector: (sel: string) => FakeNode | null;
    readonly selectedOptions: { text: string; value: string; disabled: boolean }[];
    readonly elements: FakeNode[];
  };

  function makeNode(tag: string, cls = "", ...kids: (FakeNode | string)[]): FakeNode {
    const node: FakeNode = {
      tag,
      className: cls,
      textContent: "",
      type: "",
      name: "",
      value: "",
      checked: false,
      disabled: false,
      hidden: false,
      isConnected: true,
      focused: 0,
      children: [],
      options: [],
      attrs: new Map(),
      focus() {
        node.focused++;
      },
      classList: {
        toggle(c: string, force?: boolean) {
          const list = node.className.split(/\s+/).filter(Boolean);
          const has = list.includes(c);
          const next = force ?? !has;
          if (next && !has) list.push(c);
          if (!next && has) list.splice(list.indexOf(c), 1);
          node.className = list.join(" ");
          return next;
        },
        contains(c: string) {
          return node.className.split(/\s+/).includes(c);
        },
      },
      setAttribute(k: string, v: string) {
        node.attrs.set(k, v);
      },
      getAttribute(k: string) {
        return node.attrs.get(k) ?? null;
      },
      add(opt) {
        if (!node.options.length && !node.value) node.value = opt.value;
        node.options.push(opt);
      },
      append(...items) {
        for (const item of items) {
          if (typeof item === "string") {
            node.textContent += item;
          } else if (item) {
            node.children.push(item);
          }
        }
      },
      replaceChildren(...items) {
        node.children = [];
        node.textContent = "";
        node.append(...items);
      },
      contains(target) {
        if (!target) return false;
        if (target === node) return true;
        return node.children.some((c) => typeof c !== "string" && c.contains(target));
      },
      querySelector(sel: string) {
        const clsName = sel.startsWith(".") ? sel.slice(1) : sel;
        const find = (cur: FakeNode): FakeNode | null => {
          for (const child of cur.children) {
            if (typeof child === "string") continue;
            if (child.className.split(/\s+/).includes(clsName)) return child;
            const found = find(child);
            if (found) return found;
          }
          return null;
        };
        return find(node);
      },
      get selectedOptions() {
        const match = node.options.find((o) => o.value === node.value);
        return match ? [match] : [];
      },
      get elements() {
        const out: FakeNode[] = [];
        const visit = (cur: FakeNode) => {
          for (const child of cur.children) {
            if (typeof child === "string") continue;
            if (["input", "select", "button"].includes(child.tag)) out.push(child);
            visit(child);
          }
        };
        visit(node);
        return out;
      },
    };
    node.append(...kids);
    return node;
  }

  class FakeOption {
    disabled = false;
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  class FakeFormData {
    private pairs: [string, string][];
    constructor(form: FakeNode) {
      this.pairs = form.elements
        .filter((f) => f.name && !f.disabled && (f.type !== "checkbox" || f.checked))
        .map((f) => [f.name, f.value]);
    }
    [Symbol.iterator]() {
      return this.pairs[Symbol.iterator]();
    }
  }

  const secondRepo = "spoty-stats";
  let shownSection: FakeNode | null = null;
  type BeforeCloseFn = (info?: {
    reason?: string;
    origin?: FakeNode | null;
  }) => boolean | undefined;
  const beforeCloseRef: { fn: BeforeCloseFn | null } = { fn: null };
  const detailDialog = {
    open: false,
    closeCount: 0,
    close() {
      this.open = false;
      this.closeCount++;
      beforeCloseRef.fn = null;
    },
  };
  const healthCalls: unknown[] = [];
  const posted: { path: string; action: string; metered: string | null; lines: string | null }[] =
    [];

  const makeItem = (name: string) => ({
    repo: name,
    mode: "github",
    revision: 1,
    models: ["haiku", "codex", "sonnet", "opus", "astra"],
    integrations: ["sonnet", "opus"],
    bounds: { lines: 5000, files: 200 },
    defaults: {
      simple: "haiku",
      standard: "sonnet",
      complex: "opus",
      lines: 300,
      files: 10,
      standardBatch: "sonnet",
      complexBatch: "opus",
    },
    settings: {
      simple: "haiku",
      standard: "sonnet",
      complex: "opus",
      lines: 300,
      files: 10,
      standardBatch: "sonnet",
      complexBatch: "opus",
    },
  });

  const panelSource = uiText("panel.js");
  const modalMutationHelper = panelSource.slice(
    panelSource.indexOf("function createModalMutation("),
    panelSource.indexOf("function mergeAction("),
  );

  const { selectorDetail } = new Function(
    "data",
    "reviewModels",
    "$",
    "el",
    "div",
    "span",
    "button",
    "healthDetail",
    "setDetailBeforeClose",
    "showDetail",
    "postForm",
    "refresh",
    "Option",
    "FormData",
    `${modalMutationHelper}
    ${selectorSource}
    return { selectorDetail };`,
  )(
    { selectors: [makeItem(repo), makeItem(secondRepo)] },
    { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" },
    (id: string) => (id === "detail" ? detailDialog : { value: repo }),
    (tag: string, cls = "", ...kids: (FakeNode | string)[]) => makeNode(tag, cls, ...kids),
    (cls = "", ...kids: (FakeNode | string)[]) => makeNode("div", cls, ...kids),
    (cls = "", ...kids: (FakeNode | string)[]) => makeNode("span", cls, ...kids),
    (cls: string, _title: string, onclick: () => void, label: string) => {
      const btn = makeNode("button", cls, label);
      btn.onclick = onclick;
      return btn;
    },
    (opts: unknown) => {
      healthCalls.push(opts);
    },
    (fn: BeforeCloseFn | null) => {
      beforeCloseRef.fn = typeof fn === "function" ? fn : null;
    },
    (_title: string, section: FakeNode) => {
      beforeCloseRef.fn = null;
      detailDialog.open = true;
      shownSection = section;
    },
    async (path: string, body: URLSearchParams) => {
      const action = body.get("action") ?? "";
      posted.push({
        path,
        action,
        metered: body.get("metered"),
        lines: body.get("lines"),
      });
      if (action === "preview") {
        return {
          ok: true,
          data: { result: "preview", counts: { opus: 1, sonnet: 2, changed: 1, forced: 0 } },
        };
      }
      return {
        ok: true,
        data: {
          result: "saved",
          selector: {
            ...makeItem(body.get("repo") ?? repo),
            revision: 2,
            settings: {
              simple: body.get("simple"),
              standard: body.get("standard"),
              complex: body.get("complex"),
              lines: Number(body.get("lines")),
              files: Number(body.get("files")),
              standardBatch: body.get("standardBatch"),
              complexBatch: body.get("complexBatch"),
            },
          },
        },
      };
    },
    async () => {},
    FakeOption,
    FakeFormData,
  );

  selectorDetail();
  const root = shownSection!;
  const backBtn = root.children[0] as FakeNode;
  const projectSelect = (root.children[1] as FakeNode).children[0] as FakeNode;
  const getForm = () => (root.children[2] as FakeNode).children[0] as FakeNode;
  const getActions = () => root.querySelector(".selector-actions")!;
  const getStatus = () => root.querySelector(".modal-status")!;
  const getAlert = () => root.querySelector(".modal-alert")!;
  const textOfNode = (n: FakeNode | string): string =>
    typeof n === "string" ? n : n.textContent + n.children.map(textOfNode).join("");
  const getConsent = () => root.querySelector(".selector-consent")!;
  const getConfirm = () => root.querySelector(".selector-confirm")!;
  const getControl = (name: string) => getForm().elements.find((e) => e.name === name)!;
  const getButtonByText = (text: string) =>
    getForm().elements.find((e) => e.tag === "button" && e.textContent === text)!;

  // 1. "Simular lotes" is type="button", "Guardar" is the sole type="submit".
  const previewBtn = getButtonByText("Simular lotes");
  const saveBtn = getButtonByText("Guardar");
  expect(previewBtn.type).toBe("button");
  expect(saveBtn.type).toBe("submit");
  expect(getForm().elements.filter((e) => e.tag === "button" && e.type === "submit")).toEqual([
    saveBtn,
  ]);

  // 2. Clean navigation works immediately without showing dirty confirmation.
  expect(getConfirm().hidden).toBeTrue();
  backBtn.onclick!();
  expect(healthCalls).toEqual([{ tab: "status" }]);
  expect(getConfirm().hidden).toBeTrue();

  // 3. Selecting "astra" reveals .selector-consent inside .selector-actions and shows orange feedback.
  const actions = getActions();
  const consent = getConsent();
  expect(actions.children.includes(consent)).toBeTrue();
  expect(consent.hidden).toBeTrue();

  const complexSelect = getControl("complex");
  complexSelect.value = "astra";
  getForm().oninput!();
  expect(consent.hidden).toBeFalse();
  expect(saveBtn.disabled).toBeTrue();
  expect(getAlert().classList.contains("orange")).toBeTrue();
  expect(textOfNode(getAlert())).toContain("OpenAI");

  // Pressing Enter while Save is disabled never submits save or preview.
  await getForm().onsubmit!({ preventDefault: () => {} });
  expect(posted.length).toBe(0);

  // Checking consent clears the orange warning and enables Guardar.
  const meteredCheckbox = getControl("metered");
  meteredCheckbox.checked = true;
  meteredCheckbox.onchange!();
  expect(saveBtn.disabled).toBeFalse();
  expect(textOfNode(getAlert())).toBe("");
  expect(textOfNode(getStatus())).toBe("");

  // 4. Dirty guard on project switch: keeps active repo, shows inline confirm, focuses safe cancel button, cancel restores repo & keeps edits.
  const linesInput = getControl("lines");
  linesInput.value = "450";
  getForm().oninput!();

  projectSelect.value = secondRepo;
  projectSelect.onchange!();
  expect(projectSelect.value).toBe(repo);
  expect(getConfirm().hidden).toBeFalse();
  expect(getConfirm().textContent || (getConfirm().children[0] as FakeNode).textContent).toContain(
    secondRepo,
  );
  const cancelBtn = getButtonByText("Seguir editando");
  const proceedSwitchBtn = getButtonByText("Descartar y cambiar");
  expect(cancelBtn.focused).toBe(1);
  expect(proceedSwitchBtn.focused).toBe(0);
  cancelBtn.onclick!();
  expect(getConfirm().hidden).toBeTrue();
  expect(projectSelect.value).toBe(repo);
  expect(linesInput.value).toBe("450");
  expect(projectSelect.focused).toBe(1);

  // 5. Dirty guard on back navigation: cancel keeps form, reverting edits clears prompt automatically.
  backBtn.onclick!();
  expect(healthCalls.length).toBe(1);
  expect(getConfirm().hidden).toBeFalse();
  linesInput.value = "300";
  complexSelect.value = "opus";
  getForm().oninput!();
  expect(getConfirm().hidden).toBeTrue();

  // 6. Clicking "Simular lotes" runs form.reportValidity() first; invalid thresholds block preview submission.
  let validityCalls = 0;
  let formValid = false;
  getForm().reportValidity = () => {
    validityCalls++;
    return formValid;
  };
  const postedBeforeInvalidPreview = posted.length;
  await previewBtn.onclick!();
  expect(validityCalls).toBe(1);
  expect(posted.length).toBe(postedBeforeInvalidPreview);

  formValid = true;
  await previewBtn.onclick!();
  expect(validityCalls).toBe(2);
  expect(posted.at(-1)?.action).toBe("preview");
  expect(textOfNode(getStatus())).toContain("Integración · 3 lotes · Opus 1 · Sonnet 2");

  // 7. Pressing Enter (form.onsubmit with no submitter) submits action=save and clears dirty prompt on success.
  linesInput.value = "420";
  getForm().oninput!();
  await getForm().onsubmit!({ preventDefault: () => {} });
  expect(posted.at(-1)).toEqual({
    path: "/dashboard/selector",
    action: "save",
    metered: null,
    lines: "420",
  });
  expect(getConfirm().hidden).toBeTrue();
  expect(textOfNode(getStatus())).toBe(`Configuración guardada para ${repo}.`);

  // 8. Confirming discard on project switch switches to secondRepo cleanly.
  getControl("lines").value = "999";
  getForm().oninput!();
  projectSelect.value = secondRepo;
  projectSelect.onchange!();
  expect(getConfirm().hidden).toBeFalse();
  const discardSwitchBtn = getButtonByText("Descartar y cambiar");
  discardSwitchBtn.onclick!();
  expect(projectSelect.value).toBe(secondRepo);
  expect(String(getControl("lines").value)).toBe("300");

  // 9. Dirty guard on dialog close (.dismiss and Escape cancel), safe cancel focus, repeat Escape origin preservation, and clean/confirmed close.
  const filesInput = getControl("files");
  const dismissBtn = makeNode("button", "dismiss", "Cerrar");
  // Clean close allows immediate dismissal.
  expect(beforeCloseRef.fn?.({ reason: "dismiss", origin: dismissBtn })).toBe(true);
  expect(getConfirm().hidden).toBeTrue();

  filesInput.value = "25";
  getForm().oninput!();

  // Dirty .dismiss blocks close, shows es-AR close copy, focuses safe dirtyCancel, and cancel restores focus to .dismiss.
  const closeCancelBtn = getButtonByText("Seguir editando");
  const closeCancelFocusBefore = closeCancelBtn.focused;
  expect(beforeCloseRef.fn?.({ reason: "dismiss", origin: dismissBtn })).toBe(false);
  expect(detailDialog.open).toBeTrue();
  expect(detailDialog.closeCount).toBe(0);
  expect(getConfirm().hidden).toBeFalse();
  expect(textOfNode(getConfirm())).toContain(
    `Hay cambios sin guardar en ${secondRepo}. Si cerrás el selector, se van a descartar.`,
  );
  const discardCloseBtn = getButtonByText("Descartar y cerrar");
  expect(closeCancelBtn.focused).toBe(closeCancelFocusBefore + 1);
  expect(discardCloseBtn.focused).toBe(0);
  closeCancelBtn.onclick!();
  expect(getConfirm().hidden).toBeTrue();
  expect(dismissBtn.focused).toBe(1);

  // Dirty Escape cancel blocks close, focuses dirtyCancel, repeat Escape keeps original origin and re-focuses dirtyCancel.
  const filesFocusBefore = filesInput.focused;
  expect(beforeCloseRef.fn?.({ reason: "cancel", origin: filesInput })).toBe(false);
  expect(getConfirm().hidden).toBeFalse();
  expect(closeCancelBtn.focused).toBe(closeCancelFocusBefore + 2);
  expect(beforeCloseRef.fn?.({ reason: "cancel", origin: closeCancelBtn })).toBe(false);
  expect(getConfirm().hidden).toBeFalse();
  expect(closeCancelBtn.focused).toBe(closeCancelFocusBefore + 3);
  closeCancelBtn.onclick!();
  expect(getConfirm().hidden).toBeTrue();
  expect(filesInput.focused).toBe(filesFocusBefore + 1);

  // Reverting edits clears the guard so subsequent close exits immediately.
  filesInput.value = "10";
  getForm().oninput!();
  expect(beforeCloseRef.fn?.({ reason: "cancel", origin: filesInput })).toBe(true);

  // Confirming "Descartar y cerrar" clears the before-close hook and closes #detail.
  filesInput.value = "30";
  getForm().oninput!();
  expect(beforeCloseRef.fn?.({ reason: "dismiss", origin: dismissBtn })).toBe(false);
  expect(getConfirm().hidden).toBeFalse();
  getButtonByText("Descartar y cerrar").onclick!();
  expect(detailDialog.open).toBeFalse();
  expect(detailDialog.closeCount).toBe(1);
  expect(beforeCloseRef.fn).toBeNull();

  // 10. Reopening selectorDetail and confirming discard on back navigation invokes healthDetail({ tab: "status" }) and clears the close hook.
  selectorDetail();
  const reopenedRoot = shownSection!;
  const reopenedBack = reopenedRoot.children[0] as FakeNode;
  const reopenedForm = (reopenedRoot.children[2] as FakeNode).children[0] as FakeNode;
  const reopenedFiles = reopenedForm.elements.find((e) => e.name === "files")!;
  reopenedFiles.value = "25";
  reopenedForm.oninput!();
  reopenedBack.onclick!();
  const reopenedConfirm = reopenedRoot.querySelector(".selector-confirm")!;
  expect(reopenedConfirm.hidden).toBeFalse();
  const discardBackBtn = reopenedForm.elements.find(
    (e) => e.tag === "button" && e.textContent === "Descartar y salir",
  )!;
  discardBackBtn.onclick!();
  expect(healthCalls.length).toBe(2);
});

test("panel #detail before-close hook guards dirty selector dismiss/cancel and keeps other dialogs and views immediate", async () => {
  const elements = new Map<string, any>();
  const makeEl = (id = "", tag = "div") => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, { fn: (e?: any) => void; once?: boolean }[]>();
    const options: any[] = [];
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      type: "",
      name: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      dataset: {} as Record<string, string>,
      children: [] as any[],
      options,
      parentElement: { hidden: false },
      get firstElementChild() {
        if (!this._first) this._first = makeEl("", "span");
        return this._first;
      },
      get lastElementChild() {
        if (!this._last) this._last = makeEl("", "span");
        return this._last;
      },
      classList: {
        add() {},
        remove() {},
        toggle() {
          return false;
        },
        contains() {
          return false;
        },
      },
      get selectedOptions() {
        const match = options.find((o) => o.value === this.value);
        return match ? [match] : [{ text: this.value || "Todos", disabled: false }];
      },
      get elements() {
        const out: any[] = [];
        const visit = (cur: any) => {
          for (const child of cur.children ?? []) {
            if (!child || typeof child !== "object") continue;
            if (["INPUT", "SELECT", "BUTTON"].includes(child.tagName)) out.push(child);
            visit(child);
          }
        };
        visit(this);
        return out;
      },
      add(opt: any) {
        if (!options.length && !this.value) this.value = opt.value;
        options.push(opt);
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (typeof n === "string") {
            this.textContent += n;
          } else if (n && typeof n === "object") {
            n._parent = this;
            this.children.push(n);
          }
        }
      },
      replaceChildren(...nodes: any[]) {
        this.children = [];
        this.textContent = "";
        this.append(...nodes);
      },
      contains(target: any) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur._parent ?? null;
        }
        return false;
      },
      closest(sel: string) {
        if (sel === "dialog") {
          let cur: any = this;
          while (cur) {
            if (cur.tagName === "DIALOG") return cur;
            cur = cur._parent ?? null;
          }
        }
        return null;
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      addEventListener(type: string, fn: (e?: any) => void, opts?: { once?: boolean }) {
        const list = listeners.get(type) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(type, list);
      },
      dispatchEvent(event: {
        type: string;
        defaultPrevented: boolean;
        preventDefault: () => void;
      }) {
        const list = listeners.get(event.type) ?? [];
        for (const entry of [...list]) entry.fn(event);
        return !event.defaultPrevented;
      },
      querySelector(sel: string) {
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          const find = (cur: any): any => {
            for (const child of cur.children ?? []) {
              if (!child || typeof child !== "object") continue;
              if (child.className.split(/\s+/).includes(cls)) return child;
              const found = find(child);
              if (found) return found;
            }
            return null;
          };
          return find(this);
        }
        return makeEl();
      },
      querySelectorAll() {
        return [];
      },
      focus() {
        doc.activeElement = this;
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.onclose?.();
        const list = listeners.get("close") ?? [];
        for (const entry of [...list]) entry.fn();
      },
    };
    return node;
  };

  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "detail" || id === "help" || id === "modal" ? "dialog" : "div";
      elements.set(id, makeEl(id, tag));
    }
    return elements.get(id);
  };

  const detailDialog = getEl("detail");
  const detailContent = getEl("detail-content");
  const detailDismiss = makeEl("", "button");
  detailDismiss.className = "dismiss";
  detailDialog.append(detailDismiss, detailContent);

  const helpDialog = getEl("help");
  const helpDismiss = makeEl("", "button");
  helpDismiss.className = "dismiss";
  helpDialog.append(helpDismiss);

  const noticeEl = getEl("notice");
  const noticeDismiss = makeEl("", "button");
  noticeDismiss.className = "dismiss";
  noticeEl.append(noticeDismiss);

  const opener = makeEl("opener", "button");
  const doc: any = {
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML" },
    hidden: false,
    activeElement: opener,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeEl("", tag),
    createElementNS: (_ns: string, tag: string) => makeEl("", tag),
    addEventListener() {},
    querySelector: (sel: string) => {
      if (sel === "dialog[open]") {
        if (detailDialog.open) return detailDialog;
        if (helpDialog.open) return helpDialog;
      }
      return null;
    },
    querySelectorAll: (sel: string) => {
      if (sel === "dialog") return [detailDialog, helpDialog];
      if (sel === "dialog .dismiss") return [detailDismiss, helpDismiss];
      return [];
    },
  };

  const snap = {
    ...sampleSnapshot(),
    selectors: [
      {
        repo,
        mode: "github",
        revision: 1,
        models: ["haiku", "codex", "sonnet", "opus", "astra"],
        integrations: ["sonnet", "opus"],
        bounds: { lines: 5000, files: 200 },
        defaults: {
          simple: "haiku",
          standard: "sonnet",
          complex: "opus",
          lines: 300,
          files: 10,
          standardBatch: "sonnet",
          complexBatch: "opus",
        },
        settings: {
          simple: "haiku",
          standard: "sonnet",
          complex: "opus",
          lines: 300,
          files: 10,
          standardBatch: "sonnet",
          complexBatch: "opus",
        },
      },
    ],
  };

  class FakeOption {
    disabled = false;
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  const api = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    `${classificationSource}
    ${batchMapSource}
    ${loopsSource}
    ${selectorSource}
    ${processingSource}
    ${resolutionSource}
    ${unblockSource}
    ${reasonsSource}
    ${panelSource}
    return { selectorDetail, showDetail, setDetailAbort: (c) => { detailAbort = c; }, getDetailAbort: () => detailAbort };`,
  )(
    snap,
    doc,
    { onhashchange: null, scrollTo() {} },
    { hash: "#resumen", search: "", replace() {}, reload() {} },
    { replaceState() {} },
    async () => Response.json(snap),
    class {},
    FakeOption,
    { escape: (s: string) => s },
    () => 1,
    () => {},
    () => 1,
  );

  // Open Model Selector from opener button
  doc.activeElement = opener;
  api.selectorDetail();
  expect(detailDialog.open).toBeTrue();

  const findInDetail = (pred: (n: any) => boolean): any => {
    const visit = (node: any): any => {
      for (const c of node.children ?? []) {
        if (!c || typeof c !== "object") continue;
        if (pred(c)) return c;
        const found = visit(c);
        if (found) return found;
      }
      return null;
    };
    return visit(detailContent);
  };

  const form = findInDetail((n) => n.tagName === "FORM");
  const linesInput = form.elements.find((e: any) => e.name === "lines");
  linesInput.value = "450";
  form.oninput();

  // 1. Clicking #detail .dismiss while dirty blocks close and focuses Seguir editando
  detailDismiss.onclick();
  expect(detailDialog.open).toBeTrue();
  const cancelBtn = form.elements.find(
    (e: any) => e.tagName === "BUTTON" && e.textContent === "Seguir editando",
  );
  const proceedBtn = form.elements.find(
    (e: any) => e.tagName === "BUTTON" && e.textContent === "Descartar y cerrar",
  );
  expect(doc.activeElement).toBe(cancelBtn);
  expect(proceedBtn).toBeTruthy();

  // Other dialogs (#help .dismiss) still close immediately
  helpDialog.showModal();
  helpDismiss.onclick();
  expect(helpDialog.open).toBeFalse();

  // Cancelling restores focus to #detail .dismiss
  cancelBtn.onclick();
  expect(doc.activeElement).toBe(detailDismiss);

  // 2. Pressing Escape (cancel event) while dirty calls preventDefault() and keeps #detail open
  linesInput.focus();
  const makeCancelEvent = () => {
    const ev = {
      type: "cancel",
      defaultPrevented: false,
      preventDefault() {
        ev.defaultPrevented = true;
      },
    };
    return ev;
  };
  const esc1 = makeCancelEvent();
  detailDialog.dispatchEvent(esc1);
  expect(esc1.defaultPrevented).toBeTrue();
  expect(detailDialog.open).toBeTrue();
  expect(doc.activeElement).toBe(cancelBtn);

  // Repeat Escape while confirm is visible preserves linesInput as origin and keeps focus on cancelBtn
  const esc2 = makeCancelEvent();
  detailDialog.dispatchEvent(esc2);
  expect(esc2.defaultPrevented).toBeTrue();
  expect(doc.activeElement).toBe(cancelBtn);
  cancelBtn.onclick();
  expect(doc.activeElement).toBe(linesInput);

  // 3. Confirming "Descartar y cerrar" closes #detail and restores focus to opener
  detailDismiss.onclick();
  proceedBtn.onclick();
  expect(detailDialog.open).toBeFalse();
  expect(doc.activeElement).toBe(opener);

  // 4. Switching from dirty selector to another showDetail view clears the guard; .dismiss closes immediately with abort + focus restore
  doc.activeElement = opener;
  api.selectorDetail();
  const form2 = findInDetail((n) => n.tagName === "FORM");
  form2.elements.find((e: any) => e.name === "lines").value = "777";
  form2.oninput();
  const abortController = new AbortController();
  api.showDetail("Otro detalle", makeEl("", "p"));
  api.setDetailAbort(abortController);
  const nonSelectorCancel = makeCancelEvent();
  detailDialog.dispatchEvent(nonSelectorCancel);
  expect(nonSelectorCancel.defaultPrevented).toBeFalse();
  detailDismiss.onclick();
  expect(detailDialog.open).toBeFalse();
  expect(abortController.signal.aborted).toBeTrue();
  expect(api.getDetailAbort()).toBeNull();
  expect(doc.activeElement).toBe(opener);
});

test("displayList() preserves exact filter semantics with O(1) DOM reads via paginated endpoints", async () => {
  const now = Date.now();
  const rows = Array.from({ length: 200 }, (_, i) => ({
    repo: i % 2 === 0 ? repo : "spoty-stats",
    num: 1000 + i,
    sha: "sha" + i,
    title: i === 42 ? "Special Kanji Fix" : "Routine update " + i,
    updated: new Date(now - i * 3600000).toISOString(),
    state: i % 3 === 0 ? "OPEN" : "CLOSED",
    base: i % 4 === 0 ? "main" : "develop",
    reviewed: i % 5 === 0,
    modified: false,
    rejected: i === 7,
    integrated: i % 3 !== 0,
    draft: false,
    batchId: i < 50 ? "b-" + i : undefined,
    batch: i < 50 ? 5000 + i : undefined,
    preliminary: { level: i % 2 === 0 ? "standard" : "backend", reasons: [] },
  }));
  const batches = Array.from({ length: 50 }, (_, i) => ({
    id: "b-" + i,
    repo: i % 2 === 0 ? repo : "spoty-stats",
    state: i % 2 === 0 ? "checking" : "done",
    attempt: 1,
    started: now - i * 3600000,
    pr: 5000 + i,
    verdict: i % 3 === 0 ? "blocked" : "ok",
    review: { model: i % 2 === 0 ? "opus" : "sonnet", reasons: [], lines: 10, files: 1 },
    items: [
      {
        pr: 1000 + i,
        sha: "sha" + i,
        files: 1,
        classification: { level: i % 2 === 0 ? "standard" : "backend", reasons: [], lines: 10 },
      },
    ],
  }));

  const h = createPanelHarness(sampleSnapshot({ rows, batches }), {
    hash: "#prs",
    manualTimers: true,
  });

  // Measure DOM getElementById calls for 200 PRs vs constant overhead (must be O(1), far below 200).
  h.elements.get("search").value = "kanji";
  h.resetIdReads();
  await h.api.displayList();
  expect(h.idReads).toBeLessThan(80);
  expect(h.elements.get("count").textContent).toBe("1–1 de 1 PR");

  // PR number search matches exact PR number.
  h.elements.get("search").value = "#1042";
  await h.api.displayList();
  expect(h.elements.get("count").textContent).toBe("1–1 de 1 PR");

  // Combined review + model + verdict + level + base filters on unmerged PR list (#prs).
  h.elements.get("search").value = "";
  h.elements.get("model").value = "opus";
  h.elements.get("verdict").value = "blocked";
  h.elements.get("level").value = "standard";
  h.elements.get("base").value = "develop";
  await h.api.displayList();
  const expectedUnmerged = rows.filter((r) => {
    const b = batches.find((x) => x.id === r.batchId);
    const item = b ? b.items.find((x) => x.pr === r.num && x.sha === r.sha) : r;
    return (
      !r.integrated &&
      (b?.review?.model || "unknown") === "opus" &&
      (b?.verdict || "unknown") === "blocked" &&
      ((item as any)?.classification?.level || (item as any)?.preliminary?.level || "unknown") ===
        "standard" &&
      r.base === "develop"
    );
  });
  expect(expectedUnmerged.length).toBeGreaterThan(0);
  expect(h.elements.get("count").textContent).toContain(
    "de " + expectedUnmerged.length + (expectedUnmerged.length === 1 ? " PR" : " PRs"),
  );

  // Same filters with verdict="ok" on integrated PR list (#prs-integrados).
  h.location.hash = "#prs-integrados";
  h.elements.get("verdict").value = "ok";
  await h.api.displayList();
  const expectedIntegrated = rows.filter((r) => {
    const b = batches.find((x) => x.id === r.batchId);
    const item = b ? b.items.find((x) => x.pr === r.num && x.sha === r.sha) : r;
    return (
      r.integrated &&
      (b?.review?.model || "unknown") === "opus" &&
      (b?.verdict || "unknown") === "ok" &&
      ((item as any)?.classification?.level || (item as any)?.preliminary?.level || "unknown") ===
        "standard" &&
      r.base === "develop"
    );
  });
  expect(expectedIntegrated.length).toBeGreaterThan(0);
  expect(h.elements.get("count").textContent).toContain(
    "de " + expectedIntegrated.length + (expectedIntegrated.length === 1 ? " PR" : " PRs"),
  );

  // Batch view filtering with stage + search query.
  h.location.hash = "#resumen";
  h.api.resetFilters();
  h.elements.get("stage").value = "active";
  h.elements.get("search").value = "special kanji";
  h.resetIdReads();
  await h.api.displayList();
  expect(h.idReads).toBeLessThan(80);
  expect(h.elements.get("count").textContent).toBe("1–1 de 1 lote");
});

test("server-side batch unblockTargets isolates only matching unblockable PRs within a batch", async () => {
  const now = Date.now();
  const snapshot = sampleSnapshot({
    rows: [
      {
        repo,
        num: 101,
        sha: "aaaa111",
        title: "Fix kanji search bar",
        updated: new Date(now - 3600000).toISOString(),
        state: "OPEN",
        base: "develop",
        reviewed: false,
        modified: false,
        rejected: false,
        integrated: false,
        draft: false,
        batchId: "batch-multi",
        resolution: { status: "blocked", stopped: false, batch: "batch-multi" },
      },
      {
        repo,
        num: 102,
        sha: "bbbb222",
        title: "Refactor audio player",
        updated: new Date(now - 3600000).toISOString(),
        state: "OPEN",
        base: "develop",
        reviewed: false,
        modified: false,
        rejected: false,
        integrated: false,
        draft: false,
        batchId: "batch-multi",
        resolution: { status: "blocked", stopped: false, batch: "batch-multi" },
      },
    ],
    batches: [
      {
        id: "batch-multi",
        repo,
        state: "hold",
        attempt: 1,
        started: now - 3600000,
        items: [
          { pr: 101, sha: "aaaa111", files: 1 },
          { pr: 102, sha: "bbbb222", files: 1 },
        ],
      },
    ],
  });

  const h = createPanelHarness(snapshot, { hash: "#resumen", manualTimers: true });
  expect(h.elements.get("unblock").hidden).toBe(false);
  expect(h.elements.get("unblock").lastElementChild.textContent).toBe(2);

  h.elements.get("search").value = "kanji";
  await h.api.displayList();
  expect(h.elements.get("unblock").hidden).toBe(false);
  expect(h.elements.get("unblock").lastElementChild.textContent).toBe(1);
});

test("mobile filter bottom sheet markup, styles, and Loop search parity controls are rendered", async () => {
  const { send, login } = setup();
  await login();
  const html = await (await send("")).text();
  expect(html).toContain('id="filters-backdrop"');
  expect(html).toContain('id="filters-sheet"');
  expect(html).toContain('id="filters-title"');
  expect(html).toContain('id="filters-close"');
  expect(html).toContain('id="filters-apply"');
  expect(html).toContain(">Aplicar<");
  expect(html).toContain('id="loop-search-clear"');
  expect(html).toContain(
    'id="loop-search" placeholder="Buscar en loops" aria-label="Buscar en loops" aria-keyshortcuts="/"',
  );
  const css = uiText("panel.css");
  expect(css).toContain("@media (max-width: 760px)");
  expect(css).toContain("#filters[open] .filter-backdrop");
  expect(css).toContain("#filters[open] .popover");
});

function stripMaxWidthMediaBlocks(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const match = /@media\s*\([^)]*max-width\s*:/g;
    match.lastIndex = i;
    const found = match.exec(css);
    if (!found) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, found.index);
    const openBrace = css.indexOf("{", found.index);
    if (openBrace === -1) break;
    let depth = 1;
    let j = openBrace + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}") depth--;
      j++;
    }
    i = j;
  }
  return out;
}

const HEADLESS_BROWSER_TIMEOUT_MS = 20_000;
const HEADLESS_BROWSER_TEST_TIMEOUT_MS = 35_000;

function isCIEnvironment(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.CI?.trim().toLowerCase();
  return Boolean(raw && raw !== "false" && raw !== "0");
}

function findHeadlessBrowser(env: Record<string, string | undefined> = process.env): string | null {
  const candidates = [
    env.CHROME_BIN,
    env.CHROMIUM_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "google-chrome",
    "chromium",
    "chromium-browser",
  ];
  for (const bin of candidates) {
    if (!bin) continue;
    const resolved = bin.startsWith("/") ? (existsSync(bin) ? bin : null) : Bun.which(bin);
    if (resolved) return resolved;
  }
  return null;
}

function shouldRequireHeadlessBrowser(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const explicit = env.REQUIRE_HEADLESS_BROWSER?.trim().toLowerCase();
  if (explicit === "true" || explicit === "1") return true;
  if (explicit === "false" || explicit === "0") return false;
  return isCIEnvironment(env) && env.RUNNER_ENVIRONMENT?.trim().toLowerCase() === "github-hosted";
}

function resolveHeadlessBrowser(
  env: Record<string, string | undefined> = process.env,
  find: (e: Record<string, string | undefined>) => string | null = findHeadlessBrowser,
): string | null {
  const browser = find(env);
  if (!browser && shouldRequireHeadlessBrowser(env)) {
    throw new Error(
      "Headless Chromium/Chrome is required on GitHub-hosted CI (or when REQUIRE_HEADLESS_BROWSER=1) to verify desktop filter popover layout",
    );
  }
  return browser;
}

function buildHeadlessBrowserArgs(
  url: string,
  userDataDir: string,
  windowSize = "1280,620",
): string[] {
  return [
    "--headless",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--no-proxy-server",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${windowSize}`,
    "--dump-dom",
    url,
  ];
}

async function runHeadlessBrowser(options: {
  browser: string;
  url?: string;
  timeoutMs?: number;
  buildArgs?: (userDataDir: string) => string[];
  onSpawn?: (pid: number) => void;
}): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
  userDataDir: string;
  pid: number;
}> {
  const timeoutMs = options.timeoutMs ?? HEADLESS_BROWSER_TIMEOUT_MS;
  const userDataDir = mkdtempSync(join(tmpdir(), "stitch-chrome-"));
  const args = options.buildArgs
    ? options.buildArgs(userDataDir)
    : buildHeadlessBrowserArgs(options.url!, userDataDir);

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    proc = Bun.spawn([options.browser, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    options.onSpawn?.(proc.pid);
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();

    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc?.kill("SIGKILL");
      } catch {}
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      stdoutPromise,
      stderrPromise,
      proc.exited,
    ]);

    if (timedOut) {
      throw new Error(
        `Headless browser timed out after ${timeoutMs}ms${stderr ? `: ${stderr.slice(0, 500)}` : ""}`,
      );
    }
    return { stdout, stderr, exitCode, userDataDir, pid: proc.pid };
  } finally {
    if (timer) clearTimeout(timer);
    if (proc) {
      if (proc.exitCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }
      await proc.exited.catch(() => {});
    }
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

test("headless browser test runner enforces availability on GitHub-hosted CI, allows browser-free self-hosted runners, keeps Chrome sandboxing enabled, drains stderr, cleans temp profiles, and kills timed-out processes", async () => {
  expect(() =>
    resolveHeadlessBrowser({ CI: "true", RUNNER_ENVIRONMENT: "github-hosted" }, () => null),
  ).toThrow(/required on GitHub-hosted CI/i);
  expect(() =>
    resolveHeadlessBrowser({ CI: "1", RUNNER_ENVIRONMENT: "github-hosted" }, () => null),
  ).toThrow(/required on GitHub-hosted CI/i);
  expect(() => resolveHeadlessBrowser({ REQUIRE_HEADLESS_BROWSER: "1" }, () => null)).toThrow(
    /required on GitHub-hosted CI/i,
  );
  expect(() => resolveHeadlessBrowser({ REQUIRE_HEADLESS_BROWSER: "true" }, () => null)).toThrow(
    /required on GitHub-hosted CI/i,
  );
  expect(
    resolveHeadlessBrowser({ CI: "true", RUNNER_ENVIRONMENT: "self-hosted" }, () => null),
  ).toBeNull();
  expect(resolveHeadlessBrowser({ CI: "true" }, () => null)).toBeNull();
  expect(
    resolveHeadlessBrowser(
      { CI: "true", RUNNER_ENVIRONMENT: "github-hosted", REQUIRE_HEADLESS_BROWSER: "0" },
      () => null,
    ),
  ).toBeNull();
  expect(resolveHeadlessBrowser({ CI: "" }, () => null)).toBeNull();
  expect(resolveHeadlessBrowser({ CI: "false" }, () => null)).toBeNull();
  expect(
    resolveHeadlessBrowser(
      { CI: "true", RUNNER_ENVIRONMENT: "github-hosted" },
      () => "/usr/bin/google-chrome",
    ),
  ).toBe("/usr/bin/google-chrome");
  expect(
    resolveHeadlessBrowser(
      { CI: "true", RUNNER_ENVIRONMENT: "self-hosted" },
      () => "/usr/bin/chromium",
    ),
  ).toBe("/usr/bin/chromium");
  expect(HEADLESS_BROWSER_TEST_TIMEOUT_MS).toBeGreaterThan(HEADLESS_BROWSER_TIMEOUT_MS);

  const browserArgs = buildHeadlessBrowserArgs("http://127.0.0.1:8080/", "/tmp/profile");
  expect(browserArgs).toContain("--headless");
  expect(browserArgs).toContain("--user-data-dir=/tmp/profile");
  expect(browserArgs).toContain("--dump-dom");
  expect(browserArgs).toContain("http://127.0.0.1:8080/");
  expect(browserArgs.some((arg) => /no-sandbox|disable-[a-z-]*sandbox/i.test(arg))).toBeFalse();

  // Draining >128KB of stderr must not deadlock, and the isolated temp profile must be deleted.
  const heavyStderr = await runHeadlessBrowser({
    browser: process.execPath,
    timeoutMs: 5_000,
    buildArgs: (dir) => [
      "-e",
      `process.stderr.write("x".repeat(200_000)); process.stdout.write(${JSON.stringify(dir)});`,
    ],
  });
  expect(heavyStderr.exitCode).toBe(0);
  expect(heavyStderr.stderr.length).toBe(200_000);
  expect(heavyStderr.stdout).toBe(heavyStderr.userDataDir);
  expect(existsSync(heavyStderr.userDataDir)).toBeFalse();

  // A hanging process must be killed on timeout (no orphan process) and its temp profile deleted.
  let observedDir = "";
  let spawnedPid = 0;
  await expect(
    runHeadlessBrowser({
      browser: process.execPath,
      timeoutMs: 250,
      onSpawn: (pid) => {
        spawnedPid = pid;
      },
      buildArgs: (dir) => {
        observedDir = dir;
        return ["-e", "setTimeout(() => {}, 30_000);"];
      },
    }),
  ).rejects.toThrow(/timed out after 250ms/i);
  expect(observedDir).not.toBe("");
  expect(existsSync(observedDir)).toBeFalse();
  expect(spawnedPid).toBeGreaterThan(0);
  expect(() => process.kill(spawnedPid, 0)).toThrow();
}, 15_000);

test(
  "desktop filter popover renders group headings, two-column PR grid, and pinned footer under constrained height",
  async () => {
    const { send, login } = setup();
    await login();
    const html = await (await send("")).text();
    expect(html).toContain(
      '<div id="pr-filter">\n            <h3 class="filter-group-title">Pull request</h3>',
    );
    expect(html).toContain(
      '<div id="review-filters">\n            <h3 class="filter-group-title">Revisión</h3>',
    );

    const filtersMatch = html.match(/<details\b[^>]*\bid="filters"[^>]*>[\s\S]*?<\/details>/);
    expect(filtersMatch).not.toBeNull();
    const filtersHtml = filtersMatch![0];
    const bodyStart = filtersHtml.indexOf('<div class="filter-sheet-body">');
    const footerStart = filtersHtml.indexOf('<div class="filter-sheet-footer">');
    expect(bodyStart).toBeGreaterThan(-1);
    expect(footerStart).toBeGreaterThan(bodyStart);
    const bodyHtml = filtersHtml.slice(bodyStart, footerStart);
    const footerHtml = filtersHtml.slice(footerStart);

    for (const id of [
      "stage",
      "state",
      "eligibility",
      "review",
      "base",
      "level",
      "model",
      "verdict",
    ]) {
      expect(bodyHtml).toContain(`id="${id}"`);
    }
    expect(bodyHtml).not.toContain('id="reset"');
    expect(footerHtml).toContain('id="reset"');
    expect(footerHtml).toContain('id="filters-apply"');

    const css = uiText("panel.css");
    // Strip @media (max-width: ...) blocks so mobile bottom-sheet rules cannot satisfy desktop checks.
    const desktopCss = stripMaxWidthMediaBlocks(css);

    const popoverRule = desktopCss.match(/(?:^|\n)#filters \.popover\s*\{([^}]*)\}/);
    expect(popoverRule).not.toBeNull();
    expect(popoverRule?.[1]).toMatch(/display:\s*flex;/);
    expect(popoverRule?.[1]).toMatch(/flex-direction:\s*column;/);
    expect(popoverRule?.[1]).toMatch(/max-height:\s*[^;]+;/);
    expect(popoverRule?.[1]).toMatch(/overflow:\s*hidden;/);
    expect(popoverRule?.[1]).not.toMatch(/overflow-y:\s*(?:auto|scroll);/);

    const bodyRule = desktopCss.match(/(?:^|\n)\.filter-sheet-body\s*\{([^}]*)\}/);
    expect(bodyRule).not.toBeNull();
    expect(bodyRule?.[1]).toMatch(/flex:\s*1\s+1\s+auto;/);
    expect(bodyRule?.[1]).toMatch(/min-height:\s*0;/);
    expect(bodyRule?.[1]).toMatch(/overflow-y:\s*auto;/);
    expect(bodyRule?.[1]).toMatch(/scrollbar-width:\s*thin;/);

    const footerRule = desktopCss.match(/(?:^|\n)\.filter-sheet-footer\s*\{([^}]*)\}/);
    expect(footerRule).not.toBeNull();
    expect(footerRule?.[1]).toMatch(/flex:\s*(?:none|0\s+0\s+auto);/);
    expect(footerRule?.[1]).toMatch(/border-top:\s*1px solid var\(--border\);/);
    expect(footerRule?.[1]).toMatch(/background:\s*var\(--panel\);/);

    expect(desktopCss).toContain("#filters .popover:has(#pr-filter:not([hidden]))");
    expect(desktopCss).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    expect(desktopCss).toContain(".filter-group-title");

    // Real browser layout check: under constrained desktop height, .filter-sheet-body scrolls
    // while .filter-sheet-footer and #reset stay pinned and visible inside #filters-sheet.
    // On GitHub-hosted CI (where Chrome is preinstalled) or when REQUIRE_HEADLESS_BROWSER=1,
    // a missing browser fails the test; browser-free self-hosted PC runners skip gracefully
    // while still running the deterministic HTML and desktop CSS assertions above.
    const browser = resolveHeadlessBrowser();
    if (browser) {
      const fixtureHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>${css}</style>
</head>
<body>
  <div class="tools" style="position: relative; padding: 24px;">
    ${filtersHtml}
  </div>
  <pre id="layout-report"></pre>
  <script>
    const details = document.getElementById("filters");
    details.open = true;
    const batch = document.getElementById("batch-filter");
    if (batch) batch.hidden = true;
    const pr = document.getElementById("pr-filter");
    if (pr) pr.hidden = false;
    const sheet = document.getElementById("filters-sheet");
    sheet.style.maxHeight = "200px";
    const body = sheet.querySelector(".filter-sheet-body");
    const footer = sheet.querySelector(".filter-sheet-footer");
    const reset = document.getElementById("reset");
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const sheetBefore = rect(sheet);
    const bodyBefore = rect(body);
    const footerBefore = rect(footer);
    const resetBefore = rect(reset);
    const sheetStyle = getComputedStyle(sheet);
    const bodyStyle = getComputedStyle(body);
    const sheetMetrics = {
      overflowY: sheetStyle.overflowY,
      scrollHeight: sheet.scrollHeight,
      clientHeight: sheet.clientHeight,
    };
    const bodyMetricsBefore = {
      overflowY: bodyStyle.overflowY,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
      scrollTop: body.scrollTop,
    };
    body.scrollTop = body.scrollHeight;
    const bodyScrollTopAfter = body.scrollTop;
    const footerAfter = rect(footer);
    const resetAfter = rect(reset);
    document.getElementById("layout-report").textContent = JSON.stringify({
      sheetBefore,
      bodyBefore,
      footerBefore,
      resetBefore,
      sheetMetrics,
      bodyMetricsBefore,
      bodyScrollTopAfter,
      footerAfter,
      resetAfter,
    });
  </script>
</body>
</html>`;
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch() {
          return new Response(fixtureHtml, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      });
      try {
        const { stdout, stderr, exitCode, userDataDir } = await runHeadlessBrowser({
          browser,
          url: `http://127.0.0.1:${server.port}/`,
          timeoutMs: HEADLESS_BROWSER_TIMEOUT_MS,
        });
        expect(existsSync(userDataDir)).toBeFalse();
        if (exitCode !== 0) {
          throw new Error(`Headless browser exited with code ${exitCode}: ${stderr.slice(0, 500)}`);
        }
        const reportMatch = stdout.match(/<pre id="layout-report">([\s\S]*?)<\/pre>/);
        expect(reportMatch).not.toBeNull();
        const report = JSON.parse(reportMatch![1].replaceAll("&quot;", '"'));

        // Outer popover stays non-scrolling; body absorbs vertical overflow and scrolls.
        expect(report.sheetMetrics.overflowY).toBe("hidden");
        expect(report.sheetMetrics.scrollHeight).toBeLessThanOrEqual(
          report.sheetMetrics.clientHeight + 1,
        );
        expect(report.bodyMetricsBefore.overflowY).toBe("auto");
        expect(report.bodyMetricsBefore.scrollHeight).toBeGreaterThan(
          report.bodyMetricsBefore.clientHeight,
        );
        expect(report.bodyScrollTopAfter).toBeGreaterThan(0);

        // Footer and #reset remain visible inside #filters-sheet and stay pinned while body scrolls.
        expect(report.footerBefore.height).toBeGreaterThan(0);
        expect(report.resetBefore.height).toBeGreaterThan(0);
        expect(report.bodyBefore.bottom).toBeLessThanOrEqual(report.footerBefore.top + 1);
        expect(report.footerBefore.top).toBeGreaterThanOrEqual(report.sheetBefore.top - 1);
        expect(report.footerBefore.bottom).toBeLessThanOrEqual(report.sheetBefore.bottom + 1);
        expect(report.resetBefore.top).toBeGreaterThanOrEqual(report.sheetBefore.top - 1);
        expect(report.resetBefore.bottom).toBeLessThanOrEqual(report.sheetBefore.bottom + 1);
        expect(Math.abs(report.footerAfter.top - report.footerBefore.top)).toBeLessThanOrEqual(1);
        expect(
          Math.abs(report.footerAfter.bottom - report.footerBefore.bottom),
        ).toBeLessThanOrEqual(1);
        expect(Math.abs(report.resetAfter.top - report.resetBefore.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(report.resetAfter.bottom - report.resetBefore.bottom)).toBeLessThanOrEqual(
          1,
        );
      } finally {
        server.stop(true);
      }
    }
  },
  HEADLESS_BROWSER_TEST_TIMEOUT_MS,
);

test(
  "tablet release grid stacks to one column and reserves right inset for pixel rocket without text overlap",
  async () => {
    const { send, login } = setup();
    await login();
    const html = await (await send("")).text();
    const publicationMatch = html.match(
      /<section\b[^>]*\bid="publication"[^>]*>[\s\S]*?<\/section>/,
    );
    expect(publicationMatch).not.toBeNull();
    const publicationHtml = publicationMatch![0];

    const css = uiText("panel.css");
    const desktopCss = stripMaxWidthMediaBlocks(css);
    const baseSchedule = desktopCss.match(/(?:^|\n)\.schedule\s*\{([^}]*)\}/);
    expect(baseSchedule).not.toBeNull();
    expect(baseSchedule?.[1]).toMatch(/padding:\s*24px\s+calc\(7%\s*\+\s*\d+px\)\s+24px\s+24px;/);

    const media990Start = css.indexOf("@media (max-width: 990px) {");
    expect(media990Start).toBeGreaterThan(-1);
    const media990End = css.indexOf("@media (max-width: 860px) {", media990Start);
    expect(media990End).toBeGreaterThan(media990Start);
    const media990 = css.slice(media990Start, media990End);
    expect(media990).toMatch(/\.release-grid\s*\{\s*grid-template-columns:\s*1fr;\s*\}/);
    expect(media990).toMatch(
      /\.schedule\s*\{[^}]*padding:\s*24px\s+calc\(7%\s*\+\s*\d+px\)\s+24px\s+24px;[^}]*\}/,
    );
    expect(media990).toMatch(
      /\.pixel-rocket\s*\{[^}]*width:\s*82px;[^}]*top:\s*50%;[^}]*right:\s*7%;[^}]*\}/,
    );
    expect(media990).not.toContain("width: 38%");
    expect(media990).not.toContain("top: 56%");

    const media760Start = css.indexOf("@media (max-width: 760px) {");
    expect(media760Start).toBeGreaterThan(-1);
    const media760Next = css.indexOf("@media (max-width: 760px) {", media760Start + 1);
    expect(media760Next).toBeGreaterThan(media760Start);
    const media760 = css.slice(media760Start, media760Next);
    expect(media760).toMatch(
      /\.schedule\s*\{[^}]*padding:\s*14px\s+calc\(12%\s*\+\s*\d+px\)\s+14px\s+20px;[^}]*\}/,
    );

    const browser = resolveHeadlessBrowser();
    if (browser) {
      const commonCss = uiText("common.css");
      const fixtureHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>${commonCss}\n${css}</style>
</head>
<body>
  <main class="wrap">
    ${publicationHtml}
  </main>
  <pre id="layout-report"></pre>
  <script>
    const nextRelease = document.getElementById("next-release");
    const nextDay = document.getElementById("next-release-day");
    const nextRepo = document.getElementById("next-release-repo");
    const projects = document.getElementById("projects");
    nextRelease.textContent = "21:00 ART";
    nextDay.textContent = "miércoles, 28 ene";
    nextRepo.textContent = "franprince/stitch-orchestrator-release-pipeline y 3 más";
    nextRepo.hidden = false;
    projects.innerHTML =
      '<div class="release-row"><strong>stitch-orchestrator</strong></div>' +
      '<div class="release-row"><strong>companion-service</strong></div>';

    const publication = document.getElementById("publication");
    const grid = publication.querySelector(".release-grid");
    const schedule = publication.querySelector(".schedule");
    const rocket = publication.querySelector(".pixel-rocket");
    const label = schedule.querySelector(".flex");
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const overlap = (a, b) => {
      const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      return { width: w, height: h };
    };
    const rocketRect = rect(rocket);
    const items = {
      label: rect(label),
      nextRelease: rect(nextRelease),
      nextDay: rect(nextDay),
      nextRepo: rect(nextRepo),
    };
    const overlaps = Object.fromEntries(
      Object.entries(items).map(([k, r]) => [k, overlap(r, rocketRect)]),
    );
    const gridStyle = getComputedStyle(grid);
    const scheduleRect = rect(schedule);
    const projectsRect = rect(projects);

    publication.classList.add("unscheduled");
    const unscheduled = {
      scheduleDisplay: getComputedStyle(schedule).display,
      releasePathDisplay: getComputedStyle(publication.querySelector(".release-path")).display,
      gridDisplay: getComputedStyle(grid).display,
    };
    publication.classList.remove("unscheduled");

    document.getElementById("layout-report").textContent = JSON.stringify({
      viewport: { width: window.innerWidth, height: window.innerHeight },
      gridDisplay: gridStyle.display,
      gridTemplateColumns: gridStyle.gridTemplateColumns,
      scheduleRect,
      projectsRect,
      rocketRect,
      items,
      overlaps,
      unscheduled,
    });
  </script>
</body>
</html>`;
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch() {
          return new Response(fixtureHtml, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      });
      try {
        const viewports = [
          { size: "768,1024", stackedGrid: true },
          { size: "820,1024", stackedGrid: true },
          { size: "960,900", stackedGrid: true },
          { size: "375,812", stackedGrid: false },
        ];
        for (const vp of viewports) {
          const { stdout, stderr, exitCode, userDataDir } = await runHeadlessBrowser({
            browser,
            timeoutMs: HEADLESS_BROWSER_TIMEOUT_MS,
            buildArgs: (dir) =>
              buildHeadlessBrowserArgs(`http://127.0.0.1:${server.port}/`, dir, vp.size),
          });
          expect(existsSync(userDataDir)).toBeFalse();
          if (exitCode !== 0) {
            throw new Error(
              `Headless browser (${vp.size}) exited with code ${exitCode}: ${stderr.slice(0, 500)}`,
            );
          }
          const reportMatch = stdout.match(/<pre id="layout-report">([\s\S]*?)<\/pre>/);
          expect(reportMatch).not.toBeNull();
          const report = JSON.parse(reportMatch![1].replaceAll("&quot;", '"'));

          // Rocket must be visible and every text block inside .schedule must clear it with zero overlap.
          expect(report.rocketRect.width).toBeGreaterThan(70);
          for (const key of ["label", "nextRelease", "nextDay", "nextRepo"] as const) {
            expect(report.items[key].width).toBeGreaterThan(80);
            expect(report.overlaps[key].width).toBe(0);
            expect(report.items[key].right).toBeLessThanOrEqual(report.rocketRect.left + 0.5);
          }

          // Tablet widths (768..960px) stack .release-grid to a single column above #projects.
          expect(report.projectsRect.top).toBeGreaterThanOrEqual(report.scheduleRect.bottom - 1);
          if (vp.stackedGrid) {
            expect(report.gridDisplay).toBe("grid");
            expect(report.gridTemplateColumns.trim().split(/\s+/).length).toBe(1);
          }

          // .unscheduled state continues to hide .schedule and .release-path.
          expect(report.unscheduled.scheduleDisplay).toBe("none");
          expect(report.unscheduled.releasePathDisplay).toBe("none");
          expect(report.unscheduled.gridDisplay).toBe("block");
        }
      } finally {
        server.stop(true);
      }
    }
  },
  HEADLESS_BROWSER_TEST_TIMEOUT_MS * 2,
);

test("#filters-label counts only active visible controls inside #filters, excluding category and processing pills", async () => {
  const initial = sampleSnapshot();
  const h = createPanelHarness(initial, { hash: "#prs" });
  await h.api.displayList();
  expect(h.elements.get("filters-label").textContent).toBe("Filtros");
  expect(h.elements.get("filters").classList.contains("filtered")).toBeFalse();

  // Activating external category card adds a chip in #filter-bar without incrementing #filters-label
  h.api.setCategory("open");
  await h.api.displayList();
  expect(h.elements.get("filter-bar").hidden).toBeFalse();
  expect(h.elements.get("filters-label").textContent).toBe("Filtros");
  expect(h.elements.get("filters").classList.contains("filtered")).toBeFalse();

  // Activating a control inside #filters increments #filters-label accurately
  h.elements.get("state").value = "conflict";
  await h.api.displayList();
  expect(h.elements.get("filters-label").textContent).toBe("Filtros (1)");
  expect(h.elements.get("filters").classList.contains("filtered")).toBeTrue();
});

test("switching from #prs to #prs-integrados hides and clears #eligibility and renders integrated PRs", async () => {
  const initial = sampleSnapshot();
  initial._allRows.push({
    ...initial._allRows[0],
    num: 205,
    state: "MERGED",
    integrated: true,
    batchId: "batch-merged",
  });
  const h = createPanelHarness(initial, { hash: "#prs" });
  h.elements.get("eligibility").value = "excluded";
  await h.api.displayList();
  expect(h.elements.get("eligibility").parentElement.hidden).toBeFalse();
  expect(h.elements.get("eligibility").value).toBe("excluded");

  h.location.hash = "#prs-integrados";
  h.window.onhashchange({ oldURL: origin + "/dashboard#prs" });
  await Promise.resolve();
  expect(h.elements.get("eligibility").value).toBe("");
  expect(h.elements.get("eligibility").parentElement.hidden).toBeTrue();
  expect(h.elements.get("filters-label").textContent).toBe("Filtros");
});

test("/ shortcut focuses #loop-search on #loops, typing reveals #loop-search-clear, and empty search renders Limpiar búsqueda", async () => {
  const { h, get, nodes, text } = await loopPanel();
  expect(get("loop-search-clear").hidden).toBeTrue();

  let prevented = false;
  for (const handler of h.docListeners.get("keydown") ?? []) {
    handler({
      key: "/",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: { closest: () => null },
      preventDefault() {
        prevented = true;
      },
    });
  }
  expect(prevented).toBeTrue();
  expect(h.document.activeElement).toBe(get("loop-search"));

  get("loop-search").value = "sin-coincidencias-xyz";
  get("loop-search").oninput();
  expect(get("loop-search-clear").hidden).toBeFalse();
  expect(get("loop-count").textContent).toBe("0 sugerencias");
  const clearBtn = nodes(get("loop-list")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Limpiar búsqueda"),
  );
  expect(clearBtn).toBeTruthy();
  clearBtn.click();
  expect(get("loop-search").value).toBe("");
  expect(get("loop-search-clear").hidden).toBeTrue();
  expect(get("loop-count").textContent).toBe("2 sugerencias");
});

test("URL sync persists dashboard filters and hydrates state while stripping transient feedback params", async () => {
  const initial = sampleSnapshot();
  const h = createPanelHarness(initial, {
    hash: "#prs",
    search: "?state=conflict&level=complex&order=old&q=kanji&worker=pause",
  });
  await Promise.resolve();
  expect(h.elements.get("state").value).toBe("conflict");
  expect(h.elements.get("level").value).toBe("complex");
  expect(h.elements.get("order").value).toBe("old");
  expect(h.elements.get("search").value).toBe("kanji");
  expect(h.elements.get("notice").hidden).toBeFalse();

  const lastUrl = h.historyCalls.at(-1) ?? "";
  const parsed = new URL(lastUrl, origin);
  expect(parsed.hash).toBe("#prs");
  expect(parsed.searchParams.get("state")).toBe("conflict");
  expect(parsed.searchParams.get("level")).toBe("complex");
  expect(parsed.searchParams.get("order")).toBe("old");
  expect(parsed.searchParams.get("q")).toBe("kanji");
  expect(parsed.searchParams.has("worker")).toBeFalse();
  expect(parsed.searchParams.has("release")).toBeFalse();
  expect(parsed.searchParams.has("recover")).toBeFalse();

  // Clearing filters updates URL to strip filter params
  h.elements.get("clear").click();
  await Promise.resolve();
  const afterClear = new URL(h.historyCalls.at(-1) ?? "", origin);
  expect(afterClear.searchParams.has("state")).toBeFalse();
  expect(afterClear.searchParams.has("level")).toBeFalse();
  expect(afterClear.searchParams.get("q")).toBe("kanji");
});

test("Loops URL sync serializes active filters with replaceState, omits defaults, and clears on repo or section change", async () => {
  const repoB = "asaichi-coffee";
  const snapshot = sampleSnapshot({ prRepos: [repo, repoB], loopRepos: [repo, repoB] });
  const now = Date.now();
  const makeTask = (
    id: string,
    title: string,
    goalId: string,
    extra: Record<string, any> = {},
  ) => ({
    id,
    key: id,
    problem: title,
    title,
    goals: [goalId],
    state: "ACTIVE",
    updated: now - 1000,
    ...extra,
  });
  const board = {
    active: 10,
    limit: 10,
    revision: 1,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [
          { id: "g1", title: "Loop A" },
          { id: "g2", title: "Loop B" },
        ],
        solutions: [
          {
            key: "s1",
            rank: 1,
            title: "Fix auth token",
            problem: "Auth bug",
            goals: ["g1"],
            insights: ["i1"],
            advice: { verdict: "suggest", reason: "Clean" },
          },
          {
            key: "s2",
            rank: 2,
            title: "Check auth cache",
            problem: "Auth review",
            goals: ["g1"],
            insights: ["i2"],
            advice: { verdict: "review", reason: "Overlap" },
          },
        ],
        tasks: [
          ...Array.from({ length: 10 }, (_, idx) =>
            makeTask(`t-act-${idx}`, `Active item ${idx}`, "g1"),
          ),
          makeTask("t-rev-1", "Review PR", "g1", { readyForReview: true, pr: 55 }),
          makeTask("t-done-1", "Finished task", "g1", { state: "COMPLETED" }),
          makeTask("t-arch-1", "Archived task", "g1", {
            state: "COMPLETED",
            archived: true,
            archiveKey: "arch-1",
          }),
        ],
        dismissals: [
          {
            key: "d-1",
            problem: "Dismissed idea",
            title: "Dismissed idea",
            insight: "Not needed",
            reason: "Duplicate",
            state: "SENT",
            goals: ["g1"],
            updated: now - 500,
          },
        ],
      },
      {
        repo: repoB,
        at: now,
        ready: true,
        goals: [{ id: "g9", title: "Loop C" }],
        solutions: [],
        tasks: [],
        dismissals: [],
      },
    ],
  };

  let loopFetches = 0;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    fetchImpl: async (url: string) => {
      if (url === "/dashboard/loops") {
        loopFetches++;
        return new Response(JSON.stringify(board), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [el, ...(el?.children ?? []).flatMap(nodes)];
  const text = (el: any): string =>
    typeof el === "string" ? el : (el?.textContent || "") + (el?.children ?? []).map(text).join("");
  const currentUrl = () => new URL("/dashboard" + h.location.search + h.location.hash, origin);

  // Unfiltered #loops keeps the URL clean without default query params.
  expect(loopFetches).toBe(1);
  expect(currentUrl().pathname + currentUrl().search + currentUrl().hash).toBe("/dashboard#loops");

  // Loop selection, advice filter, and search update URL in place without extra network fetches.
  get("loop-select").value = `${repo}/g1`;
  get("loop-select").onchange({ target: get("loop-select") });
  expect(currentUrl().searchParams.get("loop")).toBe(`${repo}/g1`);
  expect(currentUrl().searchParams.has("tab")).toBeFalse();

  const reviewBtn = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Revisar"),
  );
  reviewBtn.click();
  expect(currentUrl().searchParams.get("advice")).toBe("review");
  expect(currentUrl().searchParams.has("verdict")).toBeFalse();

  get("loop-search").value = "auth";
  get("loop-search").oninput();
  expect(currentUrl().searchParams.get("q")).toBe("auth");
  get("loop-search-clear").click();
  expect(currentUrl().searchParams.has("q")).toBeFalse();

  // Switching to En curso clears advice, serializes tab=active, and pagination syncs page.
  get("loop-tabs").children[1].click();
  expect(currentUrl().searchParams.get("tab")).toBe("active");
  expect(currentUrl().searchParams.has("advice")).toBeFalse();
  expect(currentUrl().searchParams.has("page")).toBeFalse();

  get("loop-next").click();
  expect(currentUrl().searchParams.get("page")).toBe("1");
  get("loop-prev").click();
  expect(currentUrl().searchParams.has("page")).toBeFalse();

  // Switching to Por revisar and Historial sub-views updates tab and history params.
  get("loop-tabs").children[2].click();
  expect(currentUrl().searchParams.get("tab")).toBe("review");

  get("loop-tabs").children[3].click();
  expect(currentUrl().searchParams.get("tab")).toBe("history");
  expect(currentUrl().searchParams.has("history")).toBeFalse();

  const archivedBtn = nodes(get("loop-history")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Archivadas"),
  );
  archivedBtn.click();
  expect(currentUrl().searchParams.get("tab")).toBe("history");
  expect(currentUrl().searchParams.get("history")).toBe("archived");

  const dismissedBtn = nodes(get("loop-history")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Descartadas"),
  );
  dismissedBtn.click();
  expect(currentUrl().searchParams.get("tab")).toBe("history");
  expect(currentUrl().searchParams.get("history")).toBe("dismissed");

  // Explicitly selecting Pendientes preserves tab=pending and clears history.
  get("loop-tabs").children[0].click();
  expect(currentUrl().searchParams.get("tab")).toBe("pending");
  expect(currentUrl().searchParams.has("history")).toBeFalse();
  expect(loopFetches).toBe(1);

  // Changing #repo clears Loops-specific params while preserving the selected repo.
  get("loop-tabs").children[1].click();
  get("loop-search").value = "Active";
  get("loop-search").oninput();
  get("repo").value = repoB;
  get("repo").onchange();
  expect(currentUrl().searchParams.get("repo")).toBe(repoB);
  expect(currentUrl().searchParams.has("loop")).toBeFalse();
  expect(currentUrl().searchParams.has("tab")).toBeFalse();
  expect(currentUrl().searchParams.has("advice")).toBeFalse();
  expect(currentUrl().searchParams.has("history")).toBeFalse();
  expect(currentUrl().searchParams.has("q")).toBeFalse();
  expect(currentUrl().searchParams.has("page")).toBeFalse();

  // Switching away from #loops to #prs and #resumen removes Loops query parameters.
  get("repo").value = "";
  get("repo").onchange();
  get("loop-select").value = `${repo}/g1`;
  get("loop-select").onchange({ target: get("loop-select") });
  get("loop-tabs").children[3].click();
  nodes(get("loop-history"))
    .find((n) => n.tagName === "BUTTON" && text(n).includes("Archivadas"))
    .click();
  get("loop-search").value = "Archived";
  get("loop-search").oninput();
  expect(currentUrl().searchParams.get("loop")).toBe(`${repo}/g1`);

  h.location.hash = "#prs";
  h.window.onhashchange({ oldURL: origin + "/dashboard" + h.location.search + "#loops" });
  await Promise.resolve();
  expect(currentUrl().hash).toBe("#prs");
  expect(currentUrl().searchParams.has("loop")).toBeFalse();
  expect(currentUrl().searchParams.has("tab")).toBeFalse();
  expect(currentUrl().searchParams.has("advice")).toBeFalse();
  expect(currentUrl().searchParams.has("history")).toBeFalse();
  expect(currentUrl().searchParams.has("q")).toBeFalse();
  expect(currentUrl().searchParams.has("page")).toBeFalse();
});

test("Loops URL hydration restores filters, ignores invalid params, cleans stale loop, and clamps page", async () => {
  const repoB = "asaichi-coffee";
  const snapshot = sampleSnapshot({ prRepos: [repo, repoB], loopRepos: [repo, repoB] });
  const now = Date.now();
  const board = {
    active: 10,
    limit: 10,
    revision: 2,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [
          { id: "g1", title: "Loop A" },
          { id: "g2", title: "Loop B" },
        ],
        solutions: Array.from({ length: 10 }, (_, idx) => ({
          key: `s-rev-${idx}`,
          rank: idx + 1,
          title: `Auth review ${idx}`,
          problem: `Auth issue ${idx}`,
          goals: ["g1"],
          insights: [`i-rev-${idx}`],
          advice: { verdict: "review", reason: "Check PR" },
        })),
        tasks: [
          ...Array.from({ length: 10 }, (_, idx) => ({
            id: `t-act-${idx}`,
            key: `t-act-${idx}`,
            problem: `Active ${idx}`,
            title: `Active ${idx}`,
            goals: ["g1"],
            state: "ACTIVE",
            updated: now - idx * 1000,
          })),
          {
            id: "t-arch-1",
            key: "t-arch-1",
            problem: "Archived migration",
            title: "Archived migration",
            goals: ["g2"],
            state: "COMPLETED",
            archived: true,
            archiveKey: "arch-1",
            updated: now - 500,
          },
        ],
        dismissals: [],
      },
      {
        repo: repoB,
        at: now,
        ready: true,
        goals: [{ id: "g9", title: "Loop C" }],
        solutions: [],
        tasks: [],
        dismissals: [],
      },
    ],
  };

  const makeHarness = async (search: string) => {
    const h = createPanelHarness(snapshot, {
      hash: "#loops",
      search,
      fetchImpl: async (url: string) => {
        if (url === "/dashboard/loops") {
          return new Response(JSON.stringify(board), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    const url = new URL("/dashboard" + h.location.search + h.location.hash, origin);
    return { h, url, get: (id: string) => h.elements.get(id) };
  };

  // 1. Full filtered hydration on Pendientes (repo, loop, advice, q, page)
  {
    const { url, get } = await makeHarness(
      `?repo=${repo}&loop=${encodeURIComponent(`${repo}/g1`)}&advice=review&q=Auth&page=1`,
    );
    expect(get("repo").value).toBe(repo);
    expect(get("loop-select").value).toBe(`${repo}/g1`);
    expect(get("loop-search").value).toBe("Auth");
    expect(get("loop-search-clear").hidden).toBeFalse();
    expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
    expect(get("loop-page").textContent).toBe("2 de 2");
    expect(url.searchParams.get("repo")).toBe(repo);
    expect(url.searchParams.get("loop")).toBe(`${repo}/g1`);
    expect(url.searchParams.get("advice")).toBe("review");
    expect(url.searchParams.get("q")).toBe("Auth");
    expect(url.searchParams.get("page")).toBe("1");
  }

  // 2. Hydrating Historial + archived sub-view
  {
    const { url, get } = await makeHarness(
      `?loop=${encodeURIComponent(`${repo}/g2`)}&tab=history&history=archived&q=migration`,
    );
    expect(get("loop-tabs").children[3].getAttribute("aria-pressed")).toBe("true");
    expect(get("loop-metric").textContent).toBe("Tareas archivadas");
    expect(get("loop-count").textContent).toBe("1 tarea");
    expect(url.searchParams.get("tab")).toBe("history");
    expect(url.searchParams.get("history")).toBe("archived");
    expect(url.searchParams.get("q")).toBe("migration");
  }

  // 3. Invalid parameters fall back to defaults without errors and are stripped from the URL
  {
    const { url, get } = await makeHarness("?tab=bogus&advice=invalid&history=nope&page=-2");
    expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
    expect(get("loop-page").textContent).toBe("1 de 2");
    expect(url.search).toBe("");
    expect(url.hash).toBe("#loops");
  }

  // 4. Cross-tab mismatched params and non-integer page are ignored safely
  {
    const { url, get } = await makeHarness("?tab=active&advice=suggest&history=archived&page=2abc");
    expect(get("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
    expect(get("loop-page").textContent).toBe("1 de 2");
    expect(url.searchParams.get("tab")).toBe("active");
    expect(url.searchParams.has("advice")).toBeFalse();
    expect(url.searchParams.has("history")).toBeFalse();
    expect(url.searchParams.has("page")).toBeFalse();
  }

  // 5. Stale loop triggers existing info notice and removes stale loop + page from URL
  {
    const { url, get } = await makeHarness(`?loop=${encodeURIComponent(`${repo}/removed`)}&page=3`);
    expect(get("loop-select").value).toBe("");
    expect(get("loop-page").textContent).toBe("1 de 2");
    expect(get("notice").hidden).toBeFalse();
    expect(get("notice").firstElementChild.textContent).toContain(
      "El filtro de loop anterior ya no existe",
    );
    expect(url.searchParams.has("loop")).toBeFalse();
    expect(url.searchParams.has("page")).toBeFalse();
  }

  // 6. Out-of-bounds page clamps to last available page and updates URL
  {
    const { url, get } = await makeHarness("?tab=active&page=99");
    expect(get("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
    expect(get("loop-page").textContent).toBe("2 de 2");
    expect(url.searchParams.get("tab")).toBe("active");
    expect(url.searchParams.get("page")).toBe("1");
  }
});

test("Loops starting a task from default Pendientes persists tab=active in the URL across reload with pending suggestions", async () => {
  const snapshot = sampleSnapshot({ prRepos: [repo], loopRepos: [repo] });
  const now = Date.now();
  const remainingSolution = {
    key: "s2",
    rank: 2,
    title: "Keep second suggestion",
    problem: "Second pending issue",
    goals: ["g1"],
    insights: ["i2"],
    advice: { verdict: "suggest", reason: "Clean" },
  };
  const initialBoard = {
    active: 0,
    limit: 5,
    revision: 1,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [{ id: "g1", title: "Loop A" }],
        solutions: [
          {
            key: "s1",
            rank: 1,
            title: "Start first suggestion",
            problem: "First pending issue",
            goals: ["g1"],
            insights: ["i1"],
            advice: { verdict: "suggest", reason: "Clean" },
          },
          remainingSolution,
        ],
        tasks: [],
        dismissals: [],
      },
    ],
  };
  const boardAfterStart = {
    active: 1,
    limit: 5,
    revision: 2,
    projects: [
      {
        repo,
        at: now + 1000,
        ready: true,
        goals: [{ id: "g1", title: "Loop A" }],
        solutions: [remainingSolution],
        tasks: [
          {
            id: "t-started-1",
            key: "t-started-1",
            problem: "First pending issue",
            title: "Start first suggestion",
            goals: ["g1"],
            state: "PENDING",
            updated: now + 1000,
          },
        ],
        dismissals: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    fetchImpl: async (url: string, init?: any) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        return Response.json({
          result: "queued",
          csrf: "csrf-next",
          board: boardAfterStart,
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json(initialBoard);
      }
      return Response.json({});
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...(el?.children ?? []).filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any): string =>
    typeof el === "string" ? el : (el?.textContent || "") + (el?.children ?? []).map(text).join("");
  const currentUrl = () => new URL("/dashboard" + h.location.search + h.location.hash, origin);

  // Initial load on default Pendientes omits tab from the URL.
  expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(currentUrl().searchParams.has("tab")).toBeFalse();

  // Start the first task without having explicitly clicked any tab.
  const firstCheckbox = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  firstCheckbox.checked = true;
  firstCheckbox.onchange();
  const startSelectionBtn = nodes(get("loop-selection")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Iniciar selección (1)"),
  );
  startSelectionBtn.click();

  const form = nodes(get("detail-content")).find((n) => n.tagName === "FORM");
  await form.onsubmit({ preventDefault() {} });

  // Panel switches to En curso and serializes tab=active into the URL.
  expect(get("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
  expect(currentUrl().searchParams.get("tab")).toBe("active");

  // Reloading the resulting URL while pending suggestions remain preserves En curso.
  const reloaded = createPanelHarness(snapshot, {
    hash: h.location.hash,
    search: h.location.search,
    fetchImpl: async (url: string) => {
      if (url === "/dashboard/loops") {
        return Response.json(boardAfterStart);
      }
      return Response.json({});
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  const reloadedUrl = new URL(
    "/dashboard" + reloaded.location.search + reloaded.location.hash,
    origin,
  );
  expect(reloaded.elements.get("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
  expect(reloadedUrl.searchParams.get("tab")).toBe("active");
});

test("Loops preserves explicit tab=pending across reloads when Pendientes is empty while omitting tab on automatic selection", async () => {
  const snapshot = sampleSnapshot({ prRepos: [repo], loopRepos: [repo] });
  const now = Date.now();
  const board = {
    active: 1,
    limit: 5,
    revision: 1,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [{ id: "g1", title: "Loop A" }],
        solutions: [],
        tasks: [
          {
            id: "t-act-1",
            key: "t-act-1",
            problem: "Active work",
            title: "Active work",
            goals: ["g1"],
            state: "ACTIVE",
            updated: now - 1000,
          },
        ],
        dismissals: [],
      },
    ],
  };
  const fetchImpl = async (url: string) =>
    url === "/dashboard/loops" ? Response.json(board) : Response.json({});

  // 1. Automatic selection picks first non-empty tab (En curso) without polluting the URL.
  const auto = createPanelHarness(snapshot, { hash: "#loops", fetchImpl });
  await new Promise((r) => setTimeout(r, 0));
  const autoUrl = () => new URL("/dashboard" + auto.location.search + auto.location.hash, origin);
  expect(auto.elements.get("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
  expect(autoUrl().searchParams.has("tab")).toBeFalse();

  // 2. Explicitly clicking Pendientes serializes tab=pending and stays on Pendientes after reload.
  auto.elements.get("loop-tabs").children[0].click();
  expect(auto.elements.get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(autoUrl().searchParams.get("tab")).toBe("pending");

  const reloaded = createPanelHarness(snapshot, {
    hash: auto.location.hash,
    search: auto.location.search,
    fetchImpl,
  });
  await new Promise((r) => setTimeout(r, 0));
  const reloadedUrl = new URL(
    "/dashboard" + reloaded.location.search + reloaded.location.hash,
    origin,
  );
  expect(reloaded.elements.get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(reloadedUrl.searchParams.get("tab")).toBe("pending");

  // 3. Direct ?tab=pending#loops navigation keeps tab=pending in the URL and stays on Pendientes.
  const direct = createPanelHarness(snapshot, {
    hash: "#loops",
    search: "?tab=pending",
    fetchImpl,
  });
  await new Promise((r) => setTimeout(r, 0));
  const directUrl = new URL("/dashboard" + direct.location.search + direct.location.hash, origin);
  expect(direct.elements.get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(directUrl.searchParams.get("tab")).toBe("pending");
});

test("#search input debounces displayList() by 150ms and cancels pending timers on reset, mode switch, and navigation", async () => {
  const h = createPanelHarness(sampleSnapshot(), {
    hash: "#resumen",
    manualTimers: true,
  });

  // 5 rapid keystrokes should schedule only 1 active 150ms timer and not rebuild immediately.
  h.resetListRebuilds();
  const search = h.elements.get("search");
  for (const text of ["k", "ka", "kan", "kanj", "kanji"]) {
    search.value = text;
    search.oninput();
  }
  expect(h.listRebuilds).toBe(0);
  expect(h.timers.size).toBe(1);
  const [entry] = [...h.timers.values()];
  expect(entry.ms).toBe(150);

  // Fire timer -> resets page to 0 and runs displayList() once.
  h.api.setPage(3);
  entry.fn();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.api.getPage()).toBe(0);
  expect(h.listRebuilds).toBe(1);
  expect(h.api.getSearchTimer()).toBeNull();

  // Cancellation 1: resetFilters() cancels pending timer.
  h.timers.clear();
  search.value = "pending";
  search.oninput();
  expect(h.timers.size).toBe(1);
  h.api.resetFilters();
  expect(h.timers.size).toBe(0);
  expect(h.api.getSearchTimer()).toBeNull();

  // Cancellation 2: mode() cancels pending timer.
  search.value = "pending";
  search.oninput();
  expect(h.timers.size).toBe(1);
  h.api.mode(true);
  expect(h.timers.size).toBe(0);
  expect(h.api.getSearchTimer()).toBeNull();

  // Cancellation 3: window.onhashchange cancels pending timer.
  search.value = "pending";
  search.oninput();
  expect(h.timers.size).toBe(1);
  h.location.hash = "#prs";
  h.window.onhashchange();
  expect(h.timers.size).toBe(0);
  expect(h.api.getSearchTimer()).toBeNull();
});

test("#search oninput toggles #search-clear immediately before the 150ms debounce fires", async () => {
  const h = createPanelHarness(sampleSnapshot(), {
    hash: "#resumen",
    manualTimers: true,
  });

  h.resetListRebuilds();
  const search = h.elements.get("search");
  const searchClear = h.elements.get("search-clear");
  expect(searchClear.hidden).toBeTrue();

  // Typing shows #search-clear immediately without waiting for the 150ms debounce.
  search.value = "k";
  search.oninput();
  expect(searchClear.hidden).toBeFalse();
  expect(h.listRebuilds).toBe(0);
  expect(h.timers.size).toBe(1);

  // Clearing the input hides #search-clear immediately without waiting for the 150ms debounce.
  search.value = "";
  search.oninput();
  expect(searchClear.hidden).toBeTrue();
  expect(h.listRebuilds).toBe(0);
  expect(h.timers.size).toBe(1);
});

test("dashboard client assets harden release notes, refresh, and state fallbacks", async () => {
  const { send, login } = setup();
  await login();
  const page = await (await send("")).text();

  // Continuous spinner animation during slow refreshes
  expect(dashboardAssets.dashboardCss.content).toMatch(
    /#refresh\[aria-busy\] \.icon\s*\{\s*animation: spin 0?\.55s linear infinite;?\s*\}/,
  );

  const script = extractDashboardScript(page);
  expect(() => new Function(script)).not.toThrow();

  const code = script.replace(/\s+/g, " ");

  // Release notes cancellation, 401 login link, 404 separation, and transient retry
  expect(code).toContain("new AbortController()");
  expect(code).toContain("AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])");
  expect(code).toContain("abortReleaseNotes()");
  expect(code).toContain('error?.name === "AbortError"');
  expect(code).toContain('login.href = "/dashboard/login"');
  expect(code).toContain("if (response.status === 404)");
  expect(code).toContain('"Reintentar cargar notas"');

  // Dialog catch-up refresh, notice retry cleanup, and null-safe focus restoration
  expect(code).toContain("let pendingRefresh = false;");
  expect(code).toContain("pendingRefresh = true;");
  expect(code).toContain('dialog.addEventListener("close"');
  expect(code).toContain(
    'pendingRefresh && !document.hidden && !document.querySelector("dialog[open]")',
  );
  expect(code).toContain('box.querySelector(".notice-action")?.remove()');
  expect(code).toContain('{ label: "Reintentar", onClick: () => refresh()');
  expect(code).toContain("if (focused && !focused.isConnected)");

  // Fallback dictionary lookups, normalized batch-map verdict, and quota guards
  expect(code).toContain(
    "Object.hasOwn(levels, detail?.level) ? levels[detail.level] : levels.unknown",
  );
  expect(code).toContain("Object.hasOwn(verdicts, key) ? verdicts[key] : verdicts.unknown");
  expect(code).toContain(
    'Object.hasOwn(releaseStates, state) ? releaseStates[state] : [state || "Desconocido", "muted"]',
  );
  expect(code).toContain("const verdict = verdictKey(b);");
  expect(code).toContain("(verdicts[verdict] || verdicts.unknown)[0]");
  expect(code).toContain("Object.hasOwn(levels, levelKey) ? levels[levelKey] : levels.unknown");
  expect(code).toContain('["revision", data.quota?.revision ?? 0]');
  expect(code).toContain("const limitsPanel = data.quota");
  expect(code).toContain("const pausePanel = data.stopped");
});

test("onboarding statuses report structured alert flags for ok, incomplete, error, and legacy entries", async () => {
  const { panel, send, login } = setup();
  panel.onboarding["healthy-repo"] = {
    status: "ok",
    routinesReady: true,
    redirectedPRs: 2,
    policyDelivery: "sent",
  };
  panel.onboarding["missing-routines"] = {
    status: "ok",
    routinesReady: false,
    redirectedPRs: 0,
    policyDelivery: "sent",
  };
  panel.onboarding["stitch-error"] = {
    status: "ok",
    routinesReady: true,
    redirectedPRs: 1,
    policyDelivery: "retry",
  };
  panel.onboarding["thrown-error"] = {
    status: "error",
    errorCode: "github_api_error",
  };
  await login();
  const snapshot = await (await send("/data")).json();
  const source = uiText("panel.js");
  const fmtStart = source.indexOf("const policyDeliveryStates = {");
  const fmtEnd = source.indexOf("const active = [");
  const infoStart = source.indexOf("function onboardingInfo(entry)");
  const infoEnd = source.indexOf("function workerForm(");
  const helpers = new Function(
    "span",
    "data",
    `${source.slice(fmtStart, fmtEnd)}
    ${source.slice(infoStart, infoEnd)}
    return { onboardingInfo, hasOnboardingAlert };`,
  )((cls: string, text: string) => ({ cls, text }), snapshot);

  expect(helpers.onboardingInfo(snapshot.onboarding["healthy-repo"]).error).toBe(false);
  expect(helpers.onboardingInfo(snapshot.onboarding["missing-routines"]).error).toBe(true);
  expect(helpers.onboardingInfo(snapshot.onboarding["stitch-error"]).error).toBe(true);
  expect(helpers.onboardingInfo(snapshot.onboarding["thrown-error"]).error).toBe(true);
  expect(helpers.onboardingInfo("GitHub API timeout").error).toBe(true);
  expect(helpers.hasOnboardingAlert()).toBe(true);
});

test("requesting Codex never queues integration or authorizes a merge", async () => {
  const { panel, send, login } = setupWithLoops([repo, ownRepo]);
  const sha = "a".repeat(40);
  const pr = {
    number: 32,
    title: "Improve project filters",
    headRefName: "stitch/filters",
    headRefOid: sha,
    baseRefName: "develop",
    updatedAt: "2026-12-18T04:00:00Z",
    state: "OPEN",
    labels: { nodes: [] },
    reviews: { totalCount: 0 },
    commits: { totalCount: 1 },
  };
  const pullRequests = {
    nodes: [pr, { ...pr, number: 25, state: "MERGED", updatedAt: "2026-12-17T18:00:00Z" }],
    pageInfo: { hasNextPage: false },
  };
  const request = async () => Response.json({ data: { repository: { pullRequests } } });
  for (const project of [ownRepo, "inactive"])
    await panel.metrics.sync(project, request as unknown as typeof fetch);

  expect(await (await send("")).text()).not.toContain(pr.title);
  await login();
  const data = await (await send("/data")).json();
  expect(data.rows).toMatchObject([{ repo: ownRepo, num: 32, integrated: false }]);
  expect(data.unmergedTotal).toBe(1);
  expect(data.integratedTotal).toBe(1);
  expect(data.rows[0].reviewAction).toEqual({ kind: "codex", status: "ready" });
  expect(data.prRepos).toEqual([repo, "spoty-stats", ownRepo]);
  expect(data.stamps).toMatchObject([{ repo: ownRepo }]);
  expect(data.batchRepos).not.toContain(ownRepo);
  expect(data.publish).not.toContain(ownRepo);
  expect(await (await send("")).text()).toContain(pr.title);
  const integratedRes = await (await send("/prs?integrated=1")).json();
  expect(integratedRes.items).toMatchObject([{ repo: ownRepo, num: 25, integrated: true }]);
  expect(integratedRes.items[0].reviewAction).toBeUndefined();
  const detailRes = await send("/pr?repo=" + ownRepo + "&num=32");
  expect(detailRes.status).toBe(200);
  expect((await detailRes.json()).pr).toMatchObject({
    repo: ownRepo,
    num: 32,
  });

  const review = { csrf: data.csrf, repo: ownRepo, pr: "32", sha, batch: "" };
  expect((await send("/review", review)).status).toBe(400);
  const path = "/codex-review";
  expect((await setup().send(path, review)).status).toBe(403);
  expect((await send(path, review, "null")).status).toBe(403);
  expect((await send(path, { ...review, csrf: "bad" })).status).toBe(403);
  for (const bad of [{ repo }, { pr: "0" }, { sha: "abc" }, { batch: "id" }])
    expect((await send(path, { ...review, ...bad })).status).toBe(400);
  for (const stale of [{ pr: "25" }, { sha: "b".repeat(40) }])
    expect((await send(path, { ...review, ...stale })).status).toBe(409);

  const controls = panel.worker.controls;
  const change = (s: string) =>
    controls.change(new URLSearchParams(s), panel.batchRepos, panel.scopes);
  change("action=pause&revision=0");
  expect((await send(path, review)).status).toBe(409);
  change("action=resume&revision=1&limit=6");
  change("action=stop&scope=" + ownRepo + "&revision=2");
  expect((await send(path, review)).status).toBe(409);
  change("action=start&scope=" + ownRepo + "&revision=3");

  let wakes = 0;
  panel.wake = () => wakes++;
  const writes: unknown[] = [];
  panel.codex.client =
    () =>
    async (route, method = "GET", body) => {
      if (method === "POST") {
        writes.push([route, body]);
        return { id: 765, body: "@codex review" };
      }
      if (route === "pulls/32")
        return {
          number: 32,
          state: "open",
          draft: false,
          labels: [],
          base: { ref: "develop" },
          head: {
            ref: "stitch/filters",
            sha,
            repo: { full_name: "franprince/" + ownRepo },
          },
        };
      return [];
    };
  const result = await (await send(path, review)).json();
  expect(result).toMatchObject({ result: "sent", commentId: 765 });
  expect((await send(path, review)).status).toBe(403);
  expect((await send(path, { ...review, csrf: result.csrf })).status).toBe(409);
  expect(writes).toEqual([["issues/32/comments", { body: "@codex review" }]]);
  expect(panel.snapshot("").rows[0]).toMatchObject({
    integrated: false,
    reviewed: false,
    reviewAction: { kind: "codex", status: "sent", commentId: 765 },
  });
  expect(wakes).toBe(0);
  expect(panel.worker.requests.pending(ownRepo)).toEqual([]);
  expect(panel.worker.all()).toEqual([]);
  expect(panel.releases.list()).toEqual([]);
});

test("merging from the panel requires a separate owner confirmation for the reviewed revision", async () => {
  const { panel, send, login } = setupWithLoops([ownRepo]);
  const sha = "a".repeat(40);
  const bot = "chatgpt-codex-connector";
  const body =
    "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
    JSON.stringify({
      code_review: {
        status: "completed",
        commit_sha: sha,
        has_any_findings: false,
        has_unresolved_findings: false,
      },
    }) +
    " -->";
  const pr = {
    number: 5,
    title: "Remove dead symbols",
    headRefName: "stitch/cleanup",
    headRefOid: sha,
    baseRefName: "develop",
    state: "OPEN",
    isDraft: false,
    updatedAt: new Date().toISOString(),
    labels: { nodes: [] },
    reviews: { totalCount: 0 },
    commits: { totalCount: 2 },
    comments: { nodes: [{ author: { login: bot, __typename: "Bot" }, body }] },
  };
  const sync = () =>
    panel.metrics.sync(ownRepo, (async () =>
      Response.json({
        data: {
          repository: {
            pullRequests: {
              nodes: [pr],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      })) as unknown as typeof fetch);
  const writes: unknown[] = [];
  panel.codex.client =
    () =>
    async (route, method = "GET") => {
      if (method !== "GET") throw Error("Unexpected write");
      if (route === "issues/5/comments?per_page=100")
        return [{ id: 1, user: { login: bot + "[bot]", type: "Bot" }, body }];
      if (route === "pulls/5")
        return {
          number: 5,
          state: "open",
          draft: false,
          merged: false,
          labels: [],
          base: { ref: "develop" },
          mergeable: true,
          mergeable_state: "clean",
          head: {
            ref: pr.headRefName,
            sha,
            repo: { full_name: "franprince/" + ownRepo },
          },
        };
      return [];
    };
  panel.codex.mergePull = async (num, head) => {
    writes.push([num, head]);
    return { merged: true, sha: "b".repeat(40) };
  };
  let wakes = 0;
  panel.wake = () => wakes++;
  await sync();
  await login();
  const { csrf, rows } = await (await send("/data")).json();
  expect(rows[0]).toMatchObject({
    canMerge: true,
    codexReview: "CLEAN",
    githubReviewed: false,
    integrated: false,
  });
  const path = "/orchestrator-merge";
  const form = {
    csrf,
    repo: ownRepo,
    pr: "5",
    sha,
    confirm: "develop",
    batch: "",
  };
  expect((await setup().send(path, form)).status).toBe(403);
  expect((await send(path, form, "null")).status).toBe(403);
  expect((await send(path, { ...form, csrf: "bad" })).status).toBe(403);
  for (const bad of [
    { repo },
    { pr: "0" },
    { sha: "a" },
    { confirm: "" },
    { confirm: "main" },
    { batch: "id" },
  ])
    expect((await send(path, { ...form, ...bad })).status).toBe(400);
  expect((await send("/codex-review", form)).status).toBe(409);
  expect((await send(path, { ...form, sha: "f".repeat(40) })).status).toBe(409);
  const clean = panel.metrics.rows()[0];
  for (const change of [
    { codexReview: "FINDINGS" },
    { codexReview: "RUNNING" },
    { codexReview: "COMMENTED" },
    { codexReview: "UNKNOWN" },
    { codexReview: undefined },
    { reviewDecision: "REVIEW_REQUIRED" },
    { draft: true },
    { state: "CLOSED" },
    { conflict: true },
    { rejected: true },
    { base: "main" },
  ]) {
    panel.metrics.db.run("UPDATE metrics SET data=?", [JSON.stringify({ ...clean, ...change })]);
    expect(panel.snapshot("").rows[0].canMerge).toBeFalsy();
    expect((await send(path, form)).status).toBe(409);
  }
  await sync();
  expect(writes).toEqual([]);
  const result = await (await send(path, form)).json();
  expect(result.result).toBe("merged");
  expect(result.csrf).not.toBe(csrf);
  expect((await send(path, form)).status).toBe(403);
  expect((await send(path, { ...form, csrf: result.csrf })).status).toBe(409);
  // An overlapping metrics poll can return a stale OPEN snapshot after the PUT.
  await sync();
  expect(panel.snapshot("").rows).toEqual([]);
  expect(panel.snapshot("").integratedTotal).toBe(1);
  expect(panel.listPRs(new URLSearchParams({ integrated: "1" })).items[0]).toMatchObject({
    state: "MERGED",
    integrated: true,
  });
  expect(writes).toEqual([[5, sha]]);
  expect(wakes).toBe(0);
  expect(panel.worker.all()).toEqual([]);
  expect(panel.releases.list()).toEqual([]);
});

test("only a same-origin owner can queue Loop tasks or update settings, including the orchestrator", async () => {
  const { panel, send, login } = setup();
  const example = {
    id: "option",
    key: "key",
    insights: ["i"],
    title: "private solution",
    goals: ["g"],
    updated: 1,
    summary: "example",
    problem: "problem",
  };
  panel.loops = new Loops(
    panel.worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "private-workspace",
        goals: [{ id: "g", title: "goal" }],
        solutions: [example],
        tasks: [],
      }),
      check: async () => true,
      start: async () => {
        throw Error("Must not start from the HTTP handler");
      },
    },
    (r) => panel.worker.controls.stopped(r),
    panel.metrics,
  );
  await panel.loops.tick();
  expect((await send("/loops")).status).toBe(401);
  await login();
  const snapshot = await (await send("/data")).json();
  expect(snapshot.repos).not.toContain(ownRepo);
  expect(snapshot.publish).not.toContain(ownRepo);
  expect(snapshot.loopRepos).toEqual([ownRepo]);
  expect(JSON.stringify(snapshot)).not.toContain("private solution");
  const resp = await send("/loops");
  expect(resp.headers.get("cache-control")).toBe("private, no-cache");
  const text = await resp.text();
  expect(text).toContain("private solution");
  expect(text).not.toContain("private-workspace");
  const form = {
    csrf: snapshot.csrf,
    revision: "0",
    action: "start",
    pick: "key",
    confirm: "1",
  };
  expect((await send("/loops", form, "https://elsewhere.example")).status).toBe(403);
  expect((await send("/loops", { ...form, csrf: "bad" })).status).toBe(403);
  expect((await send("/loops", { ...form, confirm: "0" })).status).toBe(400);
  expect((await send("/loops", { ...form, pick: "other-workspace" })).status).toBe(409);
  const response = await (await send("/loops", form)).json();
  expect(response.result).toBe("queued");
  expect(response.board.projects[0].tasks[0].state).toBe("PENDING");
  expect((await send("/loops", form)).status).toBe(403);
  const settings = {
    csrf: response.csrf,
    action: "settings",
    confirm: "settings",
    revision: "0",
    limit: "2",
  };
  expect((await send("/loops", { ...settings, limit: "0" })).status).toBe(400);
  const updated = await (await send("/loops", settings)).json();
  expect(updated.board.limit).toBe(2);
  expect((await send("/loops", { ...settings, csrf: updated.csrf })).status).toBe(409);
  expect(
    (
      await send("/release", {
        csrf: updated.csrf,
        repo: ownRepo,
        confirm: ownRepo,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await send("/worker", {
        csrf: updated.csrf,
        action: "stop",
        scope: ownRepo,
        revision: "0",
      })
    ).status,
  ).toBe(303);
  expect(panel.loops.view().projects[0].paused).toBeTrue();
});

test("dashboard markup configures ARIA groups, Loops live region, persistent notice live regions, and #guide tabindex", async () => {
  const { send, login } = setup();
  await login();
  const page = await (await send("")).text();

  // Requirement 1: #loop-tabs and #modes have role="group" and non-empty aria-label
  expect(page).toContain(
    '<div class="switch flex" id="loop-tabs" role="group" aria-label="Estado de las tareas"></div>',
  );
  expect(page).toContain(
    '<div class="switch flex" id="modes" role="group" aria-label="Vista de lotes">',
  );

  // Requirement 3: #loop-list omits aria-live while #loop-count has aria-live="polite"
  expect(page).toContain('<div id="loop-list"></div>');
  expect(page).not.toContain('id="loop-list" aria-live');
  expect(page).toContain('<span id="loop-count" aria-live="polite"></span>');

  // Requirement 4: persistent #notice-status and #notice-alert mounted without hidden
  expect(page).toContain(
    '<div id="notice-status" role="status" aria-live="polite" aria-atomic="true"></div>',
  );
  expect(page).toContain(
    '<div id="notice-alert" role="alert" aria-live="assertive" aria-atomic="true"></div>',
  );
  expect(page).toContain('<div id="notice" class="flex" hidden><span></span>');
  expect(page).not.toContain('id="notice" role="status"');

  // Requirement 6: #guide is programmatically focusable
  expect(page).toContain('<h2 id="guide" tabindex="-1">Cómo funciona Stitch</h2>');
  expect(page).toContain(
    "<strong>Actualizar loops</strong> y las acciones manuales en Loops (iniciar tareas, guardar límites, reintentar descartes o cancelar pedidos en cola) interrumpen las consultas automáticas a APIs de modelos en curso para responder antes.",
  );
  expect(page).toContain(
    "sigue contando en el cupo de <strong>Consultas por API en 24 h</strong>; un disparo de rutina de Claude ya enviado se deja terminar para conservar su sesión y evitar duplicados.",
  );
});

test("Loops imports only checked apps, reloads stale choices and keeps preview-only tasks disabled", async () => {
  const snapshot = { ...sampleSnapshot({ loopRepos: [repo] }), canImportLoops: true };
  let imported = false;
  let lists = 0;
  const submissions: URLSearchParams[] = [];
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          submissions.push(new URLSearchParams(options.body));
          if (submissions.length === 1) return new Response(null, { status: 409 });
          imported = true;
          return Response.json({ result: "imported", csrf: "next" });
        }
        lists++;
        return Response.json({
          apps: [
            { repo: "new-app", branch: "", key: "pick-" + lists, status: "available" },
            { repo: "other-app", branch: "develop", key: "other", status: "available" },
            { repo, status: "configured" },
          ],
        });
      }
      if (url === "/dashboard/loops")
        return Response.json({
          active: 0,
          limit: 5,
          revision: 0,
          projects: imported
            ? [
                {
                  repo: "new-app",
                  at: Date.now(),
                  ready: true,
                  readOnly: true,
                  tasks: [],
                  goals: [{ id: "g", title: "Foco" }],
                  solutions: sampleLoopSolutions(),
                },
              ]
            : [],
        });
      return Response.json(
        imported
          ? {
              ...snapshot,
              csrf: "next",
              loopRepos: [repo, "new-app"],
              prRepos: [...snapshot.prRepos, "new-app"],
            }
          : snapshot,
      );
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };
  expect(lists).toBe(0);
  expect(get("loop-import").hidden).toBeFalse();
  await get("loop-import").onclick();
  for (const attempt of [1, 2]) {
    const [pick, other] = dialog().querySelectorAll("input");
    expect(dialog().querySelectorAll("input")).toHaveLength(2);
    expect(other.disabled).toBeFalse();
    expect(allText(dialog())).toContain("Configuradas en el servidor (1)");
    expect(allText(dialog())).toContain("Configurada en el servidor");
    const [, retry, submit] = dialog().querySelectorAll("button");
    expect(submit.disabled).toBeTrue();
    pick.checked = true;
    pick.onchange();
    expect(submit.disabled).toBeFalse();
    await submit.onclick();
    expect(submissions.at(-1)?.getAll("pick")).toEqual(["pick-" + attempt]);
    expect(submissions.at(-1)?.get("confirm")).toBe("import:1");
    expect(submissions.at(-1)?.get("csrf")).toBe(snapshot.csrf);
    if (attempt === 1) {
      expect(retry.hidden).toBeFalse();
      await retry.onclick();
    }
  }
  expect(get("detail").open).toBeFalse();
  expect(get("loop-list").querySelectorAll("input")).toHaveLength(0);
  const rowButtons = get("loop-list").querySelectorAll("button");
  expect(
    rowButtons.some((b: any) => b.getAttribute("aria-label")?.startsWith("Ver detalle de ")),
  ).toBeTrue();
  expect(
    rowButtons.some((b: any) => b.getAttribute("aria-label")?.startsWith("Iniciar ")),
  ).toBeFalse();
  expect(get("repo").children.some((o: { value: string }) => o.value === "new-app")).toBeTrue();
});

test("Gestionar apps groups imported, available, and server-configured apps and supports inline Quitar confirmation", async () => {
  const { send, login } = setup();
  await login();
  const page = await (await send("")).text();
  expect(page).toContain('id="loop-import"');
  expect(page).toContain("Gestionar apps");

  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
    canImportLoops: true,
  };
  let removed = false;
  const submissions: URLSearchParams[] = [];
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          const body = new URLSearchParams(options.body);
          submissions.push(body);
          if (body.get("action") === "remove") {
            removed = true;
            return Response.json({ result: "removed", csrf: "next-csrf" });
          }
        }
        return Response.json({
          apps: [
            ...(removed ? [] : [{ repo: importedRepo, branch: "develop", status: "added" }]),
            { repo: "second-app", branch: "develop", key: "k-second", status: "available" },
            { repo, branch: "main", status: "configured" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: 0,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [],
            },
            ...(removed
              ? []
              : [
                  {
                    repo: importedRepo,
                    at: Date.now(),
                    ready: true,
                    tasks: [],
                    goals: [{ id: "g2", title: "Goal 2" }],
                    solutions: [],
                  },
                ]),
          ],
        });
      }
      return Response.json(
        removed
          ? {
              ...baseSnapshot,
              csrf: "next-csrf",
              loopRepos: [repo],
              prRepos: [repo],
            }
          : baseSnapshot,
      );
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };

  expect(get("repo").children.some((o: { value: string }) => o.value === importedRepo)).toBeTrue();
  await get("loop-import").onclick();

  const text = allText(dialog());
  expect(text).toContain("Gestionar apps de Loops");
  expect(text).toContain(
    "Las apps seleccionadas se procesan hasta Great. Se consumen créditos, se inician tareas y se integran PRs de Loop aprobados en develop. Las releases no cambian.",
  );
  expect(text).toContain(
    "Podés quitar las apps importadas en cualquier momento sin afectar Stitch.",
  );
  expect(text).toContain("Importadas (1)");
  expect(text).toContain("Disponibles (1)");
  expect(text).toContain("Configuradas en el servidor (1)");
  expect(text).toContain("Configurada en el servidor");

  // Only imported rows have a Quitar button; server-configured rows have none.
  const removeButtons = dialog()
    .querySelectorAll("button")
    .filter((b: unknown) => allText(b).trim() === "Quitar");
  expect(removeButtons).toHaveLength(1);

  // Clicking Quitar shows inline confirmation; clicking Cancelar restores Quitar without posting.
  removeButtons[0].onclick();
  expect(allText(dialog())).toContain("¿Quitar del panel? No modifica Stitch.");
  const cancelConfirm = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Cancelar");
  expect(cancelConfirm).toBeDefined();
  cancelConfirm.onclick();
  expect(submissions).toHaveLength(0);
  expect(removeButtons[0].hidden).toBeFalse();

  // Clicking Quitar again and confirming sends action=remove and evicts repo from Loops and PR filters.
  removeButtons[0].onclick();
  const confirmBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  expect(confirmBtn).toBeDefined();
  await confirmBtn.onclick();

  expect(submissions).toHaveLength(1);
  expect(submissions[0].get("action")).toBe("remove");
  expect(submissions[0].get("repo")).toBe(importedRepo);
  expect(submissions[0].get("confirm")).toBe("remove:1");
  expect(submissions[0].get("csrf")).toBe(baseSnapshot.csrf);
  expect(get("detail").open).toBeFalse();
  expect(get("repo").children.some((o: { value: string }) => o.value === importedRepo)).toBeFalse();
  expect(allText(get("loop-groups"))).not.toContain(importedRepo);
});

test("Gestionar apps clears removed repo loop filter while preserving picks from remaining repos", async () => {
  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
    canImportLoops: true,
  };
  let removed = false;
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          removed = true;
          return Response.json({ result: "removed", csrf: "next-csrf" });
        }
        return Response.json({
          apps: [
            ...(removed ? [] : [{ repo: importedRepo, branch: "develop", status: "added" }]),
            { repo, branch: "main", status: "configured" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: removed ? 2 : 1,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [
                {
                  key: `${repo}:s1`,
                  title: "Fix remaining repo issue",
                  problem: "Remaining problem",
                  goals: ["g1"],
                  insights: ["i1"],
                  risk: "LOW",
                  scope: "SMALL",
                  advice: { verdict: "suggest", reason: "Listo" },
                },
              ],
            },
            ...(removed
              ? []
              : [
                  {
                    repo: importedRepo,
                    at: Date.now(),
                    ready: true,
                    tasks: [],
                    goals: [{ id: "g2", title: "Goal 2" }],
                    solutions: [
                      {
                        key: `${importedRepo}:s2`,
                        title: "Fix imported repo issue",
                        problem: "Imported problem",
                        goals: ["g2"],
                        insights: ["i2"],
                        risk: "LOW",
                        scope: "SMALL",
                        advice: { verdict: "suggest", reason: "Listo" },
                      },
                    ],
                  },
                ]),
          ],
        });
      }
      return Response.json(
        removed
          ? {
              ...baseSnapshot,
              csrf: "next-csrf",
              loopRepos: [repo],
              prRepos: [repo],
            }
          : baseSnapshot,
      );
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };

  // Pick a pending task from the unaffected repo before filtering to the imported repo's loop.
  const firstCheckbox = get("loop-list").querySelectorAll("input")[0];
  expect(firstCheckbox).toBeDefined();
  firstCheckbox.checked = true;
  firstCheckbox.onchange();
  expect(allText(get("loop-selection"))).toContain("Iniciar selección (1)");

  // Select the imported repo's loop in the sidebar.
  const importedLoopBtn = get("loop-groups")
    .querySelectorAll("button")
    .find(
      (b: { dataset?: { focusKey?: string } }) =>
        b.dataset?.focusKey === `loop-group:${importedRepo}/g2`,
    );
  expect(importedLoopBtn).toBeDefined();
  importedLoopBtn.onclick();
  expect(get("loop-select").value).toBe(`${importedRepo}/g2`);

  // Open Gestionar apps and remove the imported repo while the pick is still active.
  await get("loop-import").onclick();
  const removeBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Quitar");
  expect(removeBtn).toBeDefined();
  removeBtn.onclick();
  const confirmBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  expect(confirmBtn).toBeDefined();
  await confirmBtn.onclick();

  // Orphaned loop filter clears to Todos los loops, unaffected pick stays intact, and items render.
  const allLoopsBtn = get("loop-groups")
    .querySelectorAll("button")
    .find((b: { dataset?: { focusKey?: string } }) => b.dataset?.focusKey === "loop-group:all");
  expect(allLoopsBtn?.getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-select").value).toBe("");
  expect(allText(get("loop-list"))).toContain("Remaining problem");
  expect(allText(get("loop-selection"))).toContain("Iniciar selección (1)");
  expect(get("loop-list").querySelectorAll("input")[0].checked).toBeTrue();
  expect(get("notice").firstElementChild.textContent).toBe("App quitada del panel.");
});

test("Loops display reconciles stale loop filter when loaded board no longer contains it", async () => {
  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
  };
  let goalRemoved = false;
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: goalRemoved ? 2 : 1,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [
                {
                  key: `${repo}:s1`,
                  title: "Keep visible item",
                  problem: "Visible remaining item",
                  goals: ["g1"],
                  insights: ["i1"],
                  risk: "LOW",
                  scope: "SMALL",
                  advice: { verdict: "suggest", reason: "Listo" },
                },
              ],
            },
            ...(goalRemoved
              ? []
              : [
                  {
                    repo: importedRepo,
                    at: Date.now(),
                    ready: true,
                    tasks: [],
                    goals: [{ id: "g2", title: "Goal 2" }],
                    solutions: [],
                  },
                ]),
          ],
        });
      }
      return Response.json(
        goalRemoved ? { ...baseSnapshot, loopRepos: [repo], prRepos: [repo] } : baseSnapshot,
      );
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };

  // Filter to importedRepo/g2, then simulate server removing that repo/goal before refresh.
  const importedLoopBtn = get("loop-groups")
    .querySelectorAll("button")
    .find(
      (b: { dataset?: { focusKey?: string } }) =>
        b.dataset?.focusKey === `loop-group:${importedRepo}/g2`,
    );
  expect(importedLoopBtn).toBeDefined();
  importedLoopBtn.onclick();
  expect(get("loop-select").value).toBe(`${importedRepo}/g2`);

  goalRemoved = true;
  await h.api.refresh();

  const allLoopsBtn = get("loop-groups")
    .querySelectorAll("button")
    .find((b: { dataset?: { focusKey?: string } }) => b.dataset?.focusKey === "loop-group:all");
  expect(allLoopsBtn?.getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-select").value).toBe("");
  expect(allText(get("loop-list"))).toContain("Visible remaining item");
  expect(get("notice").firstElementChild.textContent).toBe(
    "El filtro de loop anterior ya no existe. Mostrando todos los loops.",
  );
});

test("Loops display preserves active loop filter while project is unsynced (at: 0) and reconciles once synced without it", async () => {
  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
  };
  let phase: "synced" | "restarting" | "recovered" | "goal-missing" = "synced";
  let revision = 1;
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url === "/dashboard/loops") {
        const importedProject =
          phase === "restarting"
            ? {
                repo: importedRepo,
                at: 0,
                ready: false,
                tasks: [],
                goals: [],
                solutions: [],
              }
            : phase === "goal-missing"
              ? {
                  repo: importedRepo,
                  at: Date.now(),
                  ready: true,
                  tasks: [],
                  goals: [{ id: "g3", title: "Goal 3" }],
                  solutions: [],
                }
              : {
                  repo: importedRepo,
                  at: Date.now(),
                  ready: true,
                  tasks: [],
                  goals: [{ id: "g2", title: "Goal 2" }],
                  solutions: [
                    {
                      key: `${importedRepo}:s2`,
                      title: "Fix imported repo issue",
                      problem: "Imported problem",
                      goals: ["g2"],
                      insights: ["i2"],
                      risk: "LOW",
                      scope: "SMALL",
                      advice: { verdict: "suggest", reason: "Listo" },
                    },
                  ],
                };
        return Response.json({
          active: 0,
          limit: 5,
          revision,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [
                {
                  key: `${repo}:s1`,
                  title: "Fix remaining repo issue",
                  problem: "Remaining problem",
                  goals: ["g1"],
                  insights: ["i1"],
                  risk: "LOW",
                  scope: "SMALL",
                  advice: { verdict: "suggest", reason: "Listo" },
                },
              ],
            },
            importedProject,
          ],
        });
      }
      return Response.json(baseSnapshot);
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };
  const loopBtn = (focusKey: string) =>
    get("loop-groups")
      .querySelectorAll("button")
      .find((b: { dataset?: { focusKey?: string } }) => b.dataset?.focusKey === focusKey);

  // 1. Filter to importedRepo/g2 while synced.
  get("notice").hidden = true;
  const initialBtn = loopBtn(`loop-group:${importedRepo}/g2`);
  expect(initialBtn).toBeDefined();
  initialBtn.onclick();
  expect(get("loop-select").value).toBe(`${importedRepo}/g2`);
  expect(allText(get("loop-list"))).toContain("Imported problem");
  expect(allText(get("loop-list"))).not.toContain("Remaining problem");

  // 2. Worker restarts: importedRepo arrives with at: 0 and no goals.
  // The active filter must be preserved without showing a stale-filter notice.
  phase = "restarting";
  revision = 2;
  await h.api.refresh();
  expect(get("notice").hidden).toBeTrue();
  expect(get("notice").firstElementChild.textContent).toBe("");
  expect(loopBtn("loop-group:all")?.getAttribute("aria-pressed")).toBe("false");
  expect(allText(get("loop-list"))).toContain("Sincronizando los proyectos…");
  expect(allText(get("loop-list"))).not.toContain("Remaining problem");

  // 3. Project finishes syncing with the loop again: filter recovers automatically with no notice.
  phase = "recovered";
  revision = 3;
  await h.api.refresh();
  expect(get("notice").hidden).toBeTrue();
  expect(get("notice").firstElementChild.textContent).toBe("");
  expect(get("loop-select").value).toBe(`${importedRepo}/g2`);
  expect(loopBtn(`loop-group:${importedRepo}/g2`)?.getAttribute("aria-pressed")).toBe("true");
  expect(allText(get("loop-list"))).toContain("Imported problem");
  expect(allText(get("loop-list"))).not.toContain("Remaining problem");

  // 4. Project has a valid sync (at > 0) that no longer includes g2: filter clears with notice.
  phase = "goal-missing";
  revision = 4;
  await h.api.refresh();
  expect(loopBtn("loop-group:all")?.getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-select").value).toBe("");
  expect(allText(get("loop-list"))).toContain("Remaining problem");
  expect(get("notice").hidden).toBeFalse();
  expect(get("notice").firstElementChild.textContent).toBe(
    "El filtro de loop anterior ya no existe. Mostrando todos los loops.",
  );
});

test("Gestionar apps collapses confirming row, keeps list locked, and focuses Volver a consultar on HTTP 400 and 409", async () => {
  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
    canImportLoops: true,
  };
  for (const status of [400, 409]) {
    const h = createPanelHarness(baseSnapshot, {
      hash: "#loops",
      manualTimers: true,
      fetchImpl: async (url, options) => {
        if (url === "/dashboard/loops/apps") {
          if (options?.method === "POST") {
            return Response.json({ error: "stale" }, { status });
          }
          return Response.json({
            apps: [
              { repo: importedRepo, branch: "develop", status: "added" },
              { repo: "second-app", branch: "develop", key: "k-second", status: "available" },
              { repo, branch: "main", status: "configured" },
            ],
          });
        }
        if (url === "/dashboard/loops") {
          return Response.json({
            active: 0,
            limit: 5,
            revision: 1,
            projects: [
              {
                repo,
                at: Date.now(),
                ready: true,
                tasks: [],
                goals: [{ id: "g1", title: "Goal 1" }],
                solutions: [],
              },
            ],
          });
        }
        return Response.json(baseSnapshot);
      },
    });
    await h.api.refresh();
    const get = (id: string) => h.elements.get(id);
    const dialog = () => get("detail-content");
    const allText = (node: unknown): string => {
      if (typeof node === "string") return node;
      if (!node || typeof node !== "object") return "";
      const el = node as { textContent?: string; children?: unknown[] };
      return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
    };

    await get("loop-import").onclick();
    const removeBtn = dialog()
      .querySelectorAll("button")
      .find((b: unknown) => allText(b).trim() === "Quitar");
    expect(removeBtn).toBeDefined();
    const row = removeBtn._parent;
    removeBtn.onclick();
    expect(row.classList.contains("is-confirming")).toBeTrue();

    const confirmBtn = dialog()
      .querySelectorAll("button")
      .find((b: unknown) => allText(b).trim() === "Confirmar");
    expect(confirmBtn).toBeDefined();
    await confirmBtn.onclick();

    // Confirm bar collapses, label resets, alert displays, stale list controls remain disabled, and focus moves to Volver a consultar.
    expect(get("detail").open).toBeTrue();
    expect(confirmBtn.textContent).toBe("Confirmar");
    expect(row.classList.contains("is-confirming")).toBeFalse();
    expect(removeBtn.hidden).toBeFalse();
    expect(removeBtn.disabled).toBeTrue();
    expect(allText(dialog())).not.toContain("Quitando…");
    expect(allText(dialog())).not.toContain("¿Quitar del panel? No modifica Stitch.");
    expect(allText(dialog())).toContain("Cambió el catálogo. Volvé a consultar las apps.");

    const checkbox = dialog().querySelectorAll("input")[0];
    expect(checkbox?.disabled).toBeTrue();

    const retryBtn = dialog()
      .querySelectorAll("button")
      .find((b: unknown) => allText(b).trim() === "Volver a consultar");
    const closeBtn = dialog()
      .querySelectorAll("button")
      .find((b: { textContent?: string }) => b.textContent === "Cerrar");
    expect(retryBtn?.hidden).toBeFalse();
    expect(retryBtn?.disabled).toBeFalse();
    expect(closeBtn?.disabled).toBeFalse();
    expect(h.document.activeElement).toBe(retryBtn);
  }
});

test("Gestionar apps collapses confirming row, unlocks controls, focuses Quitar, and allows retry after network error", async () => {
  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
    canImportLoops: true,
  };
  let attempts = 0;
  let removed = false;
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          attempts++;
          if (attempts === 1) throw new TypeError("network failure");
          removed = true;
          return Response.json({ result: "removed", csrf: "next-csrf" });
        }
        return Response.json({
          apps: [
            ...(removed ? [] : [{ repo: importedRepo, branch: "develop", status: "added" }]),
            { repo: "second-app", branch: "develop", key: "k-second", status: "available" },
            { repo, branch: "main", status: "configured" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: removed ? 2 : 1,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [],
            },
            ...(removed
              ? []
              : [
                  {
                    repo: importedRepo,
                    at: Date.now(),
                    ready: true,
                    tasks: [],
                    goals: [{ id: "g2", title: "Goal 2" }],
                    solutions: [],
                  },
                ]),
          ],
        });
      }
      return Response.json(
        removed
          ? { ...baseSnapshot, csrf: "next-csrf", loopRepos: [repo], prRepos: [repo] }
          : baseSnapshot,
      );
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };

  await get("loop-import").onclick();
  const removeBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Quitar");
  expect(removeBtn).toBeDefined();
  const row = removeBtn._parent;
  removeBtn.onclick();
  const confirmBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  expect(confirmBtn).toBeDefined();
  await confirmBtn.onclick();

  // Confirm bar collapses, label resets, list controls unlock, alert shows, and focus restores to Quitar.
  expect(attempts).toBe(1);
  expect(get("detail").open).toBeTrue();
  expect(confirmBtn.textContent).toBe("Confirmar");
  expect(row.classList.contains("is-confirming")).toBeFalse();
  expect(removeBtn.hidden).toBeFalse();
  expect(removeBtn.disabled).toBeFalse();
  const availableCheckbox = dialog().querySelectorAll("input")[0];
  expect(availableCheckbox?.disabled).toBeFalse();
  const importBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim().startsWith("Importar"));
  const retryBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Volver a consultar");
  expect(importBtn).toBeDefined();
  expect(importBtn.hidden).toBeFalse();
  expect(importBtn.disabled).toBeTrue();
  expect(retryBtn?.hidden).toBeFalse();
  expect(retryBtn?.disabled).toBeFalse();
  expect(retryBtn?.className).toBe("btn");
  expect(allText(dialog())).not.toContain("Quitando…");
  expect(allText(dialog())).toContain(
    "No se pudo quitar la app. Consultá el catálogo antes de reintentar.",
  );
  expect(h.document.activeElement).toBe(removeBtn);

  // Marking an available app enables the visible Importar button (and unchecking disables it again).
  availableCheckbox.checked = true;
  availableCheckbox.onchange();
  expect(importBtn.hidden).toBeFalse();
  expect(importBtn.disabled).toBeFalse();
  expect(importBtn.textContent).toBe("Importar (1)");
  availableCheckbox.checked = false;
  availableCheckbox.onchange();
  expect(importBtn.hidden).toBeFalse();
  expect(importBtn.disabled).toBeTrue();
  expect(importBtn.textContent).toBe("Importar");

  // Retrying removal directly from Quitar succeeds without reloading the page.
  removeBtn.onclick();
  const retryConfirmBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  expect(retryConfirmBtn).toBeDefined();
  await retryConfirmBtn.onclick();

  expect(attempts).toBe(2);
  expect(get("detail").open).toBeFalse();
  expect(allText(get("loop-groups"))).not.toContain(importedRepo);

  // Marking an available app after a removal network error also allows submitting Importar directly.
  let importedBody = "";
  const hImport = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          const body = String(options.body ?? "");
          if (body.includes("action=remove")) throw new TypeError("network failure");
          importedBody = body;
          return Response.json({ result: "added", csrf: "next-csrf" });
        }
        return Response.json({
          apps: [
            { repo: importedRepo, branch: "develop", status: "added" },
            { repo: "second-app", branch: "develop", key: "k-second", status: "available" },
            { repo, branch: "main", status: "configured" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: 1,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [],
            },
          ],
        });
      }
      return Response.json(baseSnapshot);
    },
  });
  await hImport.api.refresh();
  const getImport = (id: string) => hImport.elements.get(id);
  const importDialog = () => getImport("detail-content");
  await getImport("loop-import").onclick();
  const removeBtn2 = importDialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Quitar");
  removeBtn2.onclick();
  const confirmBtn2 = importDialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  await confirmBtn2.onclick();
  const checkbox2 = importDialog().querySelectorAll("input")[0];
  const importBtn2 = importDialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim().startsWith("Importar"));
  checkbox2.checked = true;
  checkbox2.onchange();
  expect(importBtn2.hidden).toBeFalse();
  expect(importBtn2.disabled).toBeFalse();
  await importBtn2.onclick();
  expect(importedBody).toContain("confirm=import%3A1");
  expect(importedBody).toContain("pick=k-second");
  expect(getImport("detail").open).toBeFalse();
});

test("Gestionar apps shows import impact warning only when available apps exist", async () => {
  const warning =
    "Las apps seleccionadas se procesan hasta Great. Se consumen créditos, se inician tareas y se integran PRs de Loop aprobados en develop. Las releases no cambian.";
  const removalNote = "Podés quitar las apps importadas en cualquier momento sin afectar Stitch.";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, "bookmark-save"] }),
    prRepos: [repo, "bookmark-save"],
    canImportLoops: true,
  };
  let appsPayload: Array<Record<string, unknown>> = [
    { repo: "bookmark-save", branch: "develop", status: "added" },
    { repo: "second-app", branch: "develop", key: "k-second", status: "available" },
    { repo, branch: "main", status: "configured" },
  ];
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url === "/dashboard/loops/apps") return Response.json({ apps: appsPayload });
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: 0,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [],
            },
          ],
        });
      }
      return Response.json(baseSnapshot);
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };

  // With available apps: import warning and removal explanation are both visible before confirming.
  await get("loop-import").onclick();
  const withAvailable = allText(dialog());
  expect(withAvailable).toContain(warning);
  expect(withAvailable).toContain(removalNote);
  expect(withAvailable).not.toContain("Elegí qué apps ver");
  const submitWithAvailable = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Importar");
  expect(submitWithAvailable?.hidden).toBeFalse();

  // Without available apps: import warning is absent, while removal explanation remains visible.
  appsPayload = [
    { repo: "bookmark-save", branch: "develop", status: "added" },
    { repo, branch: "main", status: "configured" },
  ];
  await get("loop-import").onclick();
  const withoutAvailable = allText(dialog());
  expect(withoutAvailable).not.toContain(warning);
  expect(withoutAvailable).not.toContain("consumen créditos");
  expect(withoutAvailable).toContain("No hay apps nuevas disponibles para importar.");
  expect(withoutAvailable).toContain(removalNote);
  const submitWithoutAvailable = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Importar");
  expect(submitWithoutAvailable?.hidden).toBeTrue();
});

test("Gestionar apps renders unavailable app badges and recovers from stale catalog on remove", async () => {
  const importedRepo = "bookmark-save";
  const baseSnapshot = {
    ...sampleSnapshot({ loopRepos: [repo, importedRepo] }),
    prRepos: [repo, importedRepo],
    canImportLoops: true,
  };
  let removeAttempts = 0;
  let removed = false;
  const h = createPanelHarness(baseSnapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          const body = new URLSearchParams(options.body);
          if (body.get("action") === "remove") {
            removeAttempts++;
            if (removeAttempts === 1) {
              return new Response(JSON.stringify({ error: "stale" }), { status: 409 });
            }
            removed = true;
            return Response.json({ result: "removed", csrf: "next-csrf" });
          }
        }
        return Response.json({
          apps: [
            ...(removed ? [] : [{ repo: importedRepo, branch: "develop", status: "added" }]),
            { repo, branch: "main", status: "configured" },
            { repo: "ambiguous-app", status: "ambiguous" },
            { repo: "paused-app", status: "paused" },
            { repo: "other-app", status: "mystery" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({
          active: 0,
          limit: 5,
          revision: 0,
          projects: [
            {
              repo,
              at: Date.now(),
              ready: true,
              tasks: [],
              goals: [{ id: "g1", title: "Goal 1" }],
              solutions: [],
            },
          ],
        });
      }
      return Response.json(
        removed
          ? {
              ...baseSnapshot,
              csrf: "next-csrf",
              loopRepos: [repo],
              prRepos: [repo],
            }
          : baseSnapshot,
      );
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const allText = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    const el = node as { textContent?: string; children?: unknown[] };
    return [el.textContent ?? "", ...(el.children ?? []).map(allText)].join(" ");
  };

  type NodeLike = { className?: string; textContent?: string; children?: unknown[] };
  const findNodes = (
    node: unknown,
    predicate: (el: NodeLike) => boolean,
    found: NodeLike[] = [],
  ): NodeLike[] => {
    if (!node || typeof node !== "object") return found;
    const el = node as NodeLike;
    if (predicate(el)) found.push(el);
    for (const child of el.children ?? []) findNodes(child, predicate, found);
    return found;
  };

  await get("loop-import").onclick();
  const initialText = allText(dialog());
  expect(initialText).toContain("No disponibles (3)");
  const readonlyRows = findNodes(
    dialog(),
    (el) =>
      typeof el.className === "string" && el.className.split(" ").includes("loop-app-readonly"),
  );
  const badgeFor = (name: string) => {
    const row = readonlyRows.find(
      (r) =>
        findNodes(
          r,
          (el) =>
            typeof el.className === "string" &&
            el.className.split(" ").includes("loop-app-name") &&
            allText(el).trim() === name,
        ).length > 0,
    );
    expect(row).toBeDefined();
    const badges = findNodes(
      row,
      (el) =>
        typeof el.className === "string" && el.className.split(" ").includes("loop-app-badge"),
    );
    expect(badges).toHaveLength(1);
    return allText(badges[0]).trim();
  };
  expect(badgeFor(repo)).toBe("Configurada en el servidor");
  expect(badgeFor("ambiguous-app")).toBe("Más de un workspace coincide");
  expect(badgeFor("paused-app")).toBe("Proyecto en pausa");
  expect(badgeFor("other-app")).toBe("No disponible");

  // First remove attempt returns 409 (stale catalog): dialog stays open with retry action.
  const removeBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Quitar");
  expect(removeBtn).toBeDefined();
  removeBtn.onclick();
  const confirmBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  expect(confirmBtn).toBeDefined();
  await confirmBtn.onclick();

  expect(removeAttempts).toBe(1);
  expect(get("detail").open).toBeTrue();
  expect(allText(dialog())).toContain("Cambió el catálogo. Volvé a consultar las apps.");
  const retryBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Volver a consultar");
  expect(retryBtn).toBeDefined();
  expect(retryBtn.hidden).toBeFalse();

  // Retrying reloads the catalog and allows the second remove attempt to succeed.
  await retryBtn.onclick();
  const retryRemoveBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Quitar");
  expect(retryRemoveBtn).toBeDefined();
  retryRemoveBtn.onclick();
  const retryConfirmBtn = dialog()
    .querySelectorAll("button")
    .find((b: unknown) => allText(b).trim() === "Confirmar");
  expect(retryConfirmBtn).toBeDefined();
  await retryConfirmBtn.onclick();

  expect(removeAttempts).toBe(2);
  expect(get("detail").open).toBeFalse();
  expect(get("repo").children.some((o: { value: string }) => o.value === importedRepo)).toBeFalse();
});

test("Loops sidebar and tab buttons omit aria-label so counts remain in computed names", async () => {
  const { get, nodes } = await loopPanel();
  const sidebarButtons = nodes(get("loop-groups")).filter((n) => n.tagName === "BUTTON");
  expect(sidebarButtons.length).toBeGreaterThanOrEqual(2);
  for (const btn of sidebarButtons) {
    expect(btn.getAttribute("aria-label")).toBeNull();
  }
  const tabButtons = nodes(get("loop-tabs")).filter((n) => n.tagName === "BUTTON");
  expect(tabButtons).toHaveLength(4);
  for (const btn of tabButtons) {
    expect(btn.getAttribute("aria-label")).toBeNull();
  }
});

test("Loops sidebar, mobile selector, and metric caption stay synced with active tab and auto-selected tab", async () => {
  const { send, login } = setup();
  await login();
  const page = await (await send("")).text();
  expect(page).toContain('<p id="loop-capacity"></p>\n      <p id="loop-metric"></p>');

  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const makeSolution = (
    key: string,
    insights: string[],
    goals: string[],
    verdict: "suggest" | "review" | "reject" = "suggest",
    problem = "Problema " + key,
  ) => ({
    key,
    rank: 1,
    title: "Solución " + key,
    problem,
    summary: "Resumen " + key,
    goals,
    insights,
    updated: 10,
    risk: "LOW",
    advice: { verdict, reason: "Detalle " + key },
  });
  const makeTask = (
    id: string,
    state: string,
    goals: string[],
    archived = false,
    title = "Tarea " + id,
  ) => ({
    id,
    title,
    state,
    goals,
    insights: [],
    updated: 20,
    archived,
    archiveKey: state === "COMPLETED" ? "arch:" + id : undefined,
  });

  const board = {
    active: 2,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        goals: [
          { id: "g1", title: "Loop A" },
          { id: "g2", title: "Loop B" },
        ],
        solutions: [
          makeSolution("s1a", ["i1"], ["g1"]),
          makeSolution("s1b", ["i1"], ["g1"]),
          makeSolution("s2", ["i2"], ["g1"]),
        ],
        tasks: [
          makeTask("t1", "ACTIVE", ["g2"]),
          makeTask("t2", "QUEUED", ["g2"]),
          makeTask("t3", "COMPLETED", ["g2"], false),
          makeTask("t4", "COMPLETED", ["g2"], true),
          makeTask("t5", "CLOSED", ["g2"], true),
        ],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  const sidebarRows = () =>
    nodes(get("loop-groups"))
      .filter((n) => n.tagName === "BUTTON")
      .map((b) => text(b));
  const selectOptions = () =>
    get("loop-select").children.flatMap((c: any) =>
      c.tagName === "OPTGROUP" ? c.children.map((o: any) => o.text) : [c.text],
    );

  // Pendientes: Loop A has 2 grouped unique insights (3 solutions across 2 insights) and 0 tasks
  expect(get("loop-metric").textContent).toBe("Sugerencias pendientes");
  expect(sidebarRows()).toEqual(["Todos los loops 2", "Loop A 2", "Loop B 0"]);
  expect(selectOptions()).toEqual(["Todos los loops (2)", "Loop A (2)", "Loop B (0)"]);

  // En curso: non-archived active tasks
  get("loop-tabs").children[1].click();
  expect(get("loop-metric").textContent).toBe("Tareas en curso");
  expect(sidebarRows()).toEqual(["Todos los loops 2", "Loop A 0", "Loop B 2"]);
  expect(selectOptions()).toEqual(["Todos los loops (2)", "Loop A (0)", "Loop B (2)"]);

  // Historial: non-archived terminal tasks
  get("loop-tabs").children[3].click();
  expect(get("loop-metric").textContent).toBe("Tareas en historial");
  expect(sidebarRows()).toEqual(["Todos los loops 1", "Loop A 0", "Loop B 1"]);
  expect(selectOptions()).toEqual(["Todos los loops (1)", "Loop A (0)", "Loop B (1)"]);

  // Archivadas: archived tasks toggle inside Historial
  const archiveToggle = nodes(get("loop-history")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Archivadas"),
  );
  archiveToggle.click();
  expect(get("loop-metric").textContent).toBe("Tareas archivadas");
  expect(sidebarRows()).toEqual(["Todos los loops 2", "Loop A 0", "Loop B 2"]);
  expect(selectOptions()).toEqual(["Todos los loops (2)", "Loop A (0)", "Loop B (2)"]);

  // Auto-selected initial tab when Pendientes is empty picks En curso and syncs counts immediately
  const noPendingBoard = {
    ...board,
    projects: [{ ...board.projects[0], solutions: [] }],
  };
  const h2 = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(noPendingBoard) : Response.json(snapshot),
  });
  await h2.api.refresh();
  const get2 = (id: string) => h2.elements.get(id);
  expect(get2("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
  expect(get2("loop-metric").textContent).toBe("Tareas en curso");
  expect(
    nodes(get2("loop-groups"))
      .filter((n) => n.tagName === "BUTTON")
      .map((b) => text(b)),
  ).toEqual(["Todos los loops 2", "Loop A 0", "Loop B 2"]);
});

test("switching loops preserves tab, search, archive, and verdict, resets page, reconciles picks, and keeps global reset", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const activeTasks = Array.from({ length: 10 }, (_, i) => ({
    id: "act-" + i,
    title: "En curso alfa " + i,
    state: "ACTIVE",
    goals: [i < 9 ? "g1" : "g2"],
    insights: [],
    updated: 100 - i,
    archived: false,
  }));
  const archivedTasks = [
    {
      id: "arch-1",
      title: "Archivada alfa 1",
      state: "COMPLETED",
      goals: ["g1"],
      insights: [],
      updated: 50,
      archived: true,
      archiveKey: "arch:1",
    },
    {
      id: "arch-2",
      title: "Archivada beta 2",
      state: "COMPLETED",
      goals: ["g2"],
      insights: [],
      updated: 40,
      archived: true,
      archiveKey: "arch:2",
    },
  ];
  const solutions = [
    {
      key: "sol-g1",
      rank: 1,
      title: "Fix A",
      problem: "Problema alfa A",
      summary: "Resumen A",
      goals: ["g1"],
      insights: ["i1"],
      updated: 30,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "sol-g2",
      rank: 1,
      title: "Fix B",
      problem: "Problema alfa B",
      summary: "Resumen B",
      goals: ["g2"],
      insights: ["i2"],
      updated: 20,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "sol-g1-rev",
      rank: 1,
      title: "Fix C",
      problem: "Problema alfa C",
      summary: "Resumen C",
      goals: ["g1"],
      insights: ["i3"],
      updated: 10,
      risk: "MEDIUM",
      advice: { verdict: "review", reason: "Revisar alcance." },
    },
  ];
  const board = {
    active: 10,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        goals: [
          { id: "g1", title: "Loop A" },
          { id: "g2", title: "Loop B" },
        ],
        solutions,
        tasks: [...activeTasks, ...archivedTasks],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  const sidebarBtn = (label: string) =>
    nodes(get("loop-groups")).find((n) => n.tagName === "BUTTON" && text(n).startsWith(label));

  // 1. Pendientes: preserve verdict + search + cross-loop picks across loops
  const suggestedFilter = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Sugeridas"),
  );
  suggestedFilter.click();
  get("loop-search").value = "alfa";
  get("loop-search").oninput();
  const checkboxes = nodes(get("loop-list")).filter((n) => n.type === "checkbox");
  expect(checkboxes).toHaveLength(2);
  for (const box of checkboxes) {
    box.checked = true;
    box.onchange();
  }
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");

  sidebarBtn("Loop A").click();
  expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-search").value).toBe("alfa");
  const activeVerdict = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-pressed") === "true",
  );
  expect(text(activeVerdict)).toContain("Sugeridas");
  expect(get("loop-count").textContent).toBe("1 sugerencia");
  expect(get("loop-selection").hidden).toBeFalse();
  expect(text(get("loop-selection"))).toContain("2 seleccionadas (1 oculta por filtro)");
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");

  // Switching back to Todos los loops keeps active tab, search, and both checked boxes
  sidebarBtn("Todos los loops").click();
  expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-search").value).toBe("alfa");
  expect(get("loop-count").textContent).toBe("2 sugerencias");
  expect(text(get("loop-selection"))).not.toContain("oculta por filtro");
  expect(
    nodes(get("loop-list"))
      .filter((n) => n.type === "checkbox")
      .map((c) => c.checked),
  ).toEqual([true, true]);

  // 2. En curso: preserve tab + search, reset pagination to page 1
  get("loop-tabs").children[1].click();
  get("loop-search").value = "alfa";
  get("loop-search").oninput();
  expect(get("loop-page").textContent).toBe("1 de 2");
  get("loop-next").click();
  expect(get("loop-page").textContent).toBe("2 de 2");

  sidebarBtn("Loop A").click();
  expect(get("loop-tabs").children[1].getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-search").value).toBe("alfa");
  expect(get("loop-page").textContent).toBe("1 de 2");
  expect(get("loop-count").textContent).toBe("9 tareas");

  // 3. Historial + Archivadas via mobile #loop-select: preserve tab, archive, and search
  get("loop-tabs").children[3].click();
  nodes(get("loop-history"))
    .find((n) => n.tagName === "BUTTON" && text(n).includes("Archivadas"))
    .click();
  get("loop-search").value = "Archivada";
  get("loop-search").oninput();
  expect(get("loop-metric").textContent).toBe("Tareas archivadas");

  get("loop-select").value = repo + "/g2";
  get("loop-select").onchange({ target: get("loop-select") });
  expect(get("loop-tabs").children[3].getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-metric").textContent).toBe("Tareas archivadas");
  expect(get("loop-search").value).toBe("Archivada");
  expect(get("loop-count").textContent).toBe("1 tarea");
  expect(text(get("loop-list"))).toContain("Archivada beta 2");

  // 4. Global #repo change still invokes reset() and clears loop, tab, archive, and search
  get("repo").value = repo;
  get("repo").onchange();
  expect(get("loop-select").value).toBe("");
  expect(get("loop-search").value).toBe("");
  expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
  expect(get("loop-metric").textContent).toBe("Sugerencias pendientes");

  // 5. Navigating away from #loops and back still invokes reset()
  get("loop-tabs").children[1].click();
  sidebarBtn("Loop B").click();
  get("loop-search").value = "alfa";
  get("loop-search").oninput();
  h.location.hash = "#prs";
  h.window.onhashchange();
  expect(get("loop-search").value).toBe("");
  h.location.hash = "#loops";
  h.window.onhashchange();
  await h.api.refresh();
  expect(get("loop-select").value).toBe("");
  expect(get("loop-tabs").children[0].getAttribute("aria-pressed")).toBe("true");
});

test("Loops sidebar shows deduplicated per-project counts, mutes empty projects, pins Todos los loops, and mirrors counts in #loop-select", async () => {
  const repoB = "asaichi-coffee";
  const snapshot = sampleSnapshot({ loopRepos: [repo, repoB] });
  const board = {
    active: 1,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        goals: [
          { id: "g1", title: "Loop A" },
          { id: "g2", title: "Loop B" },
        ],
        solutions: [
          // Multi-loop + multi-solution insight should count once for the project
          {
            key: "s1a",
            rank: 1,
            title: "Fix 1A",
            problem: "Problema 1",
            summary: "Resumen 1A",
            goals: ["g1", "g2"],
            insights: ["i1"],
            updated: 30,
            risk: "LOW",
            advice: { verdict: "suggest", reason: "OK" },
          },
          {
            key: "s1b",
            rank: 2,
            title: "Fix 1B",
            problem: "Problema 1",
            summary: "Resumen 1B",
            goals: ["g1", "g2"],
            insights: ["i1"],
            updated: 29,
            risk: "LOW",
            advice: { verdict: "suggest", reason: "OK" },
          },
        ],
        waiting: [{ id: "w1", title: "Sin solución aún", goals: ["g1", "g2"], updated: 25 }],
        tasks: [
          // Multi-loop active task should count once for the project
          {
            id: "t-act",
            title: "Activa multi-loop",
            state: "ACTIVE",
            goals: ["g1", "g2"],
            insights: [],
            updated: 20,
          },
          // Ready for review task
          {
            id: "t-rev",
            title: "Lista para revisar",
            state: "COMPLETED",
            readyForReview: true,
            pr: 42,
            goals: ["g1", "g2"],
            insights: [],
            updated: 19,
          },
          // Historical non-archived task
          {
            id: "t-hist",
            title: "Finalizada",
            state: "COMPLETED",
            goals: ["g1", "g2"],
            insights: [],
            updated: 18,
            archived: false,
            archiveKey: "arch:hist",
          },
          // Archived task
          {
            id: "t-arch",
            title: "Archivada",
            state: "COMPLETED",
            goals: ["g1", "g2"],
            insights: [],
            updated: 17,
            archived: true,
            archiveKey: "arch:arch",
          },
        ],
        dismissals: [
          // Multi-loop dismissal should count once for the project
          {
            insight: "ins-multi",
            title: "Descartada multi-loop",
            goals: ["g1", "g2"],
            reason: "Redundante con un PR integrado.",
            created: 16,
            state: "SENT",
          },
          {
            insight: "ins-single",
            title: "Descartada única",
            goals: ["g1"],
            reason: "Descartada manualmente.",
            created: 15,
            state: "REFUSED",
          },
        ],
      },
      {
        repo: repoB,
        at: Date.now(),
        ready: true,
        goals: [{ id: "g3", title: "Loop C" }],
        solutions: [],
        tasks: [
          {
            id: "t-b-act",
            title: "Activa B",
            state: "QUEUED",
            goals: ["g3"],
            insights: [],
            updated: 15,
          },
        ],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  const groups = () => get("loop-groups").children.filter((c: any) => c.tagName === "DETAILS");
  const optgroupLabels = () =>
    get("loop-select")
      .children.filter((c: any) => c.tagName === "OPTGROUP")
      .map((g: any) => g.label);

  // Todos los loops is wrapped in sticky .loop-groups-pin as the first child of #loop-groups
  const pin = get("loop-groups").children[0];
  expect(pin.className).toBe("loop-groups-pin");
  expect(pin.children[0].dataset?.focusKey).toBe("loop-group:all");

  // Pendientes: repo has 2 deduplicated pending items (1 grouped solution + 1 waiting), repoB has 0 (muted)
  const pendingGroups = groups();
  expect(pendingGroups).toHaveLength(2);
  expect(pendingGroups[0].className).not.toContain("is-empty");
  expect(pendingGroups[1].className).toContain("is-empty");
  // Summary places .loop-group-count before the chevron icon
  const summary0 = pendingGroups[0].children[0];
  expect(summary0.children[2].className).toBe("loop-group-count");
  expect(text(summary0.children[2])).toBe("2");
  expect(summary0.children[3].getAttribute("class")).toContain("icon");
  const summary1 = pendingGroups[1].children[0];
  expect(summary1.children[2].className).toBe("loop-group-count");
  expect(text(summary1.children[2])).toBe("0");
  expect(optgroupLabels()).toEqual([`${repo} (2)`, `${repoB} (0)`]);

  // En curso: repo has 1 deduplicated task, repoB has 1 task (neither muted)
  get("loop-tabs").children[1].click();
  expect(groups().map((g: any) => text(g.children[0].children[2]))).toEqual(["1", "1"]);
  expect(groups().map((g: any) => g.className.includes("is-empty"))).toEqual([false, false]);
  expect(optgroupLabels()).toEqual([`${repo} (1)`, `${repoB} (1)`]);

  // Por revisar: repo has 1, repoB has 0
  get("loop-tabs").children[2].click();
  expect(groups().map((g: any) => text(g.children[0].children[2]))).toEqual(["1", "0"]);
  expect(groups().map((g: any) => g.className.includes("is-empty"))).toEqual([false, true]);
  expect(optgroupLabels()).toEqual([`${repo} (1)`, `${repoB} (0)`]);

  // Historial: repo has 1, repoB has 0
  get("loop-tabs").children[3].click();
  expect(groups().map((g: any) => text(g.children[0].children[2]))).toEqual(["1", "0"]);
  expect(optgroupLabels()).toEqual([`${repo} (1)`, `${repoB} (0)`]);

  // Archivadas inside Historial: repo has 1, repoB has 0
  nodes(get("loop-history"))
    .find((n) => n.tagName === "BUTTON" && text(n).includes("Archivadas"))
    .click();
  expect(groups().map((g: any) => text(g.children[0].children[2]))).toEqual(["1", "0"]);
  expect(optgroupLabels()).toEqual([`${repo} (1)`, `${repoB} (0)`]);

  // Descartadas inside Historial: repo has 2 deduplicated dismissals (including a multi-loop item), repoB has 0 (muted)
  nodes(get("loop-history"))
    .find((n) => n.tagName === "BUTTON" && text(n).includes("Descartadas"))
    .click();
  expect(groups().map((g: any) => text(g.children[0].children[2]))).toEqual(["2", "0"]);
  expect(groups().map((g: any) => g.className.includes("is-empty"))).toEqual([false, true]);
  expect(optgroupLabels()).toEqual([`${repo} (2)`, `${repoB} (0)`]);

  // CSS pins .loop-groups-pin with opaque panel background and subtle bottom border
  const css = await Bun.file(new URL("./ui/loops.css", import.meta.url)).text();
  expect(css).toMatch(
    /\.loop-groups-pin\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*background:\s*var\(--panel\);[^}]*border-bottom:\s*1px solid var\(--line\);/s,
  );
});

test("cross-loop selections persist across sidebar switches, prune stale hidden picks on refresh, and clear on tab change", async () => {
  const repoB = "asaichi-coffee";
  const snapshot = sampleSnapshot({ loopRepos: [repo, repoB] });
  let board = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        goals: [
          { id: "g1", title: "Loop A" },
          { id: "g2", title: "Loop B" },
        ],
        solutions: [
          {
            key: "sol-a",
            rank: 1,
            title: "Fix A",
            problem: "Problema A",
            summary: "Resumen A",
            goals: ["g1"],
            insights: ["ia"],
            updated: 30,
            risk: "LOW",
            advice: { verdict: "suggest", reason: "OK" },
          },
          {
            key: "sol-b",
            rank: 1,
            title: "Fix B",
            problem: "Problema B",
            summary: "Resumen B",
            goals: ["g2"],
            insights: ["ib"],
            updated: 20,
            risk: "LOW",
            advice: { verdict: "suggest", reason: "OK" },
          },
        ],
        tasks: [],
      },
      {
        repo: repoB,
        at: Date.now(),
        ready: true,
        goals: [{ id: "g3", title: "Loop C" }],
        solutions: [
          {
            key: "sol-c",
            rank: 1,
            title: "Fix C",
            problem: "Problema C",
            summary: "Resumen C",
            goals: ["g3"],
            insights: ["ic"],
            updated: 10,
            risk: "LOW",
            advice: { verdict: "suggest", reason: "OK" },
          },
        ],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  const sidebarBtn = (label: string) =>
    nodes(get("loop-groups")).find((n) => n.tagName === "BUTTON" && text(n).startsWith(label));

  // Select sol-a inside Loop A
  sidebarBtn("Loop A").click();
  const boxA = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  boxA.checked = true;
  boxA.onchange();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");
  expect(text(get("loop-selection"))).not.toContain("oculta por filtro");

  // Switch to Loop B: sol-a stays selected and hidden-selection summary is shown
  sidebarBtn("Loop B").click();
  expect(get("loop-selection").hidden).toBeFalse();
  expect(text(get("loop-selection"))).toContain("1 seleccionada (1 oculta por filtro)");
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");

  // Add sol-b in Loop B
  const boxB = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  boxB.checked = true;
  boxB.onchange();
  expect(text(get("loop-selection"))).toContain("2 seleccionadas (1 oculta por filtro)");
  expect(text(get("loop-selection"))).toContain("Iniciar selección (2)");

  // Switch to Loop C (other project): both picks stay selected and hidden
  sidebarBtn("Loop C").click();
  expect(text(get("loop-selection"))).toContain("2 seleccionadas (2 ocultas por filtro)");

  // Add sol-c in Loop C
  const boxC = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  boxC.checked = true;
  boxC.onchange();
  expect(text(get("loop-selection"))).toContain("3 seleccionadas (2 ocultas por filtro)");

  // Switch back to Todos los loops: all 3 boxes are checked and no hidden count shown
  const resetBtn = sidebarBtn("Todos los loops");
  resetBtn.focus();
  resetBtn.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-group:all");
  expect(text(get("loop-selection"))).not.toContain("oculta por filtro");
  expect(
    nodes(get("loop-list"))
      .filter((n) => n.type === "checkbox")
      .map((c) => c.checked),
  ).toEqual([true, true, true]);

  // Move back to Loop C so sol-a and sol-b are hidden, then refresh with stale changes:
  // sol-a changes verdict, sol-b disappears; both must be pruned while sol-c stays
  sidebarBtn("Loop C").click();
  board = {
    ...board,
    revision: 1,
    projects: [
      {
        ...board.projects[0],
        solutions: [
          {
            ...board.projects[0].solutions[0],
            advice: { verdict: "review", reason: "Cambió el veredicto." },
          },
        ],
      },
      board.projects[1],
    ],
  };
  await h.api.refresh();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");
  expect(text(get("loop-selection"))).not.toContain("oculta por filtro");

  // Refresh where repoB becomes unready prunes sol-c as well
  board = {
    ...board,
    revision: 2,
    projects: [board.projects[0], { ...board.projects[1], ready: false }],
  };
  await h.api.refresh();
  expect(get("loop-selection").hidden).toBeTrue();

  // Tab switching still clears picks
  board = {
    ...board,
    revision: 3,
    projects: [board.projects[0], { ...board.projects[1], ready: true }],
  };
  await h.api.refresh();
  const boxC2 = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  boxC2.checked = true;
  boxC2.onchange();
  expect(get("loop-selection").hidden).toBeFalse();
  get("loop-tabs").children[1].click();
  expect(get("loop-selection").hidden).toBeTrue();
  get("loop-tabs").children[0].click();
  expect(get("loop-selection").hidden).toBeTrue();
});

test("notice() routes polite and assertive live regions and ciRetryButton uses an inline role=status element", async () => {
  const panelSource = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
  const makeNode = (tag = "div") => {
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    const node: any = {
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      hidden: false,
      disabled: false,
      textContent: "",
      dataset: {} as Record<string, string>,
      children: [] as any[],
      classList: {
        toggle(name: string, force?: boolean) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      append(...items: any[]) {
        for (const item of items) this.children.push(item);
      },
      insertBefore(item: any) {
        this.children.push(item);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      querySelector() {
        return null;
      },
      get firstElementChild() {
        return this.children[0] ?? null;
      },
    };
    return node;
  };

  const noticeBox = makeNode("div");
  noticeBox.hidden = true;
  noticeBox.append(makeNode("span"));
  const noticeStatus = makeNode("div");
  const noticeAlert = makeNode("div");
  const detailDialog = makeNode("dialog");
  detailDialog.close = () => {
    detailDialog.open = false;
  };
  const byId: Record<string, any> = {
    notice: noticeBox,
    "notice-status": noticeStatus,
    "notice-alert": noticeAlert,
    detail: detailDialog,
  };
  let nextFetchStatus = 409;
  let nextFetchPayload: any = { result: "refused" };
  let throwFetch = false;

  const harness = new Function(
    "document",
    "data",
    "fetch",
    "location",
    "setTimeout",
    `const $ = (id) => document.getElementById(id);
    function el(name, className = "", ...children) {
      const node = document.createElement(name);
      node.className = className;
      node.append(...children);
      return node;
    }
    const div = (c, ...children) => el("div", c, ...children);
    const span = (c, text) => Object.assign(el("span", c), {textContent: text});
    const icon = () => el("svg");
    const refresh = () => {};
    const updateCsrf = () => {};
    ${panelSource.slice(panelSource.indexOf("function button("), panelSource.indexOf("const githubRepo ="))}
    ${panelSource.slice(panelSource.indexOf("function ciRetryButton("), panelSource.indexOf("function batchLink("))}
    ${panelSource.slice(panelSource.indexOf("async function postForm("), panelSource.indexOf("function mergeAction("))}
    ${panelSource.slice(panelSource.indexOf("function clearNotice("), panelSource.indexOf("function workerFeedback("))}
    return { button, notice, clearNotice, ciRetryButton };`,
  )(
    {
      getElementById: (id: string) => byId[id] ?? null,
      createElement: (tag: string) => makeNode(tag),
      querySelectorAll: () => [],
    },
    { csrf: "tok" },
    async () => {
      if (throwFetch) throw new Error("network");
      return new Response(JSON.stringify(nextFetchPayload), { status: nextFetchStatus });
    },
    { reload() {} },
    (fn: () => void) => fn(),
  );

  // button() omits aria-label when empty and sets it when provided
  expect(harness.button("", "", () => {}, "Texto").getAttribute("aria-label")).toBeNull();
  expect(harness.button("", "Cerrar", () => {}, "×").getAttribute("aria-label")).toBe("Cerrar");

  // notice() routes polite vs assertive live regions
  harness.notice("Guardado", false);
  expect(noticeBox.hidden).toBeFalse();
  expect(noticeStatus.textContent).toBe("Guardado");
  expect(noticeAlert.textContent).toBe("");

  harness.notice("Fallo de red", true);
  expect(noticeStatus.textContent).toBe("");
  expect(noticeAlert.textContent).toBe("Fallo de red");

  harness.clearNotice();
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeStatus.textContent).toBe("");
  expect(noticeAlert.textContent).toBe("");

  // ciRetryButton keeps button label intact and updates inline role="status"
  const container = harness.ciRetryButton({ id: "b1", retryHead: "abc", pr: 12 });
  const [sendBtn, statusEl] = container.children;
  expect(sendBtn.children[1].textContent).toBe("Reintentar CI");
  expect(statusEl.getAttribute("role")).toBe("status");
  expect(statusEl.textContent).toBe("");

  // 409 stale
  await sendBtn.onclick();
  expect(sendBtn.children[1].textContent).toBe("Reintentar CI");
  expect(sendBtn.textContent).toBe("");
  expect(statusEl.textContent).toContain("El lote cambió");

  // refused
  nextFetchStatus = 200;
  nextFetchPayload = { result: "refused" };
  await sendBtn.onclick();
  expect(sendBtn.children[1].textContent).toBe("Reintentar CI");
  expect(statusEl.textContent).toContain("GitHub rechazó");

  // network error
  throwFetch = true;
  await sendBtn.onclick();
  expect(sendBtn.children[1].textContent).toBe("Reintentar CI");
  expect(statusEl.textContent).toContain("Sin confirmación");
});

test("dialogs focus #guide and #target on open, bindRowClick focuses target, and #detail restores focus after re-render", async () => {
  const panelSource = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
  expect(panelSource).toContain("target.focus({ preventScroll: true });");
  expect(panelSource).toContain('$("target").focus({ preventScroll: true });');
  expect(panelSource).toContain("guide.tabIndex = -1;");
  expect(panelSource).toContain("guide.focus({ preventScroll: true });");
  expect(panelSource).toContain("restoreDetailFocus();");

  // Verify focus restoration when original opener is detached by displayList()
  const focused: any[] = [];
  const makeFocusable = (focusKey: string, connected = true) => ({
    isConnected: connected,
    dataset: { focusKey, focusFallback: "" },
    id: "",
    getAttribute: () => "",
    focus() {
      focused.push(this);
    },
  });
  const detachedOpener = makeFocusable("conflict:repo#42", false);
  const rerenderedOpener = makeFocusable("conflict:repo#42", true);
  const detail = {
    open: false,
    scrollTop: 0,
    showModal() {
      this.open = true;
    },
  };
  const detailContent = { replaceChildren() {}, removeAttribute() {} };
  const doc = {
    body: {},
    documentElement: {},
    activeElement: detachedOpener,
    getElementById(id: string) {
      if (id === "detail") return detail;
      if (id === "detail-content") return detailContent;
      return null;
    },
    createElement() {
      return { id: "", className: "", tabIndex: 0, append() {}, focus() {} };
    },
    querySelector(sel: string) {
      return sel === '[data-focus-key="conflict:repo#42"]' ? rerenderedOpener : null;
    },
  };
  const api = new Function(
    "document",
    "CSS",
    `const $ = (id) => document.getElementById(id);
    function el(name, className = "", ...children) {
      const node = document.createElement(name);
      node.className = className;
      node.append(...children);
      return node;
    }
    let detailSeq = 0;
    ${panelSource.slice(panelSource.indexOf("let releaseNotesController = null;"), panelSource.indexOf("function fields("))}
    return { showDetail, restoreDetailFocus };`,
  )(doc, { escape: (s: string) => s });

  api.showDetail("Resolver conflictos");
  detail.open = false;
  api.restoreDetailFocus();
  expect(focused).toEqual([rerenderedOpener]);
});

test("dashboard preserves dialog focus, dialog ARIA semantics, stable scrollbars, and mobile layout rules", async () => {
  const { send, login } = setup();
  await login();
  const page = await (await send("")).text();

  // Static modal triggers expose aria-haspopup="dialog"
  expect(page).toContain('id="worker" aria-haspopup="dialog"');
  expect(page).toContain('id="new" aria-haspopup="dialog"');
  expect(page).toContain('id="loop-settings" aria-haspopup="dialog"');
  const helpButtons = page.match(/<button[^>]*data-help[^>]*>/g) ?? [];
  expect(helpButtons.length).toBeGreaterThanOrEqual(3);
  for (const tag of helpButtons) {
    expect(tag).toContain('aria-haspopup="dialog"');
  }

  // Dynamic modal triggers and showDetail focus handling
  const script = extractDashboardScript(page);
  expect(script).toContain('association.setAttribute("aria-haspopup", "dialog")');
  expect(script).toContain('more.setAttribute("aria-haspopup", "dialog")');
  expect(script).toContain('help.setAttribute("aria-haspopup", "dialog")');
  expect(script).toContain('row.setAttribute("aria-haspopup", "dialog")');
  expect(script).toContain("heading.tabIndex = -1");
  expect(script).toContain("heading.focus({ preventScroll: true })");

  // Desktop scrollbar stability and expandable batch-map source rows
  const style = dashboardAssets.dashboardCss.content;
  expect(style).toMatch(/:root\s*\{[^}]*scrollbar-gutter:\s*stable/);
  expect(style).toContain("grid-auto-rows: minmax(86px, 1fr)");
  expect(style).toMatch(/\.map-track \.join\s*\{[^}]*align-self:\s*stretch/);

  // Mobile tap targets >= 24px and visible sync stamp / loose-count / header help
  expect(style).not.toMatch(/\.more\s*\{\s*width:\s*(?:1\d|2[0-3])px/);
  expect(style).not.toMatch(/\.toolbar \.quiet\s*\{\s*width:\s*(?:1\d|2[0-3])px/);
  expect(style).not.toContain(".overview #stamp");
  expect(style).not.toMatch(/\.account \.quiet\s*\{\s*display:\s*none/);
  expect(style).not.toMatch(/#loose-count\s*\{\s*display:\s*none/);
  expect(style).toMatch(
    /\.sources,\s*\.map-sources\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
  );
});

test("changing a selector requires login, same origin, current CSRF and revision; preview is read-only", async () => {
  const env: Record<string, string> = {
    NIHONGO_RENSHUU_REVIEW_MODE: "github",
    NIHONGO_RENSHUU_ASTRA_API_KEY: "private-project-key",
  };
  for (const role of ["", "OPUS_", "OPUS_VALIDATION_", "HAIKU_REVIEW_"]) {
    const key = "NIHONGO_RENSHUU_" + role + "ROUTINE_";
    env[key + "ID"] = "trig_private_" + role;
    env[key + "TOKEN"] = "private-routine";
  }
  const { login, send } = setup("42", env);
  const form = {
    action: "preview",
    repo,
    mode: "github",
    simple: "haiku",
    standard: "codex",
    complex: "astra",
    metered: "yes",
    standardBatch: "sonnet",
    complexBatch: "opus",
    revision: "0",
    lines: "250",
    files: "7",
    csrf: "",
  };
  expect((await send("/selector", form)).status).toBe(403);
  await login();
  const snapshot = async () => await (await send("/data")).json();
  const data = await snapshot();
  expect(JSON.stringify(data)).not.toContain("private");
  expect(data.selectors[0].models).toContain("astra");
  expect((await send("/selector", form)).status).toBe(403);
  form.csrf = data.csrf;
  expect((await send("/selector", form, "https://other.invalid")).status).toBe(403);
  expect((await send("/selector", { ...form, repo: ownRepo })).status).toBe(400);
  expect((await (await send("/selector", form)).json()).result).toBe("preview");
  expect((await snapshot()).selectors[0].revision).toBe(0);
  form.action = "save";
  const result = await (await send("/selector", form)).json();
  expect(result.selector.settings).toMatchObject({
    complex: "astra",
    lines: 250,
    files: 7,
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect((await send("/selector", form)).status).toBe(403);
  form.csrf = result.csrf;
  expect((await send("/selector", form)).status).toBe(409);
  expect((await snapshot()).selectors[1].settings.lines).toBe(400);
});

test("a broken review mode cannot prevent access to the other selectors", () => {
  const { panel } = setup("42", { NIHONGO_RENSHUU_REVIEW_MODE: "invalid" });
  expect(panel.snapshot("csrf").selectors.map((s) => s.repo)).toEqual(["spoty-stats"]);
  expect(() => panel.worker.selectors.read(repo)).toThrow();
});

test("conflict proposals need owner consent, a current eligible PR and a separate one-time approval", async () => {
  const { panel, send, login } = setup("42", {
    OPENAI_API_KEY: "private-key",
  });
  const sha = "a".repeat(40);
  const row = {
    repo,
    num: 24,
    sha,
    state: "OPEN",
    base: "develop",
    conflict: true,
    scope: { status: "ok" },
    updated: "2026-12-18",
    draft: false,
    rejected: false,
  };
  const save = (changes = {}) =>
    panel.worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      row.num,
      JSON.stringify({ ...row, ...changes }),
    ]);
  save();
  const form = {
    repo,
    pr: "24",
    sha,
    csrf: "",
    action: "propose",
    model: "terra",
    metered: "yes",
  };
  const request = (fields = {}) => send("/conflicts", { ...form, ...fields });
  expect((await request()).status).toBe(403);
  await login();
  const data = await (await send("/data")).json();
  expect(JSON.stringify(data)).not.toContain("private-key");
  expect(
    data.rows[0].conflictFix.models.filter((m: any) => m.available).map((m: any) => m.family),
  ).toEqual(["astra", "luna", "terra"]);
  form.csrf = data.csrf;
  expect((await send("/conflicts", form, "null")).status).toBe(403);
  expect((await request({ csrf: "bad" })).status).toBe(403);
  for (const fields of [
    { repo: ownRepo },
    { pr: "24.0" },
    { sha: "bad" },
    { metered: "" },
    { model: "codex" },
    { model: "gpt-6.1-terra" },
    { action: "merge" },
  ])
    expect((await request(fields)).status).toBe(400);
  for (const fields of [{ sha: "b".repeat(40) }, { model: "fable" }, { pr: "25" }])
    expect((await request(fields)).status).toBe(409);
  for (const changes of [
    { draft: true },
    { state: "MERGED" },
    { rejected: true },
    { conflict: false },
    { base: "main" },
    { scope: { status: "sensitive" } },
    { scope: { status: "inspection" } },
  ]) {
    save(changes);
    expect((await request()).status).toBe(409);
  }
  save();
  let sends = 0,
    applies = 0;
  panel.conflicts.client = () => async () => {
    throw Error("unexpected request");
  };
  panel.conflicts.prepare = async (_, target, family) => {
    sends++;
    expect(target).toEqual({ repo, num: 24, sha });
    expect(family).toBe("terra");
    return {
      branch: "stitch/demo",
      base: "b".repeat(40),
      baseTree: "c".repeat(40),
      model: "gpt-6.1-terra",
      changes: [],
      blocks: [
        {
          id: 1,
          path: "src/test.ts",
          pr: "A",
          ancestor: "B",
          develop: "C",
          before: "",
          after: "",
          text: "private code",
        },
      ],
    };
  };
  panel.conflicts.apply = async (_, target, proposal) => {
    applies++;
    expect(target.sha).toBe(sha);
    expect(proposal.blocks[0].text).toBe("private code");
    return "d".repeat(40);
  };
  const started = await (await request()).json();
  expect(started.result).toBe("preparing");
  expect((await request()).status).toBe(403);
  form.csrf = started.csrf;
  expect((await request()).status).toBe(409);
  expect(sends).toBe(1);
  const status = () => request({ action: "status" }).then((r) => r.json());
  const proposal = await status();
  expect(proposal).toMatchObject({
    result: "proposed",
    model: "gpt-6.1-terra",
  });
  expect(panel.snapshot("csrf").rows[0].processing?.reason).toContain("propuesta");
  expect(JSON.stringify(await (await send("/data")).json())).not.toContain("private code");
  expect(applies).toBe(0);
  const apply = { action: "apply", id: proposal.id, confirm: "branch" };
  expect((await request({ ...apply, confirm: "" })).status).toBe(400);
  expect((await request({ ...apply, id: "wrong" })).status).toBe(409);
  save({ conflict: false });
  expect((await request(apply)).status).toBe(409);
  save();
  panel.worker.controls.change(new URLSearchParams("action=pause&revision=0"), [repo]);
  expect((await request(apply)).status).toBe(409);
  panel.worker.controls.change(new URLSearchParams("action=resume&revision=1&limit=6"), [repo]);
  expect(applies).toBe(0);
  const applying = await (await request(apply)).json();
  expect(applying.result).toBe("applying");
  form.csrf = applying.csrf;
  expect((await status()).result).toBe("applied");
  expect(panel.snapshot("csrf").rows[0].reviewAction).toBeUndefined();
  expect(panel.snapshot("csrf").rows[0].processing?.reason).toContain("Rama actualizada");
  expect((await request(apply)).status).toBe(409);
  expect(applies).toBe(1);
  expect(panel.worker.requests.pending(repo)).toEqual([]);
  expect(panel.worker.all()).toEqual([]);
});

test("the orchestrator can resolve conflicts while remaining outside automated batches and manual merge", () => {
  const { panel } = setupWithLoops([ownRepo]);
  const row = {
    repo: ownRepo,
    num: 55,
    sha: "b".repeat(40),
    state: "OPEN",
    base: "develop",
    conflict: true,
    scope: { status: "ok" },
    draft: false,
    rejected: false,
    codexReview: "CLEAN",
  };
  panel.worker.q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
    ownRepo,
    row.num,
    JSON.stringify(row),
  ]);
  expect(panel.snapshot("csrf").rows[0]).toMatchObject({
    conflictFix: { result: "ready" },
    canMerge: false,
  });
  expect(panel.batchRepos).not.toContain(ownRepo);
  expect(panel.publish).not.toContain(ownRepo);
});

test("fetchDashboard enforces no-store, redirects on 401, and returns raw responses otherwise", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  let status = 200;
  const initial = sampleSnapshot({ loopRepos: [repo] });
  const h = createPanelHarness(initial, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: status === 200, error: "bad" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const okRes = await h.api.fetchDashboard("/dashboard/data", { method: "GET" });
  expect(okRes).not.toBeNull();
  expect(okRes.status).toBe(200);
  expect(calls.at(-1)).toEqual({
    url: "/dashboard/data",
    init: { cache: "no-store", method: "GET" },
  });
  expect(h.replaces).toEqual([]);

  status = 409;
  const errRes = await h.api.fetchDashboard("/dashboard/release", { method: "POST" });
  expect(errRes).not.toBeNull();
  expect(errRes.status).toBe(409);
  expect(await errRes.json()).toEqual({ ok: false, error: "bad" });
  expect(h.replaces).toEqual([]);

  status = 401;
  const unauth = await h.api.fetchDashboard("/dashboard/data");
  expect(unauth).toBeNull();
  expect(h.replaces).toEqual(["/dashboard"]);

  // createLoopPanel().load delegates to fetchDashboard and redirects on 401.
  await h.api.loopPanel.load();
  expect(calls.at(-1)?.url).toBe("/dashboard/loops");
  expect(calls.at(-1)?.init?.cache).toBe("no-store");
  expect(h.replaces).toEqual(["/dashboard", "/dashboard"]);
});

test("fetchDetail aborts prior requests, ignores AbortError, guards stale sequences, and cleans up", async () => {
  const signals: AbortSignal[] = [];
  const resolvers: Array<(res: Response) => void> = [];
  const rejecters: Array<(err: unknown) => void> = [];
  const h = createPanelHarness(sampleSnapshot(), {
    fetchImpl: (_url, init) => {
      signals.push(init.signal);
      return new Promise<Response>((resolve, reject) => {
        resolvers.push(resolve);
        rejecters.push(reject);
      });
    },
  });

  const successes: any[] = [];
  const errors: any[] = [];
  const first = h.api.fetchDetail(
    "/dashboard/batch?id=1",
    (d: any) => successes.push(d),
    (e: any) => errors.push(e),
  );
  expect(signals).toHaveLength(1);
  expect(signals[0]!.aborted).toBeFalse();
  expect(h.api.getDetailAbort()).not.toBeNull();

  // Starting a second request aborts the first and supersedes its sequence.
  const second = h.api.fetchDetail(
    "/dashboard/batch?id=2",
    (d: any) => successes.push(d),
    (e: any) => errors.push(e),
  );
  expect(signals).toHaveLength(2);
  expect(signals[0]!.aborted).toBeTrue();
  expect(signals[1]!.aborted).toBeFalse();

  // AbortError on the first request is ignored and must not clear the second controller.
  const abortErr = new Error("aborted");
  abortErr.name = "AbortError";
  rejecters[0]!(abortErr);
  await first;
  expect(errors).toEqual([]);
  expect(h.api.getDetailAbort()).not.toBeNull();

  // Resolving the second request invokes onSuccess and clears detailAbort in finally.
  resolvers[1]!(Response.json({ id: "2" }));
  await second;
  expect(successes).toEqual([{ id: "2" }]);
  expect(h.api.getDetailAbort()).toBeNull();

  // Closing #detail increments detailSeq and aborts the active request so a late response is ignored.
  const third = h.api.fetchDetail(
    "/dashboard/batch?id=3",
    (d: any) => successes.push(d),
    (e: any) => errors.push(e),
  );
  h.elements.get("detail").onclose();
  expect(signals[2]!.aborted).toBeTrue();
  expect(h.api.getDetailAbort()).toBeNull();
  resolvers[2]!(Response.json({ id: "3" }));
  await third;
  expect(successes).toEqual([{ id: "2" }]);
  expect(errors).toEqual([]);

  // Non-ok response invokes onError; 401 redirects without invoking onError.
  const fourth = h.api.fetchDetail(
    "/dashboard/batch?id=4",
    (d: any) => successes.push(d),
    (e: any) => errors.push(e),
  );
  resolvers[3]!(new Response("fail", { status: 500 }));
  await fourth;
  expect(errors).toHaveLength(1);
  expect(h.api.getDetailAbort()).toBeNull();

  const fifth = h.api.fetchDetail(
    "/dashboard/batch?id=5",
    (d: any) => successes.push(d),
    (e: any) => errors.push(e),
  );
  resolvers[4]!(new Response("unauthorized", { status: 401 }));
  await fifth;
  expect(h.replaces).toEqual(["/dashboard"]);
  expect(errors).toHaveLength(1);
  expect(h.api.getDetailAbort()).toBeNull();
});

test("modalRetryForm builds modal-footer form with csrf, fields, close action, submit state, and hint", () => {
  const h = createPanelHarness(sampleSnapshot({ csrf: "tok-123" }));
  const detail = h.elements.get("detail");
  detail.open = true;

  const enabledForm = h.api.modalRetryForm({
    kind: "recover",
    fields: [["id", "batch-42"]],
    label: "Reintentar lote",
    disabled: false,
    title: "",
    hint: "Hint normal",
  });
  expect(enabledForm.tagName).toBe("FORM");
  expect(enabledForm.className).toBe("modal-footer");
  expect(enabledForm.method).toBe("post");
  expect(enabledForm.action).toBe("/dashboard/batch-recover");
  const inputs = enabledForm.children.filter((c: any) => c.tagName === "INPUT");
  expect(inputs.map((i: any) => [i.type, i.name, i.value])).toEqual([
    ["hidden", "csrf", "tok-123"],
    ["hidden", "id", "batch-42"],
  ]);
  const actions = enabledForm.children.find((c: any) => c.className === "dialog-actions flex");
  const [closeBtn, retryBtn] = actions.children;
  expect(closeBtn.children).toEqual(["Cerrar"]);
  expect(closeBtn.type).toBe("button");
  closeBtn.onclick();
  expect(detail.open).toBeFalse();
  expect(retryBtn.children).toEqual(["Reintentar lote"]);
  expect(retryBtn.type).toBe("submit");
  expect(retryBtn.disabled).toBeFalse();
  expect(retryBtn.title).toBe("");
  const hint = enabledForm.children.find((c: any) => c.tagName === "P");
  expect(hint.className).toBe("footer-hint");
  expect(hint.children).toEqual(["Hint normal"]);

  const disabledForm = h.api.modalRetryForm({
    kind: "release",
    fields: [
      ["repo", repo],
      ["confirm", repo],
    ],
    label: "Reintentar release",
    disabled: true,
    title: "Proyecto en pausa",
    hint: "En pausa",
  });
  const disabledActions = disabledForm.children.find(
    (c: any) => c.className === "dialog-actions flex",
  );
  const disabledRetry = disabledActions.children[1];
  expect(disabledRetry.disabled).toBeTrue();
  expect(disabledRetry.title).toBe("Proyecto en pausa");
  const disabledHint = disabledForm.children.find((c: any) => c.tagName === "P");
  expect(disabledHint.className).toBe("footer-hint orange");
  expect(disabledHint.children).toEqual(["En pausa"]);
});

test("releaseNotes keeps inline login link on 401 without redirecting via location.replace", async () => {
  const h = createPanelHarness(sampleSnapshot(), {
    fetchImpl: async () => new Response("unauthorized", { status: 401 }),
  });
  const target = h.document.createElement("div");
  await h.api.releaseNotes({ repo, version: "1.2.3", main: "main", sha: "deadbeef" }, target);
  expect(h.replaces).toEqual([]);
  const link = target.children.find((c: any) => c.tagName === "A");
  expect(link).toBeDefined();
  expect(link.href).toBe("/dashboard/login");
  expect(link.children).toEqual(["Iniciar sesión"]);
});

test("postForm handles plain objects, URLSearchParams, 403 reload, stale statuses, and CSRF rotation", async () => {
  const source = uiText("panel.js");
  const start = source.indexOf("function updateCsrf(");
  const end = source.indexOf("function mergeAction(");
  const slice = source.slice(start, end);
  const inputs = [{ value: "tok-0" }, { value: "tok-0" }];
  const data = { csrf: "tok-0" };
  let reloads = 0;
  const requests: { url: string; method: string; body: URLSearchParams; hasSignal: boolean }[] = [];
  let nextResponse: () => Response | Promise<Response> = () =>
    Response.json({ ok: true, csrf: "tok-1" });

  const { postForm, postSelector } = new Function(
    "data",
    "document",
    "location",
    "fetch",
    `${slice}
    ${uiText("selector.js")}
    return { postForm, postSelector };`,
  )(
    data,
    { querySelectorAll: () => inputs },
    {
      reload: () => {
        reloads++;
      },
    },
    async (url: string, init: { method: string; body: URLSearchParams; signal?: AbortSignal }) => {
      requests.push({ url, method: init.method, body: init.body, hasSignal: Boolean(init.signal) });
      return nextResponse();
    },
  );

  // Plain object + default CSRF rotation
  const ok1 = await postForm(
    "/dashboard/retry-ci",
    { batch: "b1", head: "h1" },
    { timeoutMs: 45000 },
  );
  expect(ok1).toEqual({ ok: true, data: { ok: true, csrf: "tok-1" } });
  expect(requests[0].url).toBe("/dashboard/retry-ci");
  expect(requests[0].method).toBe("POST");
  expect(requests[0].body.get("csrf")).toBe("tok-0");
  expect(requests[0].body.get("batch")).toBe("b1");
  expect(requests[0].hasSignal).toBeTrue();
  expect(data.csrf).toBe("tok-1");
  expect(inputs.map((i) => i.value)).toEqual(["tok-1", "tok-1"]);

  // Preserve repeated fields and leave the token alone if the response omits it.
  const params = new URLSearchParams([
    ["pick", "a"],
    ["pick", "b"],
  ]);
  nextResponse = () =>
    Response.json({ result: "preview", counts: { opus: 1, sonnet: 0, changed: 0, forced: 0 } });
  const preview = await postForm("/dashboard/selector", params, { timeoutMs: 15000 });
  expect(preview.ok).toBeTrue();
  expect(requests[1].body.getAll("pick")).toEqual(["a", "b"]);
  expect(requests[1].body.get("csrf")).toBe("tok-1");
  expect(data.csrf).toBe("tok-1");
  expect(inputs.map((i) => i.value)).toEqual(["tok-1", "tok-1"]);

  // autoRotateCsrf: false leaves data.csrf untouched even when payload.csrf is present
  nextResponse = () => Response.json({ result: "refused", csrf: "tok-ignored" });
  const refused = await postForm("/dashboard/review", { repo: "r" }, { autoRotateCsrf: false });
  expect(refused).toEqual({ ok: true, data: { result: "refused", csrf: "tok-ignored" } });
  expect(data.csrf).toBe("tok-1");

  // A closed dialog's preview may arrive after a save in a reopened dialog.
  let finishPreview!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    finishPreview = resolve;
  });
  nextResponse = () => delayed;
  const pending = postSelector(new URLSearchParams({ action: "preview" }));
  nextResponse = () => Response.json({ result: "saved", csrf: "tok-2" });
  await postSelector(new URLSearchParams({ action: "save" }));
  finishPreview(Response.json({ result: "preview", csrf: "tok-1" }));
  await pending;
  expect(data.csrf).toBe("tok-2");
  expect(inputs.map((i) => i.value)).toEqual(["tok-2", "tok-2"]);

  // 403 reloads by default
  nextResponse = () => new Response("forbidden", { status: 403 });
  const reloaded = await postForm("/dashboard/loops", { action: "save" });
  expect(reloaded).toEqual({ reloaded: true });
  expect(reloads).toBe(1);

  // reloadOn403: false throws instead of reloading
  await expect(
    postForm("/dashboard/resolve", { action: "astra" }, { reloadOn403: false }),
  ).rejects.toThrow();
  expect(reloads).toBe(1);

  // staleStatuses returns { status, stale: true } without throwing
  nextResponse = () => new Response("conflict", { status: 409 });
  const stale = await postForm(
    "/dashboard/selector",
    { action: "save" },
    { staleStatuses: [400, 409] },
  );
  expect(stale).toEqual({ status: 409, stale: true });

  // Non-OK status not in staleStatuses throws
  nextResponse = () => new Response("server error", { status: 500 });
  await expect(
    postForm("/dashboard/conflicts", { action: "status" }, { staleStatuses: [400, 409] }),
  ).rejects.toThrow();
});

test("PR target validation rejects malformed PR numbers and non-oid SHAs without rotating CSRF", async () => {
  const { send, login } = setupWithLoops([repo, ownRepo]);
  await login();
  const sha = "a".repeat(40);
  const { csrf } = await (await send("/data")).json();
  const invalidInputs: Record<string, string>[] = [
    { pr: "0" },
    { pr: "01" },
    { pr: "9007199254740992" },
    { sha: "A".repeat(40) },
    { sha: "a".repeat(39) },
  ];
  const routes: [string, Record<string, string>][] = [
    ["/review", { csrf, repo, pr: "1", sha, batch: "" }],
    ["/conflicts", { csrf, repo, pr: "1", sha, action: "status" }],
    ["/codex-review", { csrf, repo: ownRepo, pr: "1", sha, batch: "" }],
    ["/orchestrator-merge", { csrf, repo: ownRepo, pr: "1", sha, confirm: "develop", batch: "" }],
  ];
  for (const [path, base] of routes) {
    for (const bad of invalidInputs) {
      const res = await send(path, { ...base, ...bad });
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
  }
  // CSRF token must remain valid after all 400 responses.
  const statusRes = await send("/conflicts", {
    csrf,
    repo,
    pr: "1",
    sha,
    action: "status",
  });
  expect(statusRes.status).toBe(200);
  expect((await statusRes.json()).csrf).toBe(csrf);
  expect((await send("/review", { csrf, repo, pr: "1", sha, batch: "" })).status).toBe(409);
});

test("JSON POST routes preserve status mapping, security headers, side-effect gating, and per-route CSRF rotation", async () => {
  const env: Record<string, string> = {
    NIHONGO_RENSHUU_REVIEW_MODE: "github",
  };
  for (const role of ["", "OPUS_", "OPUS_VALIDATION_", "HAIKU_REVIEW_"]) {
    const key = "NIHONGO_RENSHUU_" + role + "ROUTINE_";
    env[key + "ID"] = "trig_test_" + role;
    env[key + "TOKEN"] = "token";
  }
  const { panel, send, login } = setup("42", env);
  const stopped = () => false;
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo, ownRepo],
    new StitchLoops("test", () => "", stopped),
    stopped,
    panel.metrics,
  );
  await login();
  const sha = "a".repeat(40);
  let csrf: string = (await (await send("/data")).json()).csrf;

  // 1. /dashboard/retry-ci: 400/409/502 do not rotate CSRF or wake; success rotates CSRF, wakes, and keeps headers.
  let wakes = 0;
  panel.wake = () => {
    wakes++;
  };
  let retryOutcome = "stale";
  panel.worker.retryCI = async () => retryOutcome;

  expect((await send("/retry-ci", { csrf, batch: "b1", head: "bad" })).status).toBe(400);
  expect((await send("/retry-ci", { csrf, batch: "b1", head: sha })).status).toBe(409);
  retryOutcome = "unavailable";
  expect((await send("/retry-ci", { csrf, batch: "b1", head: sha })).status).toBe(502);
  expect(wakes).toBe(0);

  retryOutcome = "queued";
  const retryOk = await send("/retry-ci", { csrf, batch: "b1", head: sha });
  expect(retryOk.status).toBe(200);
  expect(retryOk.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(retryOk.headers.get("cache-control")).toBe("private, no-store");
  expect(retryOk.headers.get("content-security-policy")).toContain("default-src 'none'");
  const retryBody = await retryOk.json();
  expect(retryBody.result).toBe("queued");
  expect(retryBody.csrf).not.toBe(csrf);
  expect(wakes).toBe(1);
  csrf = retryBody.csrf;

  // 2. /dashboard/selector: preview does not rotate CSRF; save does.
  const selectorForm = {
    csrf,
    action: "preview",
    repo,
    mode: "github",
    simple: "haiku",
    standard: "codex",
    complex: "codex",
    metered: "yes",
    standardBatch: "sonnet",
    complexBatch: "opus",
    revision: "0",
    lines: "250",
    files: "7",
  };
  const previewRes = await send("/selector", selectorForm);
  expect(previewRes.status).toBe(200);
  expect(previewRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(previewRes.headers.get("cache-control")).toBe("private, no-store");
  const previewBody = await previewRes.json();
  expect(previewBody.result).toBe("preview");
  expect(previewBody.csrf).toBe(csrf);

  const saveRes = await send("/selector", { ...selectorForm, action: "save" });
  expect(saveRes.status).toBe(200);
  const saveBody = await saveRes.json();
  expect(saveBody.result).toBe("saved");
  expect(saveBody.csrf).not.toBe(csrf);
  csrf = saveBody.csrf;

  // 3. /dashboard/conflicts: action=status does not rotate CSRF.
  panel.worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
    repo,
    24,
    JSON.stringify({
      repo,
      num: 24,
      sha,
      state: "OPEN",
      base: "develop",
      conflict: true,
      scope: { status: "ok" },
      updated: "2026-12-18",
      draft: false,
      rejected: false,
    }),
  ]);
  const conflictStatusRes = await send("/conflicts", {
    csrf,
    repo,
    pr: "24",
    sha,
    action: "status",
  });
  expect(conflictStatusRes.status).toBe(200);
  const conflictStatusBody = await conflictStatusRes.json();
  expect(conflictStatusBody.result).toBe("ready");
  expect(conflictStatusBody.csrf).toBe(csrf);

  // 4. /dashboard/codex-review and /dashboard/orchestrator-merge:
  //    unavailable returns 200 JSON without rotating CSRF; unknown rotates CSRF.
  panel.worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
    ownRepo,
    32,
    JSON.stringify({
      repo: ownRepo,
      num: 32,
      sha,
      state: "OPEN",
      base: "develop",
      conflict: false,
      draft: false,
      rejected: false,
      codexReview: "CLEAN",
    }),
  ]);
  panel.codex.client = () => async () => {
    throw Error("network error");
  };
  const mergeUnavailableRes = await send("/orchestrator-merge", {
    csrf,
    repo: ownRepo,
    pr: "32",
    sha,
    confirm: "develop",
    batch: "",
  });
  expect(mergeUnavailableRes.status).toBe(200);
  const mergeUnavailableBody = await mergeUnavailableRes.json();
  expect(mergeUnavailableBody).toEqual({ result: "unavailable", csrf });

  panel.codex.client = () => async (route) => {
    if (route === "pulls/32")
      return {
        number: 32,
        state: "open",
        draft: false,
        merged: false,
        labels: [],
        base: { ref: "develop" },
        mergeable: true,
        mergeable_state: "clean",
        head: {
          ref: "stitch/test",
          sha,
          repo: { full_name: "franprince/" + ownRepo },
        },
      };
    if (route === "issues/32/comments?per_page=100")
      return [
        {
          id: 1,
          user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
          body:
            "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
            JSON.stringify({
              code_review: {
                status: "completed",
                commit_sha: sha,
                has_any_findings: false,
                has_unresolved_findings: false,
              },
            }) +
            " -->",
        },
      ];
    return [];
  };
  panel.codex.mergePull = async () => {
    throw Error("connection reset");
  };
  const mergeUnknownRes = await send("/orchestrator-merge", {
    csrf,
    repo: ownRepo,
    pr: "32",
    sha,
    confirm: "develop",
    batch: "",
  });
  expect(mergeUnknownRes.status).toBe(200);
  const mergeUnknownBody = await mergeUnknownRes.json();
  expect(mergeUnknownBody.result).toBe("unknown");
  expect(mergeUnknownBody.csrf).not.toBe(csrf);
  csrf = mergeUnknownBody.csrf;

  // 5. /dashboard/loops: Dashboard.handle() does not call loops.view() on 400 or 409 error responses.
  let viewCalls = 0;
  let inChange = false;
  const originalChange = panel.loops!.change.bind(panel.loops!);
  panel.loops!.change = (form) => {
    inChange = true;
    try {
      return originalChange(form);
    } finally {
      inChange = false;
    }
  };
  const originalView = panel.loops!.view.bind(panel.loops!);
  panel.loops!.view = (...args) => {
    if (!inChange) viewCalls++;
    return originalView(...args);
  };
  expect(
    (
      await send("/loops", {
        csrf,
        action: "settings",
        confirm: "settings",
        revision: "0",
        limit: "0",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await send("/loops", {
        csrf,
        action: "settings",
        confirm: "settings",
        revision: "99",
        limit: "2",
      })
    ).status,
  ).toBe(409);
  expect(viewCalls).toBe(0);
  const loopsOk = await send("/loops", {
    csrf,
    action: "settings",
    confirm: "settings",
    revision: "0",
    limit: "2",
  });
  expect(loopsOk.status).toBe(200);
  const loopsBody = await loopsOk.json();
  expect(loopsBody.csrf).not.toBe(csrf);
  expect(viewCalls).toBe(1);
});

test("no historical project or PR number can override protected build configuration", () => {
  const node = {
    number: 294,
    state: "OPEN",
    commits: { totalCount: 1 },
    headRefOid: "a".repeat(40),
    additions: 1,
    deletions: 1,
    labels: { nodes: [] },
    reviews: { totalCount: 0 },
    files: {
      totalCount: 2,
      nodes: ["eslint.config.js", "vite.config.ts"].map((path) => ({
        path,
        changeType: "MODIFIED",
      })),
    },
  };
  expect(summarize(node, "spoty-stats").eligibility?.status).toBe("excluded");
  expect(summarize({ ...node, number: 295 }, "spoty-stats").eligibility?.status).toBe("excluded");
  node.files.nodes[0].changeType = "ADDED";
  expect(summarize(node, "spoty-stats").eligibility?.status).toBe("excluded");
});

test("Dashboard memoizes loadState() across snapshot, list, and detail calls and invalidates on every mutation", async () => {
  const { panel } = setup("42", { ANTHROPIC_API_KEY: "test-key" });
  const { db } = panel.worker.q;
  const sha = "a".repeat(40);
  panel.worker.save(
    {
      repo,
      id: "batch-memo-1",
      attempt: 1,
      base_sha: "base",
      started: Date.now() - 10_000,
      state: "checking",
      items: [{ pr: 1, head_sha: sha, paths: ["src/a.ts"] }],
    },
    "checking",
  );
  db.run("INSERT INTO metrics VALUES (?,?,?)", [
    repo,
    1,
    JSON.stringify({
      repo,
      num: 1,
      sha,
      title: "Memoized PR",
      updated: new Date().toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
      conflict: true,
      scope: { status: "ok" },
    }),
  ]);

  let loads = 0;
  const origAll = panel.worker.all.bind(panel.worker);
  panel.worker.all = () => {
    loads++;
    return origAll();
  };

  // Back-to-back calls without mutations must execute loadState() exactly once.
  const snap1 = panel.snapshot("csrf-1");
  const snap2 = panel.snapshot("csrf-2");
  expect(snap1.csrf).toBe("csrf-1");
  expect(snap2.csrf).toBe("csrf-2");
  expect(panel.listBatches(new URLSearchParams({ latest: "1" })).items).toHaveLength(1);
  expect(panel.listPRs(new URLSearchParams({ integrated: "0" })).items).toHaveLength(1);
  expect(panel.batchDetail("batch-memo-1")?.batch.id).toBe("batch-memo-1");
  expect(panel.prDetail(repo, 1)?.pr.num).toBe(1);
  expect(loads).toBe(1);

  const expectInvalidated = (mutate: () => void) => {
    const before = loads;
    mutate();
    panel.snapshot("csrf-1");
    expect(loads).toBe(before + 1);
  };

  // SQLite writes across every table read by Dashboard invalidate the cache.
  expectInvalidated(() => {
    panel.worker.save(
      {
        repo,
        id: "batch-memo-2",
        attempt: 1,
        base_sha: "base",
        started: Date.now(),
        state: "hold",
        items: [{ pr: 2, head_sha: "b".repeat(40), paths: ["src/b.ts"] }],
      },
      "hold",
    );
  });
  expectInvalidated(() => {
    db.run("INSERT INTO metrics VALUES (?,?,?)", [
      repo,
      2,
      JSON.stringify({
        repo,
        num: 2,
        sha: "b".repeat(40),
        title: "Second PR",
        updated: new Date().toISOString(),
        state: "OPEN",
        base: "develop",
        reviewed: false,
      }),
    ]);
  });
  expectInvalidated(() => {
    panel.worker.recordEligibility(repo, 2, "b".repeat(40), {
      status: "waiting",
      reason: "batch-capacity",
      source: "worker",
    });
  });
  expectInvalidated(() => {
    db.run("INSERT OR REPLACE INTO fetched VALUES (?,?)", [repo, Date.now()]);
  });
  expectInvalidated(() => {
    db.run("INSERT OR REPLACE INTO sync_status VALUES (?,?,?,?)", [repo, "ok", Date.now(), null]);
  });
  expectInvalidated(() => {
    panel.releases.enqueue(repo, "v1.0.0");
  });
  expectInvalidated(() => {
    const rev = panel.worker.controls.read().revision;
    panel.worker.controls.change(
      new URLSearchParams({ action: "stop", scope: repo, revision: String(rev) }),
      panel.batchRepos,
      panel.scopes,
    );
  });
  expectInvalidated(() => {
    const rev = panel.worker.controls.read().revision;
    panel.worker.controls.change(
      new URLSearchParams({ action: "start", scope: repo, revision: String(rev) }),
      panel.batchRepos,
      panel.scopes,
    );
  });

  // In-memory state mutations invalidate the cache.
  expectInvalidated(() => {
    panel.lastTick = Date.now();
  });
  expectInvalidated(() => {
    panel.configured = false;
  });
  expectInvalidated(() => {
    panel.configured = true;
  });
  expectInvalidated(() => {
    panel.onboarding[repo] = {
      status: "ok",
      routinesReady: true,
      redirectedPRs: 0,
      policyDelivery: "retry",
    };
  });

  // ConflictFixes transitions (preparing -> proposed -> applying -> applied / error / discard) invalidate the cache.
  const target = { repo, num: 1, sha };
  let resolvePrepare!: (proposal: Awaited<ReturnType<typeof panel.conflicts.prepare>>) => void;
  panel.conflicts.prepare = () =>
    new Promise((resolve) => {
      resolvePrepare = resolve;
    });
  let resolveApply!: (commit: string) => void;
  panel.conflicts.apply = () =>
    new Promise((resolve) => {
      resolveApply = resolve;
    });
  panel.conflicts.client = () => async () => ({});

  const revBeforePropose = panel.conflicts.revision;
  expectInvalidated(() => {
    const res = panel.conflicts.change(
      target,
      new URLSearchParams({ action: "propose", model: "sonnet", metered: "yes" }),
      () => true,
    );
    expect(res.result).toBe("preparing");
  });
  expect(panel.conflicts.revision).toBe(revBeforePropose + 1);

  resolvePrepare({
    model: "sonnet",
    branch: "feat",
    base: "develop",
    baseTree: "d".repeat(40),
    changes: [],
    blocks: [],
  });
  await new Promise((r) => setTimeout(r, 0));
  const loadsBeforeProposed = loads;
  panel.snapshot("csrf-1");
  expect(loads).toBe(loadsBeforeProposed + 1);

  const proposedStatus = panel.conflicts.change(
    target,
    new URLSearchParams({ action: "status" }),
    () => true,
  ) as { id: string; result: string };
  expect(proposedStatus.result).toBe("proposed");

  expectInvalidated(() => {
    const res = panel.conflicts.change(
      target,
      new URLSearchParams({ action: "apply", id: proposedStatus.id, confirm: "branch" }),
      () => true,
    );
    expect(res.result).toBe("applying");
  });

  resolveApply("c".repeat(40));
  await new Promise((r) => setTimeout(r, 0));
  const loadsBeforeApplied = loads;
  panel.snapshot("csrf-1");
  expect(loads).toBe(loadsBeforeApplied + 1);

  // Invalidate at the exact planning and eligibility deadlines, even inside the same clock bucket.
  const realNow = Date.now;
  try {
    const t0 = Math.floor(realNow() / 300000) * 300000 + 10000;
    Date.now = () => t0;
    const workerNote = "note" as const;
    panel.worker[workerNote](repo, { status: "blocked", reason: "test", until: t0 + 3000 });
    db.run("INSERT OR REPLACE INTO pr_eligibility VALUES (?,?,?,?,?)", [
      repo,
      77,
      sha,
      '{"status":"excluded"}',
      t0 - 299000,
    ]);
    panel.snapshot("csrf-1");
    const loadsAtT0 = loads;
    Date.now = () => t0 + 1001;
    panel.snapshot("csrf-1");
    expect(loads).toBe(loadsAtT0 + 1);
    Date.now = () => t0 + 3000;
    panel.snapshot("csrf-1");
    expect(loads).toBe(loadsAtT0 + 2);
  } finally {
    Date.now = realNow;
  }
});

test("GET /dashboard/data, /dashboard/batches, and /dashboard/prs support weak ETag and 304 Not Modified without running loadState()", async () => {
  const { panel, send, login } = setup();
  const { db } = panel.worker.q;
  const sha = "a".repeat(40);
  panel.worker.save(
    {
      repo,
      id: "etag-batch-1",
      attempt: 1,
      base_sha: "base",
      started: Date.now() - 5_000,
      state: "checking",
      items: [{ pr: 11, head_sha: sha, paths: ["src/a.ts"] }],
    },
    "checking",
  );
  db.run("INSERT INTO metrics VALUES (?,?,?)", [
    repo,
    11,
    JSON.stringify({
      repo,
      num: 11,
      sha,
      title: "ETag PR",
      updated: new Date().toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
    }),
  ]);

  // Unauthenticated conditional request must still return 401 with private, no-store.
  const unauth = await panel.handle(
    new Request(origin + "/dashboard/data", {
      headers: { "If-None-Match": 'W/"anything"' },
    }),
  );
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("cache-control")).toBe("private, no-store");

  await login();
  const authedGet = (path: string, etag?: string) =>
    send(path, undefined, origin, etag ? { "If-None-Match": etag } : {});

  let loads = 0;
  const origAll = panel.worker.all.bind(panel.worker);
  panel.worker.all = () => {
    loads++;
    return origAll();
  };

  for (const path of ["/data", "/batches?latest=1&page=0&pageSize=6", "/prs?integrated=0"]) {
    const res200 = await authedGet(path);
    expect(res200.status).toBe(200);
    expect(res200.headers.get("cache-control")).toBe("private, no-cache");
    const etag = res200.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    const body = await res200.json();
    expect(body).toBeDefined();

    // Matching If-None-Match returns 304 with empty body and ZERO loadState() calls.
    const loadsBefore304 = loads;
    const res304 = await authedGet(path, etag!);
    expect(res304.status).toBe(304);
    expect(res304.headers.get("cache-control")).toBe("private, no-cache");
    expect(res304.headers.get("etag")).toBe(etag);
    expect(res304.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res304.text()).toBe("");
    expect(loads).toBe(loadsBefore304);
  }
  // All three initial 200s shared the single memoized loadState().
  expect(loads).toBe(1);

  // Rotating session CSRF changes /dashboard/data ETag so stale If-None-Match gets 200 with new CSRF.
  const firstData = await authedGet("/data");
  const firstEtag = firstData.headers.get("etag")!;
  const firstBody = await firstData.json();
  const [session] = panel.sessions.values();
  session.csrf = "rotated-csrf-token";
  const afterRotate = await authedGet("/data", firstEtag);
  expect(afterRotate.status).toBe(200);
  expect(afterRotate.headers.get("etag")).not.toBe(firstEtag);
  expect((await afterRotate.json()).csrf).toBe("rotated-csrf-token");

  // Mutating DB invalidates ETag for /batches and /prs as well.
  const batches200 = await authedGet("/batches?latest=1");
  const batchesEtag = batches200.headers.get("etag")!;
  panel.worker.save(
    {
      repo,
      id: "etag-batch-2",
      attempt: 1,
      base_sha: "base",
      started: Date.now(),
      state: "hold",
      items: [{ pr: 12, head_sha: "b".repeat(40), paths: ["src/b.ts"] }],
    },
    "hold",
  );
  const batchesAfterWrite = await authedGet("/batches?latest=1", batchesEtag);
  expect(batchesAfterWrite.status).toBe(200);
  expect(batchesAfterWrite.headers.get("etag")).not.toBe(batchesEtag);
  expect((await batchesAfterWrite.json()).total).toBe(2);
  expect(firstBody.batches).toBeUndefined();
  expect(firstBody.batchesTotal).toBeUndefined();
});

test("panel.js canUseSnapshotList(true) works without data.batches and refresh() sends If-None-Match and handles 304", async () => {
  const initial = sampleSnapshot();
  Reflect.deleteProperty(initial, "batches");
  Reflect.deleteProperty(initial, "batchesTotal");

  const seenHeaders: Array<{ url: string; ifNoneMatch: string | null }> = [];
  let dataVersion = 'W/"data-v1"';
  let listVersion = 'W/"list-v1"';
  let dialog = false;
  let interrupt = false;
  let currentData = initial;

  const h = createPanelHarness(initial, {
    manualTimers: true,
    hasDialog: () => dialog,
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const ifNoneMatch = headers.get("if-none-match");
      seenHeaders.push({ url, ifNoneMatch });
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/data") {
        if (ifNoneMatch === dataVersion) {
          return new Response(null, {
            status: 304,
            headers: { ETag: dataVersion, "Cache-Control": "private, no-cache" },
          });
        }
        return new Response(JSON.stringify(currentData), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: dataVersion,
            "Cache-Control": "private, no-cache",
          },
        });
      }
      if (u.pathname === "/dashboard/batches") {
        if (interrupt) dialog = true;
        if (ifNoneMatch === listVersion) {
          return new Response(null, {
            status: 304,
            headers: { ETag: listVersion, "Cache-Control": "private, no-cache" },
          });
        }
        const body = queryBatches(
          initial._allBatches,
          initial._allRows,
          u.searchParams,
          initial.stopped,
        );
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: listVersion,
            "Cache-Control": "private, no-cache",
          },
        });
      }
      return new Response("{}", { status: 200 });
    },
  });

  // Initial load must use snapshot currentBatches without fetching /dashboard/batches.
  expect(h.listRebuilds).toBe(1);
  expect(seenHeaders).toHaveLength(0);
  h.resetListRebuilds();

  // First unfiltered refresh gets 200 + ETag (no If-None-Match yet).
  await h.api.refresh();
  expect(seenHeaders).toEqual([{ url: "/dashboard/data", ifNoneMatch: null }]);
  expect(h.listRebuilds).toBe(0);

  // Second unfiltered refresh sends If-None-Match and receives 304 with zero DOM rebuild.
  seenHeaders.length = 0;
  await h.api.refresh();
  expect(seenHeaders).toEqual([{ url: "/dashboard/data", ifNoneMatch: 'W/"data-v1"' }]);
  expect(h.listRebuilds).toBe(0);

  // Activate a repo filter so panel polls both /dashboard/data and /dashboard/batches in parallel.
  seenHeaders.length = 0;
  h.elements.get("repo").value = repo;
  await h.elements.get("repo").onchange();
  await new Promise((r) => setTimeout(r, 0));
  expect(seenHeaders).toHaveLength(1);
  expect(seenHeaders[0].url).toContain("/dashboard/batches");
  expect(seenHeaders[0].ifNoneMatch).toBeNull();
  h.resetListRebuilds();

  // Filtered refresh sends If-None-Match for BOTH endpoints and skips DOM rebuild on 304 + 304.
  seenHeaders.length = 0;
  await h.api.refresh();
  expect(seenHeaders).toHaveLength(2);
  expect(seenHeaders[0]).toEqual({ url: "/dashboard/data", ifNoneMatch: 'W/"data-v1"' });
  expect(seenHeaders[1].url).toContain("/dashboard/batches");
  expect(seenHeaders[1].ifNoneMatch).toBe('W/"list-v1"');
  expect(h.listRebuilds).toBe(0);

  // A response discarded while a dialog is open must not advance the list validator.
  listVersion = 'W/"list-v2"';
  interrupt = true;
  await h.api.refresh();
  expect(dialog).toBe(true);
  dialog = interrupt = false;
  seenHeaders.length = 0;
  await h.api.refresh();
  expect(seenHeaders[1].ifNoneMatch).toBe('W/"list-v1"');
  expect(h.listRebuilds).toBe(0);

  // When /dashboard/data changes (200 OK) while list returns 304, panel updates data and reuses cached list without an extra fetch.
  dataVersion = 'W/"data-v2"';
  currentData = {
    ...initial,
    worker: { ...initial.worker, updated: Date.now() + 5000 },
  };
  seenHeaders.length = 0;
  await h.api.refresh();
  expect(seenHeaders).toHaveLength(2);
  expect(h.listRebuilds).toBe(1);
  expect(h.api.getData().worker.updated).toBe(currentData.worker.updated);
});

test("dashboard expires old planning reasons even without another worker cycle", () => {
  const { panel } = setup();
  panel.worker.recordEligibility(repo, 17, "a".repeat(40), {
    status: "waiting",
    reason: "integrating",
    source: "worker",
  });
  expect(panel.worker.eligibility().size).toBe(1);
  panel.worker.q.db.run("UPDATE pr_eligibility SET updated = ?", [Date.now() - 301_000]);
  expect(panel.worker.eligibility().size).toBe(0);
});

test("a paused release target never confirms the next available project", () => {
  const panel = uiText("panel.js");
  let selected = "other";
  let options: Array<{ value: string }> | undefined;
  const nodes = {
    target: {
      get options() {
        return options;
      },
      get value() {
        return selected;
      },
      set value(value: string) {
        selected = value === "other" ? value : "";
      },
    },
    confirmRepo: { value: "original" },
    warning: { textContent: "" },
    submit: { disabled: false },
  };
  const restore = new Function(
    "$",
    "data",
    panel.slice(
      panel.indexOf("function restoreReleaseTarget("),
      panel.indexOf("const stopped = (repo)"),
    ) + "\nreturn restoreReleaseTarget;",
  )((key: keyof typeof nodes) => nodes[key], { releases: [] });
  // Omitted options stays compatible with isolated mocks.
  restore("original");
  expect(nodes.confirmRepo.value).toBe("");
  expect(nodes.warning.textContent).toBe("No hay proyectos habilitados para crear una release.");
  expect(nodes.submit.disabled).toBeTrue();
  // Publishable options remaining shows explicit selection guidance.
  options = [{ value: "other" }];
  restore("original");
  expect(nodes.confirmRepo.value).toBe("");
  expect(nodes.warning.textContent).toBe("Elegí un proyecto habilitado para crear una release.");
  expect(nodes.submit.disabled).toBeTrue();
  // Empty option list shows no-enabled-projects guidance.
  options = [];
  restore("original");
  expect(nodes.confirmRepo.value).toBe("");
  expect(nodes.warning.textContent).toBe("No hay proyectos habilitados para crear una release.");
  expect(nodes.submit.disabled).toBeTrue();
  // Selecting an available project restores normal confirmation.
  options = [{ value: "other" }];
  restore("other");
  expect(nodes.confirmRepo.value).toBe("other");
  expect(nodes.warning.textContent).toBe("Publicar en producción · other");
  expect(nodes.submit.disabled).toBeFalse();
});

test("polling cannot replace a newer filter or its bulk action with a stale page", async () => {
  const initial = sampleSnapshot();
  let resolvePage!: (res: Response) => void;
  const slow = new Promise<Response>((resolve) => {
    resolvePage = resolve;
  });
  const h = createPanelHarness(initial, {
    hash: "#prs",
    fetchImpl: async (url) => {
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/data")
        return Response.json({ ...initial, csrf: "old-session" });
      if (u.searchParams.get("order") === "old") return slow;
      return Response.json(queryPRs(initial._allRows, initial._allBatches, u.searchParams));
    },
  });
  h.elements.get("order").value = "old";
  const polling = h.api.refresh();
  h.elements.get("order").value = "";
  h.elements.get("search").value = "no such pull request";
  await h.api.displayList();
  expect(h.elements.get("count").textContent).toBe("0 resultados");
  resolvePage(
    Response.json(queryPRs(initial._allRows, initial._allBatches, new URLSearchParams())),
  );
  await polling;
  expect(h.api.getData().csrf).toBe(initial.csrf);
  expect(h.elements.get("count").textContent).toBe("0 resultados");
  expect(h.elements.get("unblock").hidden).toBeTrue();
});

test("large unblock selections are counted on list reads and loaded only on request", () => {
  const example = sampleSnapshot()._allRows[0];
  const rows = Array.from({ length: 80 }, (_, i) => ({
    ...example,
    num: i + 1,
    state: "OPEN",
    integrated: false,
    conflict: false,
    resolution: { status: "blocked", stopped: false },
  }));
  const params = new URLSearchParams({ pageSize: "1" });
  expect(queryPRs(rows, [], params)).toMatchObject({ unblockCount: 80, unblockTargets: [] });
  params.set("targets", "1");
  expect(queryPRs(rows, [], params).unblockTargets).toHaveLength(80);
});

test("snapshot and /dashboard/batch attach pre-computed recoveryEligibility without leaking session IDs or paths", async () => {
  const { panel, send, login } = setup();
  panel.batchRepos = [repo];
  const baseBatch = {
    repo,
    attempt: 1,
    base_sha: "base",
    started: 1,
    state: "hold" as const,
    session: "cse_secret_session_id",
    items: [{ pr: 11, head_sha: "sha11", paths: ["src/secret/path.ts"] }],
  };
  panel.worker.save(
    { ...baseBatch, id: "timeout", items: [{ ...baseBatch.items[0], pr: 15 }] },
    "waiting",
    "No result after 1h",
    { code: "result_timeout" },
  );
  panel.worker.save({ ...baseBatch, id: "eligible-hold" }, "hold", "", {
    code: "missing_files",
    params: { paths: ["src/secret/path.test.ts"] },
  });
  panel.worker.save(
    {
      ...baseBatch,
      id: "has-pr-hold",
      pr: 77,
      items: [{ pr: 12, head_sha: "sha12", paths: ["src/b.ts"] }],
    },
    "hold",
    "",
    { code: "missing_files" },
  );
  panel.worker.save(
    {
      ...baseBatch,
      id: "done-batch",
      state: "done",
      items: [{ pr: 13, head_sha: "sha13", paths: ["src/c.ts"] }],
    },
    "done",
  );
  panel.worker.save(
    {
      ...baseBatch,
      repo: "spoty-stats",
      id: "disabled-repo-hold",
      items: [{ pr: 14, head_sha: "sha14", paths: ["src/d.ts"] }],
    },
    "hold",
    "",
    { code: "missing_files" },
  );

  await login();
  const snap = await (await send("/data")).json();
  const serialized = JSON.stringify(snap);
  expect(serialized).not.toContain("cse_secret_session_id");
  expect(serialized).not.toContain("src/secret/path.ts");

  const byId = new Map<string, any>(snap.currentBatches.map((b: any) => [b.id, b]));
  expect(byId.get("timeout").recoveryEligibility).toEqual({ eligible: true, timeout: true });
  expect(byId.get("eligible-hold").recoveryEligibility).toEqual({ eligible: true });
  expect(byId.get("has-pr-hold").recoveryEligibility).toEqual({
    eligible: false,
    code: "has-pr",
    reason: "El lote ya tiene un PR de integración abierto.",
  });
  expect(byId.get("done-batch").recoveryEligibility).toBeUndefined();
  expect(byId.get("disabled-repo-hold").recoveryEligibility).toBeUndefined();

  const detailRes = await send("/batch?id=eligible-hold");
  expect(detailRes.status).toBe(200);
  const detail = await detailRes.json();
  expect(detail.batch.recoveryEligibility).toEqual({ eligible: true });
  expect(JSON.stringify(detail)).not.toContain("cse_secret_session_id");
});

test("/dashboard/batch-recover supports JSON mutations with CSRF rotation, snapshots, and structured errors", async () => {
  const { panel, send, login } = setup();
  const acceptJson = { accept: "application/json" };
  let wakes = 0;
  panel.wake = () => {
    wakes++;
  };
  panel.batchRepos = [repo];
  panel.worker.save(
    {
      repo,
      id: "held-no-session",
      attempt: 1,
      base_sha: "base",
      started: 1,
      state: "hold",
      items: [{ pr: 1, head_sha: "src", paths: ["src/a.ts"] }],
    },
    "hold",
    "",
    { code: "missing_files" },
  );
  panel.worker.save(
    {
      repo,
      id: "held-ok",
      attempt: 1,
      base_sha: "base",
      started: 2,
      state: "hold",
      session: "cse_ok",
      items: [{ pr: 2, head_sha: "src2", paths: ["src/b.ts"] }],
    },
    "hold",
    "",
    { code: "missing_files" },
  );

  // Unauthenticated JSON request returns 401 JSON
  const unauth = await send("/batch-recover", { id: "held-ok" }, origin, acceptJson);
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("content-type")).toContain("application/json");

  await login();
  const initial = await (await send("/data")).json();

  // Bad origin and bad CSRF return 403 JSON
  const badOrigin = await send(
    "/batch-recover",
    { csrf: initial.csrf, id: "held-ok" },
    "https://example.org",
    acceptJson,
  );
  expect(badOrigin.status).toBe(403);
  expect(badOrigin.headers.get("content-type")).toContain("application/json");
  expect((await badOrigin.json()).error).toBeTruthy();

  const badCsrf = await send(
    "/batch-recover",
    { csrf: "wrong", id: "held-ok" },
    origin,
    acceptJson,
  );
  expect(badCsrf.status).toBe(403);
  expect((await badCsrf.json()).error).toBeTruthy();

  // Missing batch returns 404 JSON with snapshot
  const missing = await send(
    "/batch-recover",
    { csrf: initial.csrf, id: "does-not-exist" },
    origin,
    acceptJson,
  );
  expect(missing.status).toBe(404);
  expect(missing.headers.get("content-type")).toContain("application/json");
  expect(await missing.json()).toMatchObject({
    result: "not-found",
    ok: false,
    error: "Lote no encontrado.",
    snapshot: { csrf: initial.csrf },
  });

  // Precondition rejection returns 409 JSON with reason, error, and rotated CSRF snapshot
  const rejected = await send(
    "/batch-recover",
    { csrf: initial.csrf, id: "held-no-session" },
    origin,
    acceptJson,
  );
  expect(rejected.status).toBe(409);
  const rejectedBody = await rejected.json();
  expect(rejectedBody).toMatchObject({
    result: "no-session",
    ok: false,
    reason: "El lote no tiene una sesión de Claude confirmada.",
    error: "El lote no tiene una sesión de Claude confirmada.",
  });
  expect(rejectedBody.snapshot.csrf).toBeTruthy();
  expect(rejectedBody.snapshot.csrf).not.toBe(initial.csrf);

  // Old CSRF is rejected after rotation
  expect(
    (await send("/batch-recover", { csrf: initial.csrf, id: "held-ok" }, origin, acceptJson))
      .status,
  ).toBe(403);

  // Thrown error during recovery returns 502 JSON with rotated CSRF snapshot
  const originalRecover = panel.worker.recover.bind(panel.worker);
  panel.worker.recover = async () => {
    throw Error("GitHub 500");
  };
  const failed = await send(
    "/batch-recover",
    { csrf: rejectedBody.snapshot.csrf, id: "held-ok" },
    origin,
    acceptJson,
  );
  expect(failed.status).toBe(502);
  const failedBody = await failed.json();
  expect(failedBody).toMatchObject({
    result: "error",
    ok: false,
  });
  expect(failedBody.error).toBeTruthy();
  expect(failedBody.snapshot.csrf).not.toBe(rejectedBody.snapshot.csrf);

  // Successful recovery returns 200 JSON, wakes worker, and rotates CSRF
  panel.worker.recover = async () => ({ ok: true, code: "requeued" });
  const succeeded = await send(
    "/batch-recover",
    { csrf: failedBody.snapshot.csrf, id: "held-ok" },
    origin,
    acceptJson,
  );
  expect(succeeded.status).toBe(200);
  expect(wakes).toBe(1);
  const succeededBody = await succeeded.json();
  expect(succeededBody).toMatchObject({
    result: "requeued",
    ok: true,
  });
  expect(succeededBody.snapshot.csrf).not.toBe(failedBody.snapshot.csrf);

  // Session invalidated during async recover returns 403 JSON
  panel.worker.recover = async () => {
    panel.sessions.clear();
    return { ok: true, code: "requeued" };
  };
  const expiredMidflight = await send(
    "/batch-recover",
    { csrf: succeededBody.snapshot.csrf, id: "held-ok" },
    origin,
    acceptJson,
  );
  expect(expiredMidflight.status).toBe(403);
  expect(expiredMidflight.headers.get("content-type")).toContain("application/json");
  expect((await expiredMidflight.json()).ok).toBeFalse();
  panel.worker.recover = originalRecover;
});

test("renderBatchDetail, releaseDetail, and submitMutation unify detail-modal JSON flows without losing hash", async () => {
  const source = uiText("panel.js");
  const batchMapSource = uiText("batch-map.js");
  const loopsSource = uiText("loops.js");
  const processingSource = uiText("processing.js");
  const resolutionSource = uiText("resolution.js");
  const unblockSource = uiText("unblock.js");

  const elements = new Map<string, any>();
  const makeClassList = () => {
    const set = new Set<string>();
    return {
      add: (...c: string[]) => {
        for (const x of c) set.add(x);
      },
      remove: (...c: string[]) => {
        for (const x of c) set.delete(x);
      },
      toggle: (c: string, force = !set.has(c)) => {
        if (force) set.add(c);
        else set.delete(c);
        return force;
      },
      contains: (c: string) => set.has(c),
    };
  };
  const walk = (node: any, out: any[] = []): any[] => {
    if (!node || typeof node !== "object") return out;
    out.push(node);
    for (const child of node.children ?? []) walk(child, out);
    return out;
  };
  const makeElement = (id = "", tag = "div") => {
    const attrs = new Map<string, string>();
    const el: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      value: "",
      type: "",
      name: "",
      action: "",
      method: "",
      dataset: {} as Record<string, string>,
      children: [] as any[],
      classList: makeClassList(),
      parentElement: { hidden: false },
      get firstElementChild() {
        if (!this._first) this._first = makeElement("", "span");
        return this._first;
      },
      get lastElementChild() {
        for (let i = this.children.length - 1; i >= 0; i--) {
          if (typeof this.children[i] === "object" && this.children[i] !== null)
            return this.children[i];
        }
        if (!this._last) this._last = makeElement("", "span");
        return this._last;
      },
      get childElementCount() {
        return this.children.filter((c: any) => typeof c === "object" && c !== null).length;
      },
      get selectedOptions() {
        return [{ text: "Todos" }];
      },
      get selectedIndex() {
        return 0;
      },
      add() {},
      append(...nodes: any[]) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes: any[]) {
        this.children = [...nodes];
      },
      insertBefore(node: any) {
        this.children.push(node);
      },
      remove() {},
      contains(target: any) {
        return walk(this).includes(target);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        if (k === "action" && this.action) return this.action;
        return attrs.get(k) ?? null;
      },
      hasAttribute(k: string) {
        return attrs.has(k);
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      querySelector(sel: string) {
        if (sel === ".notice-action") return null;
        return makeElement();
      },
      querySelectorAll(sel: string) {
        const all = walk(this);
        if (sel.includes('button[type="submit"]')) {
          return all.filter((n) => n.tagName === "BUTTON" && (n.type === "submit" || !n.type));
        }
        if (sel === 'input[name="csrf"]') {
          return all.filter((n) => n.tagName === "INPUT" && n.name === "csrf");
        }
        return [];
      },
      getBoundingClientRect() {
        return { top: 0 };
      },
      scrollIntoView() {},
      focus() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
    };
    return el;
  };

  class FakeFormData {
    private entries: [string, string][];
    constructor(form: any) {
      this.entries = walk(form)
        .filter((n) => (n.tagName === "INPUT" || n.tagName === "SELECT") && n.name && !n.disabled)
        .map((n) => [n.name, String(n.value ?? "")]);
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  const document: any = {
    hidden: false,
    activeElement: null,
    getElementById(id: string) {
      if (id.startsWith("i-")) return null;
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    createElement(tag: string) {
      return makeElement("", tag);
    },
    createElementNS(_ns: string, tag: string) {
      return makeElement("", tag);
    },
    querySelector() {
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === 'input[name="csrf"]') {
        const out: any[] = [];
        for (const el of elements.values()) out.push(...el.querySelectorAll(sel));
        return out;
      }
      return [];
    },
    addEventListener() {},
  };
  // Nest detail-content inside detail dialog just like real HTML markup
  const detailDialog = document.getElementById("detail");
  const detailContent = document.getElementById("detail-content");
  detailDialog.append(detailContent);
  // Wire #modal form elements just like real HTML markup so release handoff can submit via #modal
  const modalDialog = document.getElementById("modal");
  const modalForm = makeElement("", "form");
  modalForm.method = "post";
  modalForm.action = "/dashboard/release";
  const modalTitle = document.getElementById("create-title");
  modalTitle.tagName = "H2";
  modalTitle.textContent = "Crear release manual";
  const modalLead = makeElement("", "p");
  modalLead.textContent =
    "Si hay cambios, Stitch creará una rama desde develop. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción.";
  const modalTarget = document.getElementById("target");
  modalTarget.tagName = "SELECT";
  modalTarget.name = "repo";
  let modalFocusedTarget = false;
  modalTarget.focus = () => {
    modalFocusedTarget = true;
  };
  const modalConfirm = document.getElementById("confirmRepo");
  modalConfirm.tagName = "INPUT";
  modalConfirm.name = "confirm";
  const modalCsrf = makeElement("", "input");
  modalCsrf.name = "csrf";
  modalCsrf.value = "csrf-1";
  const modalWarning = document.getElementById("warning");
  const modalCancel = document.getElementById("cancel");
  modalCancel.tagName = "BUTTON";
  modalCancel.type = "button";
  const modalSubmit = document.getElementById("submit");
  modalSubmit.tagName = "BUTTON";
  modalSubmit.type = "submit";
  modalSubmit.textContent = "Encolar release";
  const modalBody = makeElement("", "div");
  modalBody.className = "dialog-body";
  modalBody.append(modalLead, modalTarget, modalConfirm, modalWarning);
  const modalActions = makeElement("", "div");
  modalActions.className = "dialog-actions flex";
  modalActions.append(modalCancel, modalSubmit);
  const modalFooter = makeElement("", "div");
  modalFooter.className = "modal-footer";
  modalFooter.append(modalActions);
  modalForm.append(modalCsrf, modalBody, modalFooter);
  modalDialog.append(modalTitle, modalForm);
  modalDialog.querySelector = (sel: string) =>
    sel === "form" ? modalForm : sel === ".dialog-body" ? modalBody : makeElement();
  modalForm.querySelector = (sel: string) =>
    sel === ".dialog-body"
      ? modalBody
      : sel === ".dialog-actions"
        ? modalActions
        : sel === "#release-feedback"
          ? null
          : makeElement();

  const replaced: string[] = [];
  const locationObj: any = {
    hash: "#lotes",
    search: "",
    replace(url: string) {
      replaced.push(url);
    },
    reload() {},
  };

  const requests: { url: string; headers: Record<string, string>; body: URLSearchParams }[] = [];
  const timeouts: number[] = [];
  let nextFetch: (url: string, init?: any) => Promise<Response> = async () =>
    Response.json({ ok: true });
  const origTimeout = AbortSignal.timeout;
  const fakeAbortSignal = Object.assign(Object.create(AbortSignal), {
    timeout(ms: number) {
      timeouts.push(ms);
      return origTimeout.call(AbortSignal, ms);
    },
  });

  const baseData: Record<string, any> = sampleSnapshot();
  baseData.csrf = "csrf-1";
  baseData.batchRepos = [repo];
  baseData.publish = [repo];
  baseData.stopped = [];
  baseData.releases = [
    {
      repo,
      version: "v1.0.0",
      start: Date.now() - 60_000,
      state: "failed",
      message: "CI failed",
    },
  ];

  const api = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "AbortSignal",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    `${classificationSource}
    ${batchMapSource}
    ${loopsSource}
    ${processingSource}
    ${resolutionSource}
    ${unblockSource}
    ${source}
    return {
      display,
      renderBatchDetail,
      releaseDetail,
      submitMutation,
      getData: () => data,
    };`,
  )(
    structuredClone(baseData),
    document,
    { onhashchange: null, scrollTo() {} },
    locationObj,
    { replaceState() {} },
    async (url: string, init?: any) => {
      if (init?.method === "POST") {
        requests.push({ url, headers: init.headers, body: init.body });
      }
      return nextFetch(url, init);
    },
    FakeFormData,
    fakeAbortSignal,
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
    { escape: (s: string) => s },
    () => 1,
    () => {},
    () => 1,
  );

  // 1. Ineligible held batch does not render an enabled "Reintentar lote" submit button and shows server reason
  const ineligibleBatch = {
    id: "held-has-pr",
    repo,
    started: Date.now() - 60_000,
    state: "hold",
    attempt: 1,
    pr: 88,
    items: [{ pr: 1, sha: "a".repeat(40), files: 1 }],
    recoveryEligibility: {
      eligible: false,
      code: "has-pr",
      reason: "El lote ya tiene un PR de integración abierto.",
    },
  };
  api.renderBatchDetail({ batch: ineligibleBatch, recoveryNext: {} });
  expect(detailDialog.open).toBeTrue();
  const ineligibleNodes = walk(detailContent);
  expect(ineligibleNodes.some((n) => n.tagName === "BUTTON" && n.type === "submit")).toBeFalse();
  const textOf = (n: any): string =>
    (n.textContent || "") +
    (n.children ?? []).map((c: any) => (typeof c === "string" ? c : textOf(c))).join("");
  expect(
    ineligibleNodes.some(
      (n) =>
        n.className.includes("footer-hint") &&
        textOf(n).includes("El lote ya tiene un PR de integración abierto."),
    ),
  ).toBeTrue();

  api.renderBatchDetail({
    batch: {
      ...ineligibleBatch,
      pr: undefined,
      state: "waiting",
      recoveryEligibility: { eligible: true, timeout: true },
    },
    recoveryNext: {},
  });
  const nodes = walk(detailContent);
  const timeoutForm = nodes.find(
    (n) => n.tagName === "FORM" && n.action === "/dashboard/batch-recover",
  );
  expect(nodes.some((n) => n.name === "retry" && n.value === "timeout")).toBeTrue();
  timeoutForm.onsubmit({ preventDefault() {} });
  expect(
    nodes.some((n) => n.tagName === "BUTTON" && textOf(n) === "Confirmar reintento"),
  ).toBeTrue();
  expect(textOf(timeoutForm)).toContain("otra sesión de Claude");
  // 2. Eligible held batch renders active "Reintentar lote" and submits via JSON with 45s timeout
  const eligibleBatch = {
    id: "held-eligible",
    repo,
    started: Date.now() - 60_000,
    state: "hold",
    attempt: 1,
    items: [{ pr: 2, sha: "b".repeat(40), files: 1 }],
    recoveryEligibility: { eligible: true },
  };
  api.renderBatchDetail({ batch: eligibleBatch, recoveryNext: {} });
  const batchForm = walk(detailContent).find(
    (n) => n.tagName === "FORM" && n.action === "/dashboard/batch-recover",
  );
  expect(batchForm).toBeTruthy();
  const batchSubmitBtn = batchForm.querySelectorAll('button[type="submit"]')[0];
  expect(batchSubmitBtn.disabled).toBeFalse();

  // 2a. Rejection (409) keeps detail open, locks stale submission, rotates CSRF, and shows reason
  nextFetch = async (url: string) => {
    if (url === "/dashboard/batch-recover") {
      return Response.json(
        {
          result: "stale-pr",
          ok: false,
          reason: "Uno de los PRs de origen cambió o ya no apunta abierto a develop.",
          error: "Uno de los PRs de origen cambió o ya no apunta abierto a develop.",
          snapshot: { ...baseData, csrf: "csrf-2" },
        },
        { status: 409 },
      );
    }
    return Response.json(queryBatches([], [], new URLSearchParams()));
  };
  let prevented = false;
  batchForm.onsubmit({
    preventDefault() {
      prevented = true;
    },
    submitter: batchSubmitBtn,
  });
  expect(batchSubmitBtn.disabled).toBeTrue();
  await api.submitMutation(batchForm, batchSubmitBtn, "recover");
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
  expect(prevented).toBeTrue();
  expect(requests.filter((r) => r.url === "/dashboard/batch-recover")).toHaveLength(1);
  expect(requests[0].url).toBe("/dashboard/batch-recover");
  expect(requests[0].headers.Accept).toBe("application/json");
  expect(requests[0].body.get("id")).toBe("held-eligible");
  expect(timeouts).toContain(45000);
  expect(detailDialog.open).toBeTrue();
  expect(batchSubmitBtn.disabled).toBeTrue();
  expect(api.getData().csrf).toBe("csrf-2");
  const batchAlert = walk(batchForm).find((n) => n.getAttribute("role") === "alert");
  expect(batchAlert).toBeTruthy();
  expect(textOf(batchAlert)).toContain("Uno de los PRs de origen cambió");
  expect(document.getElementById("notice").firstElementChild.textContent).toBe("");
  expect(locationObj.hash).toBe("#lotes");

  // 2b. Success (200 requeued) closes detail modal, rotates CSRF, and preserves #lotes
  nextFetch = async (url: string) => {
    if (url === "/dashboard/batch-recover") {
      return Response.json({
        result: "requeued",
        ok: true,
        snapshot: { ...baseData, csrf: "csrf-3" },
      });
    }
    return Response.json(queryBatches([], [], new URLSearchParams()));
  };
  api.renderBatchDetail({ batch: eligibleBatch, recoveryNext: {} });
  const refreshed = walk(detailContent).find(
    (n) => n.tagName === "FORM" && n.action === "/dashboard/batch-recover",
  );
  await api.submitMutation(
    refreshed,
    refreshed.querySelectorAll('button[type="submit"]')[0],
    "recover",
  );
  expect(detailDialog.open).toBeFalse();
  expect(api.getData().csrf).toBe("csrf-3");
  expect(document.getElementById("notice").firstElementChild.textContent).toContain(
    "Lote reencolado",
  );
  expect(locationObj.hash).toBe("#lotes");

  // 3. Release detail hands off latest failed release to #modal, keeps .modal-footer below release-notes, and preserves #releases
  locationObj.hash = "#releases";
  const latestFailed = {
    ...baseData.releases[0],
    pr: 188,
    main: "a".repeat(40),
    sha: "b".repeat(40),
  };
  api.getData().releases = [latestFailed];
  nextFetch = async () => Response.json({ commits: [], files: [] });
  api.releaseDetail(latestFailed);
  expect(detailDialog.open).toBeTrue();
  // No inline /dashboard/release form inside #detail; .modal-footer must come after div.release-notes
  expect(
    walk(detailContent).find((n) => n.tagName === "FORM" && n.action === "/dashboard/release"),
  ).toBeUndefined();
  const bodyIdx = detailContent.children.findIndex((n: any) => n.className === "dialog-body");
  const footerIdx = detailContent.children.findIndex((n: any) => n.className === "modal-footer");
  expect(bodyIdx).toBeGreaterThan(-1);
  const notesIdx = detailContent.children[bodyIdx].children.findIndex(
    (n: any) => n.className === "release-notes",
  );
  expect(notesIdx).toBeGreaterThan(-1);
  expect(footerIdx).toBe(detailContent.children.length - 1);
  expect(footerIdx).toBeGreaterThan(bodyIdx);
  const retryHandoffBtn = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…",
  );
  expect(retryHandoffBtn).toBeTruthy();
  expect(retryHandoffBtn.disabled).toBeFalse();
  expect(textOf(detailContent.children[footerIdx])).toContain(
    "Reanuda la solicitud y verifica el PR y sus checks antes de publicar.",
  );

  // Clicking Reintentar release… closes #detail, preselects repo in #modal with retry version & copy, and focuses #target
  modalFocusedTarget = false;
  retryHandoffBtn.onclick();
  expect(detailDialog.open).toBeFalse();
  expect(modalDialog.open).toBeTrue();
  expect(modalTarget.value).toBe(repo);
  expect(modalConfirm.value).toBe(repo);
  expect(modalTitle.textContent).toBe("Reintentar release");
  expect(modalLead.textContent).toBe(
    "Reanuda la solicitud y verifica el PR y sus checks antes de publicar.",
  );
  expect(modalSubmit.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toBe(
    "Reintentar " + latestFailed.version + " · Publicar en producción · " + repo,
  );
  expect(modalSubmit.disabled).toBeFalse();
  expect(modalFocusedTarget).toBeTrue();

  // 3a. Release blocked (409) keeps #modal open, sends retry version, and preserves #releases
  nextFetch = async () =>
    Response.json(
      {
        result: "blocked",
        error: "El proyecto está en pausa. Reanudalo para crear una release.",
        snapshot: { ...baseData, csrf: "csrf-3", stopped: [repo] },
      },
      { status: 409 },
    );
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests[requests.length - 1].url).toBe("/dashboard/release");
  expect(requests[requests.length - 1].body.get("retry")).toBe(latestFailed.version);
  expect(modalDialog.open).toBeTrue();
  expect(modalSubmit.disabled).toBeTrue();
  expect(locationObj.hash).toBe("#releases");

  // 3b. Release queued (200) sends retry version, closes #modal, clears retry state, and keeps #releases
  nextFetch = async () =>
    Response.json({
      result: "queued",
      snapshot: { ...baseData, csrf: "csrf-3" },
    });
  let relPrevented = false;
  api.getData().stopped = [];
  api.releaseDetail(latestFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(detailDialog.open).toBeFalse();
  expect(modalDialog.open).toBeTrue();
  modalForm.onsubmit({
    currentTarget: modalForm,
    preventDefault() {
      relPrevented = true;
    },
    submitter: modalSubmit,
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(relPrevented).toBeTrue();
  expect(requests[requests.length - 1].url).toBe("/dashboard/release");
  expect(requests[requests.length - 1].body.get("retry")).toBe(latestFailed.version);
  expect(modalDialog.open).toBeFalse();
  expect(document.getElementById("notice").firstElementChild.textContent).toContain(
    "Release en cola",
  );
  expect(locationObj.hash).toBe("#releases");

  // 3b-ii. Merge retry preserves version and uses production-verification copy
  const latestMergedFailed = {
    ...latestFailed,
    version: "v1.0.1-merged",
    merge: "c".repeat(40),
  };
  api.getData().releases = [latestMergedFailed];
  nextFetch = async () => Response.json({ commits: [], files: [] });
  api.releaseDetail(latestMergedFailed);
  const mergeRetryBtn = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Verificar producción…",
  );
  expect(mergeRetryBtn).toBeTruthy();
  expect(textOf(detailContent.children[detailContent.children.length - 1])).toContain(
    "Solo comprueba la publicación del commit integrado.",
  );
  mergeRetryBtn.onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalTitle.textContent).toBe("Verificar producción");
  expect(modalLead.textContent).toBe("Solo comprueba la publicación del commit integrado.");
  expect(modalSubmit.textContent).toBe("Verificar producción");
  expect(modalWarning.textContent).toBe(
    "Verificar producción · " + repo + " (" + latestMergedFailed.version + ")",
  );
  nextFetch = async () =>
    Response.json({ result: "queued", snapshot: { ...baseData, csrf: "csrf-3" } });
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests[requests.length - 1].url).toBe("/dashboard/release");
  expect(requests[requests.length - 1].body.get("retry")).toBe(latestMergedFailed.version);
  expect(modalDialog.open).toBeFalse();

  // 3b-iii. onlyPR retry preserves version and uses verify-without-publishing copy
  const latestOnlyPrFailed = {
    ...latestFailed,
    version: "v1.0.2-onlypr",
    onlyPR: true,
  };
  api.getData().releases = [latestOnlyPrFailed];
  nextFetch = async () => Response.json({ commits: [], files: [] });
  api.releaseDetail(latestOnlyPrFailed);
  const onlyPrRetryBtn = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…",
  );
  expect(onlyPrRetryBtn).toBeTruthy();
  expect(textOf(detailContent.children[detailContent.children.length - 1])).toContain(
    "Actualiza el PR y comprueba el CI sin publicar.",
  );
  onlyPrRetryBtn.onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar verificación");
  expect(modalLead.textContent).toBe("Actualiza el PR y comprueba el CI sin publicar.");
  expect(modalSubmit.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toBe(
    "Verificar sin publicar · " + repo + " (" + latestOnlyPrFailed.version + ")",
  );
  nextFetch = async () =>
    Response.json({ result: "queued", snapshot: { ...baseData, csrf: "csrf-3" } });
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests[requests.length - 1].url).toBe("/dashboard/release");
  expect(requests[requests.length - 1].body.get("retry")).toBe(latestOnlyPrFailed.version);
  expect(modalDialog.open).toBeFalse();

  // 3b-iv. Changing project, closing #modal, or opening #new clears retry so manual releases never send retry
  const otherRepo = "franprince/other-app";
  api.getData().publish = [repo, otherRepo];
  api.getData().releases = [latestOnlyPrFailed];
  nextFetch = async () => Response.json({ commits: [], files: [] });
  api.releaseDetail(latestOnlyPrFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  // Changing target project clears retry and restores manual copy
  modalTarget.value = otherRepo;
  modalTarget.onchange();
  expect(modalTitle.textContent).toBe("Crear release manual");
  expect(modalLead.textContent).toBe(
    "Si hay cambios, Stitch creará una rama desde develop. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción.",
  );
  expect(modalSubmit.textContent).toBe("Encolar release");
  expect(modalWarning.textContent).toBe("Publicar en producción · " + otherRepo);
  nextFetch = async () =>
    Response.json({ result: "queued", snapshot: { ...baseData, csrf: "csrf-3" } });
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests[requests.length - 1].url).toBe("/dashboard/release");
  expect(requests[requests.length - 1].body.get("repo")).toBe(otherRepo);
  expect(requests[requests.length - 1].body.has("retry")).toBeFalse();
  expect(modalDialog.open).toBeFalse();

  // Closing via cancel clears retry; opening manual release via #new omits retry
  api.getData().publish = [repo];
  api.getData().releases = [latestFailed];
  nextFetch = async () => Response.json({ commits: [], files: [] });
  api.releaseDetail(latestFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  modalCancel.onclick();
  expect(modalDialog.open).toBeFalse();
  expect(modalTitle.textContent).toBe("Crear release manual");
  expect(modalLead.textContent).toBe(
    "Si hay cambios, Stitch creará una rama desde develop. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción.",
  );
  expect(modalSubmit.textContent).toBe("Encolar release");

  document.getElementById("new").onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalTitle.textContent).toBe("Crear release manual");
  expect(modalSubmit.textContent).toBe("Encolar release");
  expect(modalWarning.textContent).toBe("Publicar en producción · " + repo);
  nextFetch = async () =>
    Response.json({ result: "queued", snapshot: { ...baseData, csrf: "csrf-3" } });
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests[requests.length - 1].url).toBe("/dashboard/release");
  expect(requests[requests.length - 1].body.get("repo")).toBe(repo);
  expect(requests[requests.length - 1].body.has("retry")).toBeFalse();
  expect(modalDialog.open).toBeFalse();

  // 3c. Disabled guards on latest failed release (!publishEnabled, paused, busy)
  api.getData().publish = [];
  api.releaseDetail(latestFailed);
  const disabledUnpub = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…",
  );
  expect(disabledUnpub.disabled).toBeTrue();
  expect(disabledUnpub.title).toBe("Releases no habilitadas");
  expect(textOf(detailContent.children[detailContent.children.length - 1])).toContain(
    "Las releases no están habilitadas para este proyecto.",
  );

  api.getData().publish = [repo];
  api.getData().stopped = [repo];
  api.releaseDetail(latestFailed);
  const disabledPaused = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…",
  );
  expect(disabledPaused.disabled).toBeTrue();
  expect(disabledPaused.title).toBe("Proyecto en pausa");
  expect(textOf(detailContent.children[detailContent.children.length - 1])).toContain(
    "El proyecto está en pausa. Reanudalo para reintentar la release.",
  );
  api.getData().stopped = [];

  // 3d. Superseded failed/blocked release renders read-only footer with Ver última release below release-notes
  const newerDone = {
    repo,
    version: "v1.1.0",
    start: latestFailed.start + 60_000,
    state: "done",
    message: "Deployed",
  };
  const olderBlocked = {
    repo,
    version: "v0.9.0",
    start: latestFailed.start - 60_000,
    state: "blocked",
    message: "Timeout",
  };
  api.getData().releases = [newerDone, latestFailed, olderBlocked];
  api.releaseDetail(latestFailed);
  expect(detailDialog.open).toBeTrue();
  expect(
    walk(detailContent).find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…"),
  ).toBeUndefined();
  const supBodyIdx = detailContent.children.findIndex((n: any) => n.className === "dialog-body");
  const supFooterIdx = detailContent.children.findIndex((n: any) => n.className === "modal-footer");
  expect(supBodyIdx).toBeGreaterThan(-1);
  const supNotesIdx = detailContent.children[supBodyIdx].children.findIndex(
    (n: any) => n.className === "release-notes",
  );
  expect(supNotesIdx).toBeGreaterThan(-1);
  expect(supFooterIdx).toBe(detailContent.children.length - 1);
  expect(supFooterIdx).toBeGreaterThan(supBodyIdx);
  const supFooter = detailContent.children[supFooterIdx];
  expect(textOf(supFooter)).toContain("Ya existe una release posterior (v1.1.0 · Desplegada).");
  const viewLatestBtn = walk(supFooter).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Ver última release",
  );
  expect(viewLatestBtn).toBeTruthy();

  // Clicking Ver última release updates #detail to show the latest release
  viewLatestBtn.onclick();
  expect(detailDialog.open).toBeTrue();
  expect(textOf(detailContent)).toContain("v1.1.0");
  expect(textOf(detailContent)).toContain("Desplegada");

  // Superseded blocked release also omits retry button and offers Ver última release
  api.releaseDetail(olderBlocked);
  expect(
    walk(detailContent).find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…"),
  ).toBeUndefined();
  expect(
    walk(detailContent).find((n) => n.tagName === "BUTTON" && textOf(n) === "Ver última release"),
  ).toBeTruthy();

  // 3e. Missing latest release reference for repo does not enable retry
  for (const releasesSnapshot of [[], [{ ...newerDone, repo: "other-repo" }]]) {
    api.getData().releases = releasesSnapshot;
    api.releaseDetail(latestFailed);
    expect(detailDialog.open).toBeTrue();
    expect(
      walk(detailContent).find(
        (n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…",
      ),
    ).toBeUndefined();
    expect(
      walk(detailContent).find((n) => n.tagName === "BUTTON" && textOf(n) === "Ver última release"),
    ).toBeUndefined();
    const unrefBodyIdx = detailContent.children.findIndex(
      (n: any) => n.className === "dialog-body",
    );
    const unrefFooterIdx = detailContent.children.findIndex(
      (n: any) => n.className === "modal-footer",
    );
    expect(unrefBodyIdx).toBeGreaterThan(-1);
    const unrefNotesIdx = detailContent.children[unrefBodyIdx].children.findIndex(
      (n: any) => n.className === "release-notes",
    );
    expect(unrefNotesIdx).toBeGreaterThan(-1);
    expect(unrefFooterIdx).toBe(detailContent.children.length - 1);
    expect(unrefFooterIdx).toBeGreaterThan(unrefBodyIdx);
    const unrefFooter = detailContent.children[unrefFooterIdx];
    expect(
      walk(unrefFooter).find((n) => n.tagName === "BUTTON" && textOf(n) === "Cerrar"),
    ).toBeTruthy();
    expect(textOf(unrefFooter)).toContain(
      "No se puede confirmar si esta release es la última del proyecto.",
    );
  }

  // 3f. Updating releases with a newer release while #modal is open blocks retry without converting to manual release
  api.getData().publish = [repo];
  api.getData().stopped = [];
  api.getData().releases = [latestFailed];
  nextFetch = async () => Response.json({ commits: [], files: [] });
  api.releaseDetail(latestFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalSubmit.disabled).toBeFalse();
  expect(modalTitle.textContent).toBe("Reintentar release");
  expect(modalSubmit.textContent).toBe("Reintentar release");

  // Newer non-busy release arrives while #modal is open -> display() disables submit and keeps retry mode
  api.getData().releases = [newerDone, latestFailed];
  api.display();
  expect(modalDialog.open).toBeTrue();
  expect(modalSubmit.disabled).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar release");
  expect(modalSubmit.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toBe("Ya existe una release posterior (v1.1.0 · Desplegada).");
  const retryInputAfterNewer = walk(modalForm).find(
    (n) => n.tagName === "INPUT" && n.name === "retry",
  );
  expect(retryInputAfterNewer?.value).toBe(latestFailed.version);
  expect(retryInputAfterNewer?.disabled).toBeFalse();
  const requestsBeforeBlockedRetry = requests.length;
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests.length).toBe(requestsBeforeBlockedRetry);
  expect(modalDialog.open).toBeTrue();
  expect(modalSubmit.disabled).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar release");
  modalCancel.onclick();
  expect(modalDialog.open).toBeFalse();

  // Same version with newer start (even without display()) is blocked before submit without converting to manual release
  api.getData().releases = [latestFailed];
  api.releaseDetail(latestFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalSubmit.disabled).toBeFalse();
  const sameVersionNewerStart = {
    ...latestFailed,
    start: latestFailed.start + 60_000,
  };
  api.getData().releases = [sameVersionNewerStart, latestFailed];
  const requestsBeforeSameVersionNewerStart = requests.length;
  let blockedPrevented = false;
  modalForm.onsubmit({
    currentTarget: modalForm,
    preventDefault() {
      blockedPrevented = true;
    },
    submitter: modalSubmit,
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(blockedPrevented).toBeTrue();
  expect(requests.length).toBe(requestsBeforeSameVersionNewerStart);
  expect(modalDialog.open).toBeTrue();
  expect(modalSubmit.disabled).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar release");
  expect(modalSubmit.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toContain("Ya existe una release posterior");
  expect(walk(modalForm).find((n) => n.tagName === "INPUT" && n.name === "retry")?.value).toBe(
    latestFailed.version,
  );
  modalCancel.onclick();
  expect(modalDialog.open).toBeFalse();

  // Missing latest release reference while #modal is open also blocks retry without converting to manual release
  api.getData().releases = [latestFailed];
  api.releaseDetail(latestFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  api.getData().releases = [];
  api.display();
  expect(modalSubmit.disabled).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toContain(
    "No se puede confirmar si esta release es la última del proyecto.",
  );
  const requestsBeforeMissingLatest = requests.length;
  await api.submitMutation(modalForm, modalSubmit, "release");
  expect(requests.length).toBe(requestsBeforeMissingLatest);
  modalCancel.onclick();
  expect(modalDialog.open).toBeFalse();

  // 4. 401 on batch-recover redirects to /dashboard
  api.renderBatchDetail({ batch: eligibleBatch, recoveryNext: {} });
  const form401 = walk(detailContent).find(
    (n) => n.tagName === "FORM" && n.action === "/dashboard/batch-recover",
  );
  nextFetch = async () => Response.json({ error: "Sesión vencida." }, { status: 401 });
  await api.submitMutation(form401, null, "recover");
  expect(replaced).toEqual(["/dashboard"]);
});

function collectNodes(root: any, predicate: (node: any) => boolean): any[] {
  const found: any[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (predicate(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return found;
}

function collectText(node: any): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  return (node.textContent || "") + (node.children ?? []).map(collectText).join("");
}

test("compact and expanded maps and PR labels use the displayed reviewer's icon", () => {
  const { api, elements } = createPanelHarness(sampleSnapshot());
  for (const [, id] of symbols.matchAll(/<symbol id="(i-[^"]+)"/g)) elements.set(id, { id });
  const item = (model: string, pr = 1) => ({ pr, title: "Demo", files: 1, primary: { model } });
  const iconHref = (node: any) =>
    collectNodes(node, (n) => n.tagName === "USE")[0]?.getAttribute("href");
  for (const [model, expected] of [
    ["codex", "#i-codex"],
    ["opus", "#i-claude"],
    ["astra", "#i-openai"],
    ["mixed", "#i-layers"],
  ]) {
    const items = model === "mixed" ? [item("codex"), item("opus", 2)] : [item(model)];
    const batch = { id: "demo", repo, state: "awaiting", cloud: true, items };
    const [review] = collectNodes(api.batchMap(batch), (n) =>
      n.className.startsWith("map-node review"),
    );
    expect(iconHref(review)).toBe(expected);
    expect(iconHref(api.reviewNode(batch))).toBe(expected);
  }
  expect(iconHref(api.modelLabel(null, { codexReview: "RUNNING" }))).toBe("#i-codex");
  expect(iconHref(api.modelLabel({ review: { model: "opus", reasons: [] } }))).toBe("#i-claude");
});

test("batchDetail opens modal for both batch object and batch ID with titled, untitled, missing-sha, and stale items", async () => {
  const now = Date.now();
  const rows = [
    {
      repo,
      num: 101,
      sha: "aaaa1112222",
      title: "Add kanji practice filter",
      updated: new Date(now - 3600000).toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
      modified: false,
      rejected: false,
      integrated: false,
      draft: false,
      batchId: "batch-modal",
      batch: 201,
      preliminary: { level: "standard", reasons: [] },
    },
    {
      repo,
      num: 102,
      sha: "bbbb2223333",
      title: "",
      updated: new Date(now - 3600000).toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
      modified: false,
      rejected: false,
      integrated: false,
      draft: false,
      batchId: "batch-modal",
      batch: 201,
      preliminary: { level: "standard", reasons: [] },
    },
    {
      repo,
      num: 103,
      sha: "newsha999",
      title: "Updated PR title",
      updated: new Date(now - 3600000).toISOString(),
      state: "OPEN",
      base: "develop",
      reviewed: false,
      modified: false,
      rejected: false,
      integrated: false,
      draft: false,
      batchId: "batch-modal",
      batch: 201,
      preliminary: { level: "standard", reasons: [] },
    },
  ];
  const batches = [
    {
      id: "batch-modal",
      repo,
      state: "checking",
      attempt: 1,
      started: now - 3600000,
      pr: 201,
      verdict: "ok",
      review: { model: "sonnet", reasons: [], lines: 90, files: 5 },
      items: [
        {
          pr: 101,
          sha: "aaaa1112222",
          files: 2,
          classification: { level: "standard", reasons: [], lines: 40 },
        },
        {
          pr: 102,
          sha: "bbbb2223333",
          files: 1,
          classification: { level: "standard", reasons: [], lines: 20 },
        },
        {
          pr: 103,
          sha: "oldsha111",
          files: 1,
          classification: { level: "standard", reasons: [], lines: 20 },
        },
        {
          pr: 104,
          sha: "abc",
          files: 1,
          classification: { level: "standard", reasons: [], lines: 5 },
        },
        {
          pr: 105,
          sha: "",
          files: 1,
          classification: { level: "standard", reasons: [], lines: 5 },
        },
      ],
    },
  ];
  const snapshot = sampleSnapshot({ rows, batches });
  const h = createPanelHarness(snapshot);

  // Batch object entry point
  await h.api.batchDetail(snapshot.batches[0]);
  expect(h.elements.get("detail").open).toBeTrue();
  const mapButtons = collectNodes(
    h.elements.get("detail-content"),
    (n) => typeof n.className === "string" && n.className.includes("map-pr"),
  );
  expect(mapButtons).toHaveLength(5);
  expect(mapButtons[0].title).toBe("Add kanji practice filter");
  expect(mapButtons[1].title).toBe("bbbb222");
  expect(mapButtons[2].title).toBe("Versión anterior");
  expect(mapButtons[2].className).toContain("stale");
  expect(mapButtons[3].title).toBe("abc");
  expect(mapButtons[4].title).toBe("#105");
  // Clicking the missing-sha map item should not throw
  mapButtons[4].click();

  // Batch ID string entry point
  h.elements.get("detail").close();
  await h.api.batchDetail("batch-modal");
  expect(h.elements.get("detail").open).toBeTrue();
  const idButtons = collectNodes(
    h.elements.get("detail-content"),
    (n) => typeof n.className === "string" && n.className.includes("map-pr"),
  );
  expect(idButtons.map((b) => b.title)).toEqual([
    "Add kanji practice filter",
    "bbbb222",
    "Versión anterior",
    "abc",
    "#105",
  ]);
});

test("batchDetail falls back to local batch on fetch failure and isolates render errors", async () => {
  const snapshot = sampleSnapshot();

  // 1. Network/500 failure with batch object falls back to local batch summary
  const fallbackHarness = createPanelHarness(snapshot, {
    fetchImpl: async () => new Response("Internal Server Error", { status: 500 }),
  });
  await fallbackHarness.api.batchDetail(snapshot.batches[0]);
  expect(fallbackHarness.elements.get("detail").open).toBeTrue();
  const fallbackButtons = collectNodes(
    fallbackHarness.elements.get("detail-content"),
    (n) => typeof n.className === "string" && n.className.includes("map-pr"),
  );
  expect(fallbackButtons).toHaveLength(1);
  expect(fallbackButtons[0].title).toBe("Add kanji practice filter");

  // 2. Network/500 failure with batch ID string shows load error
  fallbackHarness.elements.get("detail").close();
  await fallbackHarness.api.batchDetail("batch-1");
  expect(fallbackHarness.elements.get("detail").open).toBeTrue();
  expect(collectText(fallbackHarness.elements.get("detail-content"))).toContain(
    "No se pudo cargar el detalle del lote.",
  );

  // 3. HTTP 200 with malformed payload isolates renderBatchDetail failure without re-invoking it
  const renderErrHarness = createPanelHarness(snapshot, {
    fetchImpl: async () => Response.json({ batch: { id: "batch-1", repo }, recoveryNext: {} }),
  });
  await renderErrHarness.api.batchDetail(snapshot.batches[0]);
  expect(renderErrHarness.elements.get("detail").open).toBeTrue();
  const renderErrText = collectText(renderErrHarness.elements.get("detail-content"));
  expect(renderErrText).toContain("No se pudo mostrar el detalle del lote.");
  expect(renderErrText).not.toContain("No se pudo cargar el detalle del lote.");

  // 4. Aborted/superseded request stays silent
  let resolveFirst!: (res: Response) => void;
  let calls = 0;
  const abortHarness = createPanelHarness(snapshot, {
    fetchImpl: async (_url, init) => {
      calls++;
      if (calls === 1) {
        return new Promise<Response>((resolve, reject) => {
          resolveFirst = resolve;
          init?.signal?.addEventListener?.("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Response.json(batchDetailData("batch-1", snapshot._allBatches, snapshot._allRows));
    },
  });
  const first = abortHarness.api.batchDetail("missing-batch");
  const second = abortHarness.api.batchDetail("batch-1");
  await second;
  resolveFirst(new Response("error", { status: 500 }));
  await first;
  expect(abortHarness.elements.get("detail").open).toBeTrue();
  expect(collectText(abortHarness.elements.get("detail-content"))).toContain(
    "Add kanji practice filter",
  );
});

test("dashboardPage renders #batch-capacity closed by default and places #unblock in .toolbar", () => {
  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("csrf-token"), "test-nonce");
  expect(html).toContain('<details id="batch-capacity" hidden>');
  expect(html).not.toContain('<details id="batch-capacity" open');
  const toolbarStart = html.indexOf('<div class="toolbar flex">');
  const processingStart = html.indexOf('<section id="processing"');
  const unblockPos = html.indexOf('id="unblock"');
  expect(toolbarStart).toBeGreaterThan(-1);
  expect(processingStart).toBeGreaterThan(toolbarStart);
  expect(unblockPos).toBeGreaterThan(toolbarStart);
  expect(unblockPos).toBeLessThan(processingStart);
});

test("Mapa de lotes hides #processing while keeping #unblock accessible, and Sin lote / #prs show in-place #processing pills", async () => {
  const now = Date.now();
  const base = sampleSnapshot();
  const repo = base._allRows[0].repo;
  const snapshot = sampleSnapshot({
    turns: [{ repo, status: "waiting", eligible: 1, reason: "#101 · Esperando turno." }],
    rows: [
      {
        ...base._allRows[0],
        num: 101,
        batchId: undefined,
        state: "OPEN",
        integrated: false,
        processing: { status: "eligible", reason: "Esperando turno." },
        resolution: undefined,
      },
      {
        ...base._allRows[0],
        num: 102,
        batchId: "batch-1",
        state: "OPEN",
        integrated: false,
        processing: { status: "blocked", reason: "Revisión bloqueada." },
        resolution: { status: "blocked", stopped: false, batch: "batch-1" },
      },
    ],
    batches: [
      {
        id: "batch-1",
        repo,
        state: "hold",
        attempt: 1,
        started: now - 3600000,
        items: [{ pr: 102, sha: base._allRows[0].sha, files: 1 }],
      },
    ],
  });

  const h = createPanelHarness(snapshot, { hash: "#resumen", manualTimers: true });
  expect(h.elements.get("processing").hidden).toBeTrue();
  expect(h.elements.get("batch-capacity").hidden).toBeTrue();
  expect(h.elements.get("turns").hidden).toBeTrue();
  expect(h.elements.get("wait-summary").hidden).toBeFalse();
  expect(h.elements.get("wait-summary").textContent).toContain("1 en espera");
  expect(h.elements.get("unblock").hidden).toBeFalse();
  expect(h.elements.get("unblock").lastElementChild.textContent).toBe(1);

  // Switch to Sin lote: #processing becomes visible, pills filter in place without changing hash.
  await h.elements.get("loose").onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.elements.get("processing").hidden).toBeFalse();
  expect(h.elements.get("batch-capacity").hidden).toBeTrue();
  expect(h.elements.get("wait-summary").hidden).toBeTrue();
  const loosePills = h.elements.get("processing-options").children;
  const eligiblePill = loosePills.find((b: any) => b.dataset.status === "eligible");
  expect(eligiblePill.getAttribute("aria-pressed")).toBe("false");
  eligiblePill.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.location.hash).toBe("#resumen");
  expect(eligiblePill.getAttribute("aria-pressed")).toBe("true");

  // Switch to Pull requests (#prs): #processing visible with in-place toggle pills.
  h.location.hash = "#prs";
  await h.window.onhashchange();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.elements.get("processing").hidden).toBeFalse();
  const blockedPill = h.elements
    .get("processing-options")
    .children.find((b: any) => b.dataset.status === "blocked");
  expect(blockedPill.getAttribute("aria-pressed")).toBe("false");
  blockedPill.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.location.hash).toBe("#prs");
  expect(blockedPill.getAttribute("aria-pressed")).toBe("true");
});

test("Sin lote shows En curso pill when active loose PRs exist or active filter is selected", async () => {
  const base = sampleSnapshot();
  const activeSnapshot = sampleSnapshot({
    rows: [
      {
        ...base._allRows[0],
        num: 201,
        batchId: undefined,
        state: "OPEN",
        integrated: false,
        processing: { status: "eligible", reason: "Esperando turno." },
        resolution: undefined,
      },
      {
        ...base._allRows[0],
        num: 202,
        batchId: undefined,
        state: "OPEN",
        integrated: false,
        processing: { status: "active", reason: "Aplicando corrección de conflictos." },
        resolution: undefined,
      },
    ],
    batches: [],
  });

  // 1. active count > 0: En curso pill is visible, counts match Todos, and clicking filters in place.
  const hActive = createPanelHarness(activeSnapshot, { hash: "#resumen", manualTimers: true });
  await hActive.elements.get("loose").onclick();
  await new Promise((r) => setTimeout(r, 0));
  const activePills = hActive.elements.get("processing-options").children;
  const pillByStatus = (pills: any[], status: string) =>
    pills.find((b: any) => b.dataset.status === status);
  const allPill = pillByStatus(activePills, "");
  const eligiblePill = pillByStatus(activePills, "eligible");
  const activePill = pillByStatus(activePills, "active");
  const closedPill = pillByStatus(activePills, "closed");
  expect(allPill.lastElementChild.textContent).toBe(2);
  expect(eligiblePill.lastElementChild.textContent).toBe(1);
  expect(activePill.hidden).toBeFalse();
  expect(activePill.lastElementChild.textContent).toBe(1);
  expect(closedPill.hidden).toBeTrue();
  const visibleSum = activePills
    .filter((b: any) => b.dataset.status && !b.hidden)
    .reduce((sum: number, b: any) => sum + Number(b.lastElementChild.textContent), 0);
  expect(visibleSum).toBe(Number(allPill.lastElementChild.textContent));

  activePill.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(hActive.location.hash).toBe("#resumen");
  expect(activePill.getAttribute("aria-pressed")).toBe("true");
  const filteredText = collectText(hActive.elements.get("list"));
  expect(filteredText).toContain("#202");
  expect(filteredText).not.toContain("#201");

  // 2. active count === 0 with no active filter: En curso pill is hidden.
  const zeroActiveSnapshot = sampleSnapshot({
    rows: [
      {
        ...base._allRows[0],
        num: 203,
        batchId: undefined,
        state: "OPEN",
        integrated: false,
        processing: { status: "eligible", reason: "Esperando turno." },
        resolution: undefined,
      },
    ],
    batches: [],
  });
  const hZero = createPanelHarness(zeroActiveSnapshot, { hash: "#resumen", manualTimers: true });
  await hZero.elements.get("loose").onclick();
  await new Promise((r) => setTimeout(r, 0));
  const zeroPills = hZero.elements.get("processing-options").children;
  expect(pillByStatus(zeroPills, "active").hidden).toBeTrue();
  expect(pillByStatus(zeroPills, "closed").hidden).toBeTrue();

  // 3. processingFilter === "active" with 0 matches keeps En curso visible so users can clear it.
  const hDeepLink = createPanelHarness(zeroActiveSnapshot, {
    hash: "#resumen",
    search: "?loose=1&processing=active",
    manualTimers: true,
  });
  await new Promise((r) => setTimeout(r, 0));
  const deepLinkPills = hDeepLink.elements.get("processing-options").children;
  const deepLinkActivePill = pillByStatus(deepLinkPills, "active");
  expect(deepLinkActivePill.hidden).toBeFalse();
  expect(deepLinkActivePill.lastElementChild.textContent).toBe(0);
  expect(deepLinkActivePill.getAttribute("aria-pressed")).toBe("true");
  expect(pillByStatus(deepLinkPills, "closed").hidden).toBeTrue();

  // Clicking the active pill clears the filter and hides the zero-count pill.
  deepLinkActivePill.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(deepLinkActivePill.getAttribute("aria-pressed")).toBe("false");
  expect(deepLinkActivePill.hidden).toBeTrue();
});

test("JSON 401 and 403 responses include structured error codes while preserving HTML fallbacks", async () => {
  const { send, login } = setup();
  const acceptJson = { accept: "application/json" };

  // Invalid origin returns 403 JSON with code: invalid_origin
  const badOrigin = await send(
    "/worker",
    { action: "pause", revision: "0" },
    "https://evil.example",
    acceptJson,
  );
  expect(badOrigin.status).toBe(403);
  expect(await badOrigin.json()).toMatchObject({ code: "invalid_origin" });

  // Missing/expired session returns 401 JSON with code: session_expired
  const expired = await send("/worker", { action: "pause", revision: "0" }, origin, acceptJson);
  expect(expired.status).toBe(401);
  expect(await expired.json()).toEqual({
    error: "Sesión vencida.",
    code: "session_expired",
  });

  // Non-JSON missing session still returns 403 HTML errorPage fallback
  const htmlExpired = await send("/worker", { action: "pause", revision: "0" }, origin);
  expect(htmlExpired.status).toBe(403);
  expect(htmlExpired.headers.get("content-type")).toContain("text/html");
  expect(await htmlExpired.text()).toContain("Tu sesión venció");

  // Wrong CSRF returns 403 JSON with code: csrf_mismatch
  await login();
  const badCsrf = await send(
    "/worker",
    { action: "pause", revision: "0", csrf: "stale-token" },
    origin,
    acceptJson,
  );
  expect(badCsrf.status).toBe(403);
  expect(await badCsrf.json()).toMatchObject({ code: "csrf_mismatch" });
});

test("sendMutation always sends Accept: application/json and classifies outcomes", async () => {
  const source = uiText("panel.js");
  const slice = source.slice(
    source.indexOf("function updateCsrf("),
    source.indexOf("function mergeAction("),
  );
  const data = { csrf: "tok-0" };
  const headersSeen: Record<string, string>[] = [];
  let nextResponse: () => Response | Promise<Response> = () =>
    Response.json({ result: "ok", csrf: "tok-1" });

  const { sendMutation } = new Function(
    "data",
    "document",
    "location",
    "fetch",
    `${slice}
    return { sendMutation };`,
  )(
    data,
    { querySelectorAll: () => [] },
    { reload: () => {}, replace: () => {} },
    async (_url: string, init: { headers?: Record<string, string> }) => {
      headersSeen.push(init.headers ?? {});
      return nextResponse();
    },
  );

  expect(await sendMutation("/dashboard/resolve", { action: "observe" })).toMatchObject({
    outcome: "ok",
    status: 200,
    data: { result: "ok", csrf: "tok-1" },
  });
  expect(headersSeen[0].Accept).toBe("application/json");

  nextResponse = () => new Response("", { status: 409 });
  expect(
    await sendMutation("/dashboard/resolve", { action: "observe" }, { staleStatuses: [409] }),
  ).toMatchObject({ outcome: "stale", status: 409 });

  nextResponse = () =>
    Response.json({ result: "invalid", error: "Límites inválidos" }, { status: 400 });
  expect(
    await sendMutation("/dashboard/worker", { action: "save" }, { staleStatuses: [409] }),
  ).toMatchObject({
    outcome: "validation_error",
    status: 400,
    data: { result: "invalid", error: "Límites inválidos" },
  });
  expect(
    await sendMutation("/dashboard/resolve", { action: "observe" }, { staleStatuses: [400, 409] }),
  ).toMatchObject({ outcome: "stale", status: 400 });

  nextResponse = () =>
    Response.json({ error: "stale csrf", code: "csrf_mismatch" }, { status: 403 });
  expect(await sendMutation("/dashboard/worker", { action: "pause" })).toMatchObject({
    outcome: "csrf_mismatch",
    status: 403,
  });

  nextResponse = () =>
    Response.json({ error: "Sesión vencida.", code: "session_expired" }, { status: 401 });
  expect(await sendMutation("/dashboard/worker", { action: "pause" })).toMatchObject({
    outcome: "session_expired",
    status: 401,
  });

  nextResponse = () => Promise.reject(new Error("offline"));
  expect(await sendMutation("/dashboard/worker", { action: "pause" })).toMatchObject({
    outcome: "network_error",
    status: 0,
  });
});

test("resolutionDialog locks submit and consent controls after stale 409 and unconfirmed network timeouts while promoting Actualizar panel", async () => {
  const source = uiText("panel.js");
  const helpers = source.slice(
    source.indexOf("function updateCsrf("),
    source.indexOf("function mergeAction("),
  );
  const makeNode = (tag: string, className = "", text = "") => {
    const node: any = {
      tagName: tag.toUpperCase(),
      className,
      textContent: text,
      disabled: false,
      checked: false,
      hidden: false,
      isConnected: true,
      parentNode: null as any,
      children: [] as any[],
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        this.attrs.delete(k);
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((c: any) => c !== this);
          this.parentNode = null;
        }
      },
      append(...items: any[]) {
        for (const item of items) {
          if (typeof item === "string") this.textContent += item;
          else if (item) {
            item.parentNode = this;
            this.children.push(item);
          }
        }
      },
      replaceChildren(...items: any[]) {
        for (const child of this.children) {
          if (child && typeof child === "object") child.parentNode = null;
        }
        this.children = [];
        this.textContent = "";
        this.append(...items);
      },
      querySelectorAll(sel: string) {
        const tags = sel.split(",").map((s) => s.trim().toUpperCase());
        const out: any[] = [];
        const walk = (n: any) => {
          for (const c of n.children || []) {
            if (tags.includes(c.tagName)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  };
  let shownPanel: any = null;
  let detailClosed = 0;
  let nextResponse: () => Promise<Response> = async () => new Response("", { status: 409 });

  const { resolutionDialog } = new Function(
    "data",
    "document",
    "location",
    "fetch",
    "$",
    "el",
    "div",
    "span",
    "button",
    "link",
    "icon",
    "notice",
    "refresh",
    "showDetail",
    `${helpers}
    ${uiText("resolution.js")}
    return { resolutionDialog };`,
  )(
    { csrf: "tok-0" },
    { querySelectorAll: () => [] },
    { reload: () => {}, replace: () => {} },
    () => nextResponse(),
    () => ({
      open: true,
      close: () => {
        detailClosed++;
      },
    }),
    (tag: string, cls = "", ...kids: any[]) => {
      const n = makeNode(tag, cls);
      n.append(...kids);
      return n;
    },
    (cls = "", ...kids: any[]) => {
      const n = makeNode("div", cls);
      n.append(...kids);
      return n;
    },
    (cls = "", ...kids: any[]) => {
      const n = makeNode("span", cls);
      n.append(...kids);
      return n;
    },
    (cls: string, label: string, onclick: () => any, ...kids: any[]) => {
      const n = makeNode("button", cls);
      n.ariaLabel = label;
      n.onclick = onclick;
      n.append(...kids);
      return n;
    },
    () => makeNode("a"),
    () => makeNode("svg"),
    () => {},
    async () => {},
    (_title: string, panel: any) => {
      shownPanel = panel;
    },
  );

  const pr = {
    repo,
    num: 42,
    sha: "a".repeat(40),
    title: "Fix",
    resolution: { status: "blocked", batch: "b1", astra: "", stopped: false },
  };

  // 1. Consent-gated Astra dialog on stale (409): hides & disables submit, keeps consent disabled, renames Cancelar -> Cerrar, promotes Actualizar panel.
  resolutionDialog(pr, "astra");
  const controls = shownPanel.querySelectorAll("button,input");
  const consent = controls.find((c: any) => c.tagName === "INPUT");
  const cancel = controls.find((c: any) => c.ariaLabel === "Cancelar");
  const submit = controls.find((c: any) => c.ariaLabel === "Encolar con Astra");
  expect(submit.disabled).toBeTrue();
  expect(cancel.disabled).toBeFalse();
  consent.checked = true;
  consent.onchange();
  expect(submit.disabled).toBeFalse();

  await submit.onclick();
  expect(cancel.disabled).toBeFalse();
  expect(cancel.textContent).toBe("Cerrar");
  expect(consent.disabled).toBeTrue();
  expect(submit.disabled).toBeTrue();
  expect(submit.hidden).toBeTrue();
  const staleRefresh = shownPanel
    .querySelectorAll("button")
    .find((b: any) => b.textContent === "Actualizar panel");
  expect(staleRefresh).toBeDefined();
  expect(staleRefresh.className).toContain("primary");
  // Programmatic consent change cannot re-enable locked submit, and clicking Cerrar closes the dialog.
  consent.onchange();
  expect(submit.disabled).toBeTrue();
  cancel.onclick();
  expect(detailClosed).toBe(1);

  // 2. Network timeout on discard, reevaluate, resume, and astra locks submit and promotes Actualizar panel.
  nextResponse = () => Promise.reject(new Error("network"));
  for (const [label, targetPr, confirmMode] of [
    ["Cerrar PR en GitHub", pr, "discard"],
    [
      "Encolar reevaluación",
      { ...pr, resolution: { ...pr.resolution, status: "manual" } },
      undefined,
    ],
    ["Retomar", { ...pr, resolution: { ...pr.resolution, status: "observing" } }, undefined],
    ["Encolar con Astra", pr, "astra"],
  ] as const) {
    resolutionDialog(targetPr, confirmMode);
    const ctrls = shownPanel.querySelectorAll("button,input");
    const cbox = ctrls.find((c: any) => c.tagName === "INPUT");
    const cancelBtn = ctrls.find((c: any) => c.ariaLabel === "Cancelar");
    const submitBtn = ctrls.find((c: any) => c.ariaLabel === label);
    if (cbox) {
      cbox.checked = true;
      cbox.onchange();
    }
    await submitBtn.onclick();
    expect(cancelBtn.disabled).toBeFalse();
    expect(cancelBtn.textContent).toBe("Cerrar");
    expect(submitBtn.disabled).toBeTrue();
    expect(submitBtn.hidden).toBeTrue();
    if (cbox) expect(cbox.disabled).toBeTrue();
    const refreshBtn = shownPanel
      .querySelectorAll("button")
      .find((b: any) => b.textContent === "Actualizar panel");
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn.className).toContain("primary");
  }

  // 3. Option picker view disables all option triggers after stale 409 or network timeout.
  resolutionDialog(pr);
  const optionButtons = shownPanel
    .querySelectorAll("button")
    .filter((b: any) => b.className.includes("resolution-option"));
  expect(optionButtons).toHaveLength(3);
  const observeBtn = optionButtons.find((b: any) => b.ariaLabel === "Pasar a observación");
  await observeBtn.onclick();
  for (const btn of optionButtons) expect(btn.disabled).toBeTrue();
  const pickerClose = shownPanel
    .querySelectorAll("button")
    .find((b: any) => b.textContent === "Cerrar");
  const pickerRefresh = shownPanel
    .querySelectorAll("button")
    .find((b: any) => b.textContent === "Actualizar panel");
  expect(pickerClose.disabled).toBeFalse();
  expect(pickerRefresh).toBeDefined();
  expect(pickerRefresh.className).toContain("primary");
});

test("ciRetryButton restores label and enabled state and renders errors in a separate live region", async () => {
  const source = uiText("panel.js");
  const ciSlice = source.slice(
    source.indexOf("function ciRetryButton("),
    source.indexOf("function batchLink("),
  );
  const helpers = source.slice(
    source.indexOf("function updateCsrf("),
    source.indexOf("function mergeAction("),
  );
  const makeNode = (tag: string, className = "") => {
    const node: any = {
      tagName: tag.toUpperCase(),
      className,
      textContent: "",
      disabled: false,
      isConnected: true,
      children: [] as any[],
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      append(...items: any[]) {
        for (const item of items) {
          if (typeof item === "string") this.textContent += item;
          else if (item) this.children.push(item);
        }
      },
    };
    return node;
  };
  let nextResponse: () => Promise<Response> = async () => new Response("", { status: 409 });

  const { ciRetryButton } = new Function(
    "data",
    "document",
    "location",
    "fetch",
    "$",
    "el",
    "div",
    "span",
    "button",
    "icon",
    "notice",
    "refresh",
    `${helpers}
    ${ciSlice}
    return { ciRetryButton };`,
  )(
    { csrf: "tok-0" },
    { querySelectorAll: () => [] },
    { reload: () => {}, replace: () => {} },
    () => nextResponse(),
    () => ({ open: true, close: () => {} }),
    (tag: string, cls = "", ...kids: any[]) => {
      const n = makeNode(tag, cls);
      n.append(...kids);
      return n;
    },
    (cls = "", ...kids: any[]) => {
      const n = makeNode("div", cls);
      n.append(...kids);
      return n;
    },
    (cls = "", ...kids: any[]) => {
      const n = makeNode("span", cls);
      n.append(...kids);
      return n;
    },
    (cls: string, label: string, onclick: () => any, ...kids: any[]) => {
      const n = makeNode("button", cls);
      n.ariaLabel = label;
      n.onclick = onclick;
      n.append(...kids);
      return n;
    },
    () => makeNode("svg"),
    () => {},
    async () => {},
  );

  const container = ciRetryButton({ id: "b1", pr: 7, retryHead: "a".repeat(40) });
  const sendBtn = container.children[0];
  const labelNode = sendBtn.children[1];
  const alertEl = container.children[1];
  expect(alertEl.attrs.get("role")).toBe("status");
  expect(labelNode.textContent).toBe("Reintentar CI");

  // 1. Stale (409)
  await sendBtn.onclick();
  expect(sendBtn.disabled).toBeFalse();
  expect(labelNode.textContent).toBe("Reintentar CI");
  expect(alertEl.textContent).toContain("El lote cambió");

  // 2. Refused
  nextResponse = async () => Response.json({ result: "refused", csrf: "tok-1" });
  await sendBtn.onclick();
  expect(sendBtn.disabled).toBeFalse();
  expect(labelNode.textContent).toBe("Reintentar CI");
  expect(alertEl.textContent).toContain("GitHub rechazó el pedido");

  // 3. Network error (catch)
  nextResponse = () => Promise.reject(new Error("timeout"));
  await sendBtn.onclick();
  expect(sendBtn.disabled).toBeFalse();
  expect(labelNode.textContent).toBe("Reintentar CI");
  expect(alertEl.textContent).toContain("Sin confirmación");
});

test("submitMutation recovers from 403 csrf_mismatch on /dashboard/worker and /dashboard/release via /dashboard/data", async () => {
  const source = uiText("panel.js");
  const helpers = source.slice(
    source.indexOf("function updateCsrf("),
    source.indexOf("function mergeAction("),
  );
  const submitSlice = source.slice(
    source.indexOf("function workerFeedback("),
    source.indexOf("let lastPayload ="),
  );
  const csrfInputs = [{ value: "stale-csrf" }];
  const notices: { message: string; bad: boolean }[] = [];
  const warningEl = { textContent: "" };
  const modalEl = { open: true, close: () => (modalEl.open = false) };
  const detailEl = { open: true };
  let healthFeedback: any = null;
  let restoredRepo = "";
  let freshCsrf = "fresh-csrf-1";
  const postedCsrfs: string[] = [];

  const env = new Function(
    "data",
    "document",
    "location",
    "fetch",
    "FormData",
    "$",
    "notice",
    "display",
    "healthDetail",
    "restoreReleaseTarget",
    "loopPanel",
    `
    let lastPayload = JSON.stringify(data);
    let pendingRefresh = false;
    let detailDialog = 0;
    ${helpers}
    ${submitSlice}
    return { submitMutation, getData: () => data };
    `,
  )(
    { csrf: "stale-csrf", quota: { revision: 0, paused: false } },
    { querySelectorAll: () => csrfInputs },
    { replace: () => {}, reload: () => {} },
    async (url: string, init?: { method?: string; body?: URLSearchParams }) => {
      if (url === "/dashboard/data") {
        return Response.json({ csrf: freshCsrf, quota: { revision: 0, paused: false } });
      }
      const sent = init?.body?.get("csrf") ?? "";
      postedCsrfs.push(sent);
      if (sent !== freshCsrf) {
        return Response.json(
          { error: "La sesión cambió.", code: "csrf_mismatch" },
          { status: 403 },
        );
      }
      if (url === "/dashboard/worker") {
        return Response.json({
          result: "save",
          snapshot: { csrf: freshCsrf, quota: { revision: 1, paused: false } },
        });
      }
      return Response.json({
        result: "queued",
        snapshot: { csrf: freshCsrf, quota: { revision: 1, paused: false } },
      });
    },
    class FakeFormData {
      private entries: [string, string][];
      constructor(form: { fields: () => [string, string][] }) {
        this.entries = form.fields();
      }
      [Symbol.iterator]() {
        return this.entries[Symbol.iterator]();
      }
    },
    (id: string) => (id === "modal" ? modalEl : id === "detail" ? detailEl : warningEl),
    (message: string, bad = false) => notices.push({ message, bad }),
    () => {},
    ({ feedback }: { feedback: { message: string; bad: boolean } }) => {
      healthFeedback = feedback;
    },
    (r: string) => {
      restoredRepo = r;
    },
    { invalidate: () => {} },
  );

  // 1. /dashboard/worker hits 403 csrf_mismatch -> fetches /dashboard/data -> updates data.csrf -> next submit succeeds
  const workerBtn = { disabled: false };
  const workerForm = {
    dataset: {} as Record<string, string>,
    isConnected: true,
    getAttribute: () => "/dashboard/worker",
    querySelectorAll: () => [workerBtn],
    fields: (): [string, string][] => [
      ["action", "save"],
      ["revision", "0"],
      ["csrf", csrfInputs[0].value],
    ],
  };
  await env.submitMutation(workerForm, workerBtn, "worker");
  expect(env.getData().csrf).toBe("fresh-csrf-1");
  expect(csrfInputs[0].value).toBe("fresh-csrf-1");
  expect(workerBtn.disabled).toBeFalse();
  expect(healthFeedback?.bad).toBeTrue();

  await env.submitMutation(workerForm, workerBtn, "worker");
  expect(postedCsrfs).toEqual(["stale-csrf", "fresh-csrf-1"]);
  expect(env.getData().quota.revision).toBe(1);

  // 2. /dashboard/release hits 403 csrf_mismatch -> fetches /dashboard/data -> updates data.csrf -> next submit succeeds
  freshCsrf = "fresh-csrf-2";
  const releaseBtn = { disabled: false };
  const releaseForm = {
    dataset: {} as Record<string, string>,
    isConnected: true,
    getAttribute: () => "/dashboard/release",
    querySelectorAll: () => [releaseBtn],
    fields: (): [string, string][] => [
      ["repo", repo],
      ["confirm", repo],
      ["csrf", csrfInputs[0].value],
    ],
  };
  await env.submitMutation(releaseForm, releaseBtn, "release");
  expect(env.getData().csrf).toBe("fresh-csrf-2");
  expect(csrfInputs[0].value).toBe("fresh-csrf-2");
  expect(restoredRepo).toBe(repo);
  expect(warningEl.textContent).toContain("La sesión se actualizó");

  await env.submitMutation(releaseForm, releaseBtn, "release");
  expect(postedCsrfs).toEqual(["stale-csrf", "fresh-csrf-1", "fresh-csrf-1", "fresh-csrf-2"]);
  expect(modalEl.open).toBeFalse();
  expect(notices.at(-1)?.bad).toBeFalse();
});

test("Loops #stamp filters paused repos, shows paused count and Loops en pausa, and excludes paused errors from .stale-sync", async () => {
  const now = Date.now();
  const snapshot = sampleSnapshot({ loopRepos: [repo, "spoty-stats"] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: now - 60_000,
        ready: true,
        paused: false,
        githubAt: now - 60_000,
        githubStale: false,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: [],
      },
      {
        repo: "spoty-stats",
        at: 0,
        ready: false,
        paused: true,
        error: "No se pudo actualizar Stitch.",
        githubAt: 0,
        githubStale: true,
        githubError: "HTTP 502",
        tasks: [],
        goals: [],
        solutions: [],
      },
    ],
  };
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);

  // Mixed active + paused since startup (at: 0): shows active timestamp and paused count, never "Esperando sincronización".
  expect(get("stamp").textContent).toContain("Stitch actualizado");
  expect(get("stamp").textContent).toContain("1 en pausa");
  expect(get("stamp").textContent).not.toContain("Esperando sincronización");
  expect(get("refresh").classList.contains("stale-sync")).toBeFalse();

  // Selecting only the paused repo shows "Loops en pausa" without .stale-sync.
  get("repo").value = "spoty-stats";
  get("repo").onchange();
  expect(get("stamp").textContent).toBe("Loops en pausa");
  expect(get("refresh").classList.contains("stale-sync")).toBeFalse();

  // All selected repos paused shows "Loops en pausa" and never highlights #refresh as stale.
  get("repo").value = "";
  board.projects[0].paused = true;
  board.projects[0].ready = false;
  board.projects[0].error = "Error previo";
  await h.api.refresh();
  expect(get("stamp").textContent).toBe("Loops en pausa");
  expect(get("refresh").classList.contains("stale-sync")).toBeFalse();
});

test("POST /dashboard/loops action=sync enforces auth/Origin/CSRF, gates cooldown, coalesces in-flight syncs, and wakes asynchronously", async () => {
  const { panel, send, login } = setup();
  let resolveRead: (() => void) | undefined;
  let readCalls = 0;
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo],
    {
      read: async () => {
        readCalls++;
        if (resolveRead) {
          await new Promise<void>((resolve) => {
            const prev = resolveRead;
            resolveRead = () => {
              prev?.();
              resolve();
            };
          });
        }
        return {
          workspace: "w",
          goals: [{ id: "g", title: "goal" }],
          solutions: [],
          tasks: [],
        };
      },
      check: async () => true,
      start: async () => {
        throw Error("Must not start from sync");
      },
    },
    (r) => panel.worker.controls.stopped(r),
    panel.metrics,
  );
  await panel.loops.tick();
  expect(readCalls).toBe(1);

  let wakes = 0;
  panel.loops.wake = () => {
    wakes++;
  };

  // Unauthenticated POST rejected.
  expect((await send("/loops", { action: "sync", csrf: "none" })).status).toBe(403);
  expect(wakes).toBe(0);

  await login();
  const snap = await (await send("/data")).json();

  // Passive GET /dashboard/loops does not wake sync.
  expect((await send("/loops")).status).toBe(200);
  expect(wakes).toBe(0);

  // Bad Origin and bad CSRF rejected without waking.
  expect(
    (await send("/loops", { action: "sync", csrf: snap.csrf }, "https://elsewhere.example")).status,
  ).toBe(403);
  expect((await send("/loops", { action: "sync", csrf: "wrong-csrf" })).status).toBe(403);
  expect(wakes).toBe(0);

  let finishGitHub!: () => void;
  panel.loops.refreshGitHub = () =>
    new Promise<void>((resolve) => {
      finishGitHub = resolve;
    });
  // Valid manual sync wakes once and returns immediate snapshot + syncing status + rotated CSRF.
  const firstRes = await send("/loops", { action: "sync", csrf: snap.csrf });
  expect(firstRes.status).toBe(200);
  const first = await firstRes.json();
  expect(first.result).toBe("syncing");
  expect(first.status).toBe("syncing");
  expect(first.cooldownMs).toBe(0);
  expect(first.board.projects[0].repo).toBe(repo);
  expect(first.board.githubSyncing).toBeTrue();
  finishGitHub();
  await Bun.sleep(0);
  expect(panel.loops.view().githubSyncing).toBeFalse();
  expect(first.csrf).not.toBe(snap.csrf);
  expect(wakes).toBe(1);

  // Immediate repeat within cooldown returns cooldown without waking again.
  const secondRes = await send("/loops", { action: "sync", csrf: first.csrf });
  expect(secondRes.status).toBe(200);
  const second = await secondRes.json();
  expect(second.result).toBe("cooldown");
  expect(second.status).toBe("cooldown");
  expect(second.cooldownMs).toBeGreaterThan(0);
  expect(second.cooldownMs).toBeLessThanOrEqual(LOOP_SYNC_COOLDOWN_MS);
  expect(second.board.projects[0].repo).toBe(repo);
  expect(wakes).toBe(1);

  // Direct requestSync() cooldown window and in-flight coalescing.
  const t0 = Date.now() + LOOP_SYNC_COOLDOWN_MS + 1000;
  expect(panel.loops.requestSync(t0)).toBe("syncing");
  expect(wakes).toBe(2);
  expect(panel.loops.syncCooldownRemainingMs(t0)).toBe(LOOP_SYNC_COOLDOWN_MS);
  expect(panel.loops.syncCooldownRemainingMs(t0 + LOOP_SYNC_COOLDOWN_MS - 1)).toBe(1);
  expect(panel.loops.syncCooldownRemainingMs(t0 + LOOP_SYNC_COOLDOWN_MS)).toBe(0);
  expect(panel.loops.requestSync(t0 + LOOP_SYNC_COOLDOWN_MS - 1)).toBe("cooldown");
  expect(wakes).toBe(2);

  // Coalesce while tick() is already running: does not call wake(), returns syncing, then cooldown.
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  resolveRead = () => {};
  const coalescedLoops = new Loops(
    panel.worker.q.db,
    [repo],
    {
      read: async () => {
        await blocked;
        return { workspace: "w", goals: [], solutions: [], tasks: [] };
      },
      check: async () => true,
      start: async () => {
        throw Error("unused");
      },
    },
    () => false,
    panel.metrics,
  );
  let coalescedWakes = 0;
  coalescedLoops.wake = () => {
    coalescedWakes++;
  };
  const inFlight = coalescedLoops.tick();
  expect(coalescedLoops.view().syncCycle).toBe(0);
  expect(coalescedLoops.requestSync(100_000)).toBe("syncing");
  expect(coalescedWakes).toBe(0);
  expect(coalescedLoops.requestSync(105_000)).toBe("cooldown");
  expect(coalescedWakes).toBe(0);
  release();
  await inFlight;
  expect(coalescedLoops.view().syncCycle).toBe(1);
});

test("Clicking #refresh on #loops completes polling via syncCycle when joining an in-flight cycle", async () => {
  const tOld = Date.now() - 120_000;
  const tRepoAFresh = Date.now() - 1_000;
  const snapshot = sampleSnapshot({ loopRepos: [repo, ownRepo], csrf: "csrf-join-1" });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    syncCycle: 3,
    projects: [
      {
        repo,
        at: tRepoAFresh,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g1", title: "Foco A" }],
        solutions: [],
      },
      {
        repo: ownRepo,
        at: tOld,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g2", title: "Foco B" }],
        solutions: [],
      },
    ],
  };
  let csrfSeq = 1;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/dashboard/loops" && method === "POST") {
        csrfSeq++;
        return Response.json({
          result: "syncing",
          status: "syncing",
          board: structuredClone(board),
          csrf: "csrf-join-" + csrfSeq,
        });
      }
      if (url === "/dashboard/loops") return Response.json(structuredClone(board));
      return Response.json({ ...snapshot, csrf: "csrf-join-" + csrfSeq });
    },
  });
  const get = (id: string) => h.elements.get(id);

  await h.api.refresh();
  h.timers.clear();
  // Manual refresh joins an already-running cycle where `repo` already finished its read
  // (its `at` is already at its final value) while `ownRepo` is still loading.
  await get("refresh").onclick();
  expect(get("stamp").textContent).toBe("Sincronizando Stitch…");

  // While the joined cycle is still running (syncCycle unchanged, ownRepo still at tOld),
  // polling continues.
  const firstPoll = [...h.timers.values()].find((entry) => entry.ms === 4000);
  expect(firstPoll).toBeDefined();
  h.timers.clear();
  firstPoll!.fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(get("stamp").textContent).toBe("Sincronizando Stitch…");

  // Once `ownRepo` finishes and the joined cycle completes (syncCycle increments),
  // polling stops even though `repo`'s timestamp did not advance again.
  board.projects[1].at = Date.now();
  board.syncCycle = 4;
  const secondPoll = [...h.timers.values()].find((entry) => entry.ms === 4000);
  expect(secondPoll).toBeDefined();
  h.timers.clear();
  secondPoll!.fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(get("stamp").textContent).toContain("Stitch actualizado");
  expect([...h.timers.values()].some((entry) => entry.ms === 4000)).toBeFalse();
});

test("Clicking #refresh on #loops sends POST action=sync and polls GET /dashboard/loops while passive refreshes stay on GET", async () => {
  const t0 = Date.now() - 120_000;
  const snapshot = sampleSnapshot({ loopRepos: [repo], csrf: "csrf-token-1" });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: t0,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: [],
      },
    ],
  };
  const calls: { method: string; url: string; body?: string }[] = [];
  let nextSyncResult: "syncing" | "cooldown" = "syncing";
  let csrfSeq = 1;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? String(init.body) : undefined;
      calls.push({ method, url, body });
      if (url === "/dashboard/loops" && method === "POST") {
        csrfSeq++;
        return Response.json({
          result: nextSyncResult,
          status: nextSyncResult,
          board: structuredClone(board),
          csrf: "csrf-token-" + csrfSeq,
        });
      }
      if (url === "/dashboard/loops") return Response.json(structuredClone(board));
      return Response.json({ ...snapshot, csrf: "csrf-token-" + csrfSeq });
    },
  });
  const get = (id: string) => h.elements.get(id);

  // Passive refresh and visibilitychange only call GET /dashboard/loops.
  await h.api.refresh();
  for (const fn of h.docListeners.get("visibilitychange") ?? []) fn({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls.filter((c) => c.url === "/dashboard/loops" && c.method === "POST")).toHaveLength(0);
  expect(
    calls.filter((c) => c.url === "/dashboard/loops" && c.method === "GET").length,
  ).toBeGreaterThan(0);

  // Manual click on #refresh sends POST /dashboard/loops with action=sync and current CSRF.
  h.timers.clear();
  await get("refresh").onclick();
  const postCalls = calls.filter((c) => c.url === "/dashboard/loops" && c.method === "POST");
  expect(postCalls).toHaveLength(1);
  const sent = new URLSearchParams(postCalls[0].body);
  expect(sent.get("action")).toBe("sync");
  expect(sent.get("csrf")).toBe("csrf-token-1");
  expect(get("stamp").textContent).toBe("Sincronizando Stitch…");

  // 4-second poll timer is scheduled; advancing board.at completes sync polling via GET.
  const pollEntry = [...h.timers.values()].find((entry) => entry.ms === 4000);
  expect(pollEntry).toBeDefined();
  board.projects[0].at = Date.now();
  h.timers.clear();
  pollEntry!.fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls.filter((c) => c.url === "/dashboard/loops" && c.method === "POST")).toHaveLength(1);
  expect(get("stamp").textContent).toContain("Stitch actualizado");
  expect([...h.timers.values()].some((entry) => entry.ms === 4000)).toBeFalse();

  // Subsequent click during cooldown sends rotated CSRF, shows neutral info feedback, and avoids extra sync polling.
  nextSyncResult = "cooldown";
  h.timers.clear();
  await get("refresh").onclick();
  const allPosts = calls.filter((c) => c.url === "/dashboard/loops" && c.method === "POST");
  expect(allPosts).toHaveLength(2);
  expect(new URLSearchParams(allPosts[1].body).get("csrf")).toBe("csrf-token-2");
  expect(get("notice").hidden).toBeFalse();
  expect(get("notice").classList.contains("info")).toBeTrue();
  expect(get("notice").classList.contains("bad")).toBeFalse();
  expect(get("notice").firstElementChild.textContent).toBe(
    "Ya se sincronizó recién. Mostrando los últimos datos disponibles.",
  );
  expect(get("refresh").disabled).toBeFalse();
  expect([...h.timers.values()].some((entry) => entry.ms === 4000)).toBeFalse();
});

test("Loops cooldown shows neutral info countdown, disables #refresh until expiry, and cleans up on tab switch", async () => {
  const t0 = Date.now() - 120_000;
  const snapshot = sampleSnapshot({ loopRepos: [repo], csrf: "csrf-cd-1" });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: t0,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: [],
      },
    ],
  };
  let nextCooldownMs = 3_000;
  let csrfSeq = 1;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/dashboard/loops" && method === "POST") {
        csrfSeq++;
        return Response.json({
          result: "cooldown",
          status: "cooldown",
          cooldownMs: nextCooldownMs,
          board: structuredClone(board),
          csrf: "csrf-cd-" + csrfSeq,
        });
      }
      if (url === "/dashboard/loops") return Response.json(structuredClone(board));
      return Response.json({ ...snapshot, csrf: "csrf-cd-" + csrfSeq });
    },
  });
  const get = (id: string) => h.elements.get(id);

  await h.api.refresh();
  h.timers.clear();

  // Trigger cooldown with 3 seconds remaining.
  await get("refresh").onclick();
  expect(get("notice").hidden).toBeFalse();
  expect(get("notice").classList.contains("info")).toBeTrue();
  expect(get("notice").classList.contains("bad")).toBeFalse();
  expect(get("notice").firstElementChild.textContent).toBe(
    "Ya se sincronizó recién. Podés volver a actualizar en 3 s.",
  );
  expect(get("notice-status").textContent).toBe(
    "Ya se sincronizó recién. Podés volver a actualizar en 3 s.",
  );
  expect(get("notice-alert").textContent).toBe("");
  expect(get("refresh").disabled).toBeTrue();
  expect(get("refresh").title).toBe("Esperá 3 s para volver a actualizar");

  // Tick down 3 -> 2 -> 1 -> 0 (expired).
  const tickOnce = () => {
    const entry = [...h.timers.entries()].find(([, t]) => t.ms === 1000);
    expect(entry).toBeDefined();
    h.timers.delete(entry![0]);
    entry![1].fn();
  };
  tickOnce();
  expect(get("refresh").disabled).toBeTrue();
  expect(get("refresh").title).toBe("Esperá 2 s para volver a actualizar");
  expect(get("notice").firstElementChild.textContent).toBe(
    "Ya se sincronizó recién. Podés volver a actualizar en 2 s.",
  );

  tickOnce();
  expect(get("refresh").disabled).toBeTrue();
  expect(get("refresh").title).toBe("Esperá 1 s para volver a actualizar");
  expect(get("notice").firstElementChild.textContent).toBe(
    "Ya se sincronizó recién. Podés volver a actualizar en 1 s.",
  );

  tickOnce();
  expect(get("refresh").disabled).toBeFalse();
  expect(get("refresh").title).toBe("Actualizar loops");
  expect(get("notice").hidden).toBeTrue();
  expect(get("notice").classList.contains("info")).toBeFalse();
  expect([...h.timers.values()].some((entry) => entry.ms === 1000)).toBeFalse();

  // Leaving #loops during an active cooldown clears timer, re-enables #refresh, and clears Loops notice.
  nextCooldownMs = 12_000;
  h.timers.clear();
  await get("refresh").onclick();
  expect(get("refresh").disabled).toBeTrue();
  expect(get("notice").hidden).toBeFalse();
  expect(get("notice").classList.contains("info")).toBeTrue();

  h.location.hash = "#resumen";
  h.window.onhashchange({ oldURL: origin + "/dashboard#loops" });
  expect(get("refresh").disabled).toBeFalse();
  expect(get("notice").hidden).toBeTrue();
  expect(get("notice").classList.contains("info")).toBeFalse();
  expect([...h.timers.values()].some((entry) => entry.ms === 1000)).toBeFalse();
});

test("Loops GitHub-only polling during cooldown renders Sincronizando GitHub…", async () => {
  const t0 = Date.now() - 120_000;
  const snapshot = sampleSnapshot({ loopRepos: [repo], csrf: "csrf-gh-1" });
  let githubSyncing = false;
  const makeBoard = () => ({
    active: 0,
    limit: 5,
    revision: 0,
    githubSyncing,
    projects: [
      {
        repo,
        at: t0,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: [],
      },
    ],
  });
  let csrfSeq = 1;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/dashboard/loops" && method === "POST") {
        csrfSeq++;
        githubSyncing = true;
        return Response.json({
          result: "cooldown",
          status: "cooldown",
          cooldownMs: 10_000,
          board: makeBoard(),
          csrf: "csrf-gh-" + csrfSeq,
        });
      }
      if (url === "/dashboard/loops") return Response.json(makeBoard());
      return Response.json({ ...snapshot, csrf: "csrf-gh-" + csrfSeq });
    },
  });
  const get = (id: string) => h.elements.get(id);

  await h.api.refresh();
  h.timers.clear();

  await get("refresh").onclick();
  expect(get("stamp").textContent).toBe("Sincronizando GitHub…");

  githubSyncing = false;
  const poll = [...h.timers.values()].find((entry) => entry.ms === 4000);
  expect(poll).toBeDefined();
  h.timers.clear();
  poll!.fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(get("stamp").textContent).toContain("Stitch actualizado");
});

test("Loops submitForm awaits in-flight load(), locks controls, and submits when revision matches", async () => {
  const mixed = [
    {
      key: "s1",
      rank: 1,
      title: "Mantener el foco",
      problem: "Orden del foco",
      summary: "Foco dentro de la tarjeta.",
      goals: ["g"],
      insights: ["i1"],
      updated: 3,
      risk: "LOW",
      advice: { verdict: "suggest", reason: "Sin coincidencias." },
    },
    {
      key: "r1",
      rank: 1,
      title: "Reutilizar lista",
      problem: "Tiempos de carga",
      summary: "Evitar consulta.",
      goals: ["g"],
      insights: ["i2"],
      updated: 2,
      risk: "MEDIUM",
      advice: { verdict: "review", reason: "PR con conflictos.", pr: 264 },
    },
    {
      key: "x1",
      rank: 1,
      title: "Aumentar contraste",
      problem: "Lectura del menú",
      summary: "Subir contraste.",
      goals: ["g"],
      insights: ["i3"],
      updated: 1,
      risk: "LOW",
      advice: { verdict: "reject", reason: "PR integrado.", pr: 316 },
    },
  ];
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 7,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: mixed,
      },
    ],
  };
  let releaseLoad: (() => void) | null = null;
  let holdLoad = false;
  let releasePost: (() => void) | null = null;
  const posts: URLSearchParams[] = [];

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        posts.push(init.body);
        await new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        return Response.json({
          result: "queued",
          csrf: "csrf-next",
          board: { ...board, revision: 8 },
        });
      }
      if (url === "/dashboard/loops") {
        if (holdLoad) {
          await new Promise<void>((resolve) => {
            releaseLoad = resolve;
          });
        }
        return Response.json(board);
      }
      return Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string")
      .join(" ");

  for (const box of nodes(get("loop-list")).filter((n) => n.type === "checkbox")) {
    box.checked = true;
    box.onchange();
  }
  nodes(get("loop-selection"))
    .find((n) => n.tagName === "BUTTON" && text(n).includes("Iniciar selección (3)"))
    .click();

  const detail = get("detail-content");
  const form = nodes(detail).find((n) => n.tagName === "FORM");
  const selects = nodes(form).filter((n) => n.tagName === "SELECT");
  const removeBtns = nodes(form).filter(
    (n) => n.tagName === "BUTTON" && n.className.includes("loop-choice-remove"),
  );
  const dropReject = nodes(form).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Quitar Descartar"),
  );
  const cancelBtn = nodes(form).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Cancelar",
  );
  const sendBtn = nodes(form).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.className.includes("primary") &&
      !n.className.includes("loop-recovery"),
  );

  // Start background load() and click submit while it is in flight.
  holdLoad = true;
  const bgLoad = h.api.loopPanel.load();
  const submitPromise = form.onsubmit({ preventDefault() {} });

  expect(form.dataset.state).toBe("waiting_sync");
  expect(sendBtn.textContent).toBe("Esperando sincronización…");
  expect(sendBtn.disabled).toBeTrue();
  expect(cancelBtn.disabled).toBeTrue();
  expect(dropReject.disabled).toBeTrue();
  expect(selects.every((s) => s.disabled)).toBeTrue();
  expect(removeBtns.every((b) => b.disabled)).toBeTrue();
  expect(posts).toHaveLength(0);

  // Attempting to mutate picks or close #detail while saving must be ignored.
  dropReject.click();
  removeBtns[0].click();
  cancelBtn.click();
  selects[0].onchange();
  expect(get("detail").open).toBeTrue();
  expect(nodes(form).filter((n) => n.className === "loop-choice")).toHaveLength(3);

  // Resolve background load() with unchanged revision -> proceeds to POST automatically.
  releaseLoad!();
  await bgLoad;
  await Promise.resolve();
  expect(form.dataset.state).toBe("submitting");
  expect(sendBtn.textContent).toBe("Enviando…");
  expect(posts).toHaveLength(1);
  expect(posts[0].get("action")).toBe("start");
  expect(posts[0].get("revision")).toBe("7");
  expect(posts[0].get("confirm")).toBe("3");
  expect(posts[0].getAll("pick")).toEqual(["x1", "r1", "s1"]);

  // Controls remain locked during in-flight POST.
  dropReject.click();
  removeBtns[0].click();
  cancelBtn.click();
  expect(get("detail").open).toBeTrue();
  expect(nodes(form).filter((n) => n.className === "loop-choice")).toHaveLength(3);

  releasePost!();
  await submitPromise;
  expect(get("detail").open).toBeFalse();
});

test("Loops submitForm enters stale or error recovery when background load() changes revision or fails", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 3,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: sampleLoopSolutions(),
      },
    ],
  };
  let holdLoad = false;
  let failLoad = false;
  let releaseLoad: (() => void) | null = null;
  let loopGetCount = 0;
  let postCount = 0;

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        postCount++;
        return Response.json({ result: "queued", board });
      }
      if (url === "/dashboard/loops") {
        loopGetCount++;
        if (holdLoad) {
          await new Promise<void>((resolve) => {
            releaseLoad = resolve;
          });
        }
        if (failLoad) return new Response(null, { status: 503 });
        return Response.json(board);
      }
      return Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];

  // Case 1: background load() resolves with newer board.revision -> stale recovery without POST.
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  let form = nodes(get("detail-content")).find((n) => n.tagName === "FORM");
  let footer = nodes(form).find((n) => n.className === "loop-modal-footer");
  let feedback = nodes(footer).find((n) => n.className === "loop-error");
  let cancelBtn = nodes(footer).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Cancelar",
  );
  let sendBtn = nodes(footer).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.className.includes("primary") &&
      !n.className.includes("loop-recovery"),
  );
  let recoveryBtn = nodes(footer).find(
    (n) => n.tagName === "BUTTON" && n.className.includes("loop-recovery"),
  );

  holdLoad = true;
  const staleLoad = h.api.loopPanel.load();
  const staleSubmit = form.onsubmit({ preventDefault() {} });
  board.revision = 4;
  releaseLoad!();
  await staleLoad;
  await staleSubmit;

  expect(postCount).toBe(0);
  expect(form.dataset.state).toBe("stale");
  expect(feedback.getAttribute("role")).toBe("alert");
  expect(feedback.textContent).toContain("Cambió la selección o la configuración");
  expect(sendBtn.disabled).toBeTrue();
  expect(cancelBtn.disabled).toBeFalse();
  expect(cancelBtn.textContent).toBe("Cerrar");
  expect(recoveryBtn.hidden).toBeFalse();
  expect(recoveryBtn.disabled).toBeFalse();
  expect(recoveryBtn.textContent).toBe("Actualizar panel");
  expect(h.document.activeElement).toBe(recoveryBtn);

  // Clicking inline Actualizar panel closes #detail and triggers refresh().
  holdLoad = false;
  const getsBeforeRefresh = loopGetCount;
  recoveryBtn.click();
  expect(get("detail").open).toBeFalse();
  await Bun.sleep(0);
  expect(loopGetCount).toBeGreaterThan(getsBeforeRefresh);

  // Case 2: background load() fails -> error recovery without POST.
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  form = nodes(get("detail-content")).find((n) => n.tagName === "FORM");
  footer = nodes(form).find((n) => n.className === "loop-modal-footer");
  feedback = nodes(footer).find((n) => n.className === "loop-error");
  cancelBtn = nodes(footer).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Cancelar",
  );
  sendBtn = nodes(footer).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.className.includes("primary") &&
      !n.className.includes("loop-recovery"),
  );
  recoveryBtn = nodes(footer).find(
    (n) => n.tagName === "BUTTON" && n.className.includes("loop-recovery"),
  );

  holdLoad = true;
  failLoad = true;
  const failedLoad = h.api.loopPanel.load();
  const failedSubmit = form.onsubmit({ preventDefault() {} });
  releaseLoad!();
  await failedLoad;
  await failedSubmit;

  expect(postCount).toBe(0);
  expect(form.dataset.state).toBe("error");
  expect(feedback.textContent).toContain("No se pudieron actualizar los loops");
  expect(sendBtn.disabled).toBeTrue();
  expect(cancelBtn.disabled).toBeFalse();
  expect(cancelBtn.textContent).toBe("Cerrar");
  expect(recoveryBtn.hidden).toBeFalse();
  expect(recoveryBtn.textContent).toBe("Comprobar estado");
});

test("Loops confirm, taskDetail, and clean modals pin stale and network alerts in sticky footer with inline recovery", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 1,
    limit: 5,
    revision: 2,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        goals: [{ id: "g", title: "Foco" }],
        solutions: sampleLoopSolutions(),
        tasks: [
          {
            id: "t-pending",
            title: "Tarea en cola",
            state: "PENDING",
            goals: ["g"],
            insights: ["i1"],
            updated: Date.now(),
          },
          {
            id: "t-done",
            title: "Tarea finalizada",
            state: "COMPLETED",
            pr: 99,
            archiveKey: "arch-1",
            goals: ["g"],
            insights: ["i2"],
            updated: Date.now() - 1000,
          },
        ],
      },
    ],
  };
  let nextPost: () => Promise<Response> = async () => new Response("", { status: 409 });
  let loopGetCount = 0;

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") return nextPost();
      if (url === "/dashboard/loops") {
        loopGetCount++;
        return Response.json(board);
      }
      return Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string")
      .join(" ");

  const inspectFooter = () => {
    const form = nodes(get("detail-content")).find((n) => n.tagName === "FORM");
    const footer = nodes(form).find((n) => n.className === "loop-modal-footer");
    const feedback = nodes(footer).find((n) => n.className === "loop-error");
    const cancelBtn = nodes(footer).find(
      (n) =>
        n.tagName === "BUTTON" &&
        (n.getAttribute("aria-label") === "Cancelar" || n.getAttribute("aria-label") === "Cerrar"),
    );
    const sendBtn = nodes(footer).find(
      (n) =>
        n.tagName === "BUTTON" &&
        n.className.includes("primary") &&
        !n.className.includes("loop-recovery"),
    );
    const recoveryBtn = nodes(footer).find(
      (n) => n.tagName === "BUTTON" && n.className.includes("loop-recovery"),
    );
    return { form, footer, feedback, cancelBtn, sendBtn, recoveryBtn };
  };

  // 1. confirm() modal handles 409 stale in sticky footer.
  get("notice").hidden = true;
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  let m = inspectFooter();
  await m.form.onsubmit({ preventDefault() {} });
  expect(m.form.dataset.state).toBe("stale");
  expect(m.feedback.textContent).toContain("Cambió la selección o la configuración");
  expect(m.sendBtn.disabled).toBeTrue();
  expect(m.cancelBtn.disabled).toBeFalse();
  expect(m.cancelBtn.textContent).toBe("Cerrar");
  expect(m.recoveryBtn.hidden).toBeFalse();
  expect(m.recoveryBtn.textContent).toBe("Actualizar panel");
  expect(get("notice").hidden).toBeTrue();
  m.cancelBtn.click();
  expect(get("detail").open).toBeFalse();

  // 2. taskDetail() cancel modal handles 400 stale in sticky footer.
  get("loop-tabs").children[1].click();
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  nextPost = async () => new Response("", { status: 400 });
  m = inspectFooter();
  await m.form.onsubmit({ preventDefault() {} });
  expect(m.form.dataset.state).toBe("stale");
  expect(m.sendBtn.disabled).toBeTrue();
  expect(m.cancelBtn.textContent).toBe("Cerrar");
  expect(m.recoveryBtn.textContent).toBe("Actualizar panel");
  m.cancelBtn.click();

  // 3. clean() archive modal handles network error without writing solely to occluded #notice.
  get("loop-tabs").children[3].click();
  nodes(get("loop-history"))
    .find((n) => n.tagName === "BUTTON" && text(n).includes("Archivar (1)"))
    .click();
  nextPost = () => Promise.reject(new Error("timeout"));
  m = inspectFooter();
  await m.form.onsubmit({ preventDefault() {} });
  expect(m.form.dataset.state).toBe("error");
  expect(m.feedback.getAttribute("role")).toBe("alert");
  expect(m.feedback.textContent).toContain("Sin confirmación");
  expect(get("notice").hidden).toBeTrue();
  expect(m.sendBtn.disabled).toBeTrue();
  expect(m.cancelBtn.disabled).toBeFalse();
  expect(m.cancelBtn.textContent).toBe("Cerrar");
  expect(m.recoveryBtn.hidden).toBeFalse();
  expect(m.recoveryBtn.textContent).toBe("Comprobar estado");

  // Inline Comprobar estado closes #detail and refreshes the panel.
  const getsBefore = loopGetCount;
  m.recoveryBtn.click();
  expect(get("detail").open).toBeFalse();
  await Bun.sleep(0);
  expect(loopGetCount).toBeGreaterThan(getsBefore);
});

test("Loops submitForm aborts deferred POST if #detail is dismissed during waiting_sync and falls back to #notice if dismissed during POST", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 5,
    projects: [
      {
        repo,
        at: Date.now(),
        ready: true,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: sampleLoopSolutions(),
      },
    ],
  };
  let holdLoad = false;
  let releaseLoad: (() => void) | null = null;
  let holdPost = false;
  let releasePost: (() => void) | null = null;
  let postStatus = 409;
  let postCount = 0;

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        postCount++;
        if (holdPost) {
          await new Promise<void>((resolve) => {
            releasePost = resolve;
          });
        }
        return new Response("", { status: postStatus });
      }
      if (url === "/dashboard/loops") {
        if (holdLoad) {
          await new Promise<void>((resolve) => {
            releaseLoad = resolve;
          });
        }
        return Response.json(board);
      }
      return Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];

  // Case 1: dismissing #detail (Escape / top-right close) while waiting_sync aborts the deferred POST.
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  let form = nodes(get("detail-content")).find((n) => n.tagName === "FORM");
  const sendBtn = nodes(form).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.className.includes("primary") &&
      !n.className.includes("loop-recovery"),
  );

  holdLoad = true;
  const bgLoad = h.api.loopPanel.load();
  const deferredSubmit = form.onsubmit({ preventDefault() {} });
  expect(form.dataset.state).toBe("waiting_sync");
  expect(form.isConnected).toBeTrue();

  // Simulate Escape or top-right .dismiss button closing #detail while form remains connected.
  get("detail").close();
  expect(get("detail").open).toBeFalse();
  expect(form.isConnected).toBeTrue();

  // Resolve load() with unchanged revision: POST must NOT run.
  releaseLoad!();
  await bgLoad;
  await deferredSubmit;
  expect(postCount).toBe(0);
  expect(form.dataset.state).toBe("idle");
  expect(sendBtn.disabled).toBeFalse();
  expect(sendBtn.textContent).toBe("Iniciar tarea");

  // Case 2: dismissing #detail while POST is in flight surfaces stale 409 in #notice.
  holdLoad = false;
  holdPost = true;
  postStatus = 409;
  get("notice").hidden = true;
  nodes(get("loop-list"))
    .find((e) => e.className === "loop-name")
    .click();
  form = nodes(get("detail-content")).find((n) => n.tagName === "FORM");
  const postPromise = form.onsubmit({ preventDefault() {} });
  expect(form.dataset.state).toBe("submitting");
  get("detail").close();
  releasePost!();
  await postPromise;
  expect(postCount).toBe(1);
  expect(get("notice").hidden).toBeFalse();
  expect(get("notice").firstElementChild.textContent).toContain(
    "Cambió la selección o la configuración",
  );
});

test("loops.css docks .loop-modal-footer with .loop-error and .dialog-actions inside a flex-column .loop-form", async () => {
  const css = await Bun.file(new URL("./ui/loops.css", import.meta.url)).text();
  expect(css).toMatch(
    /\.loop-form\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s,
  );
  const footerRule = css.match(/\.loop-form \.loop-modal-footer\s*\{([^}]*)\}/s);
  expect(footerRule).not.toBeNull();
  expect(footerRule?.[1]).toMatch(/flex:\s*0 0 auto;/);
  expect(footerRule?.[1]).not.toMatch(/position:\s*sticky/i);
  expect(footerRule?.[1]).toMatch(/background:\s*var\(--dialog-surface,\s*var\(--panel\)\);/);
  expect(footerRule?.[1]).toMatch(/border-top:\s*1px solid var\(--line\);/);
  expect(css).toMatch(/\.loop-form \.loop-error:empty\s*\{[^}]*display:\s*none;/s);
  expect(css).toMatch(
    /\.dialog-body \.loop-form\s*\{[^}]*flex:\s*0 0 auto;[^}]*overflow:\s*visible;/s,
  );
  expect(css).toMatch(/\.dialog-body \.loop-form \.dialog-body\s*\{[^}]*padding:\s*0;/s);
  expect(css).toMatch(/\.dialog-body \.loop-form \.dialog-body:empty\s*\{[^}]*display:\s*none;/s);
  expect(css).toMatch(
    /\.dialog-body \.loop-form \.loop-modal-footer\s*\{[^}]*padding:\s*16px 0 0;[^}]*background:\s*transparent;/s,
  );
});

test("Loops preserves keyboard focus across tabs, verdict pills, sidebar groups, history toggle, selection actions, checkboxes, and live refreshes", async () => {
  const historyTasks = [
    {
      id: "t1",
      key: "task-1",
      title: "Tarea finalizada",
      state: "COMPLETED",
      updated: Date.now(),
      goals: ["g"],
      insights: ["i-done"],
      pr: 101,
      archived: false,
      archiveKey: "arch-1",
    },
  ];
  const { h, get, nodes } = await loopPanel(sampleLoopSolutions(), { tasks: historyTasks });

  // 1. Verdict pill keeps focus on the matching data-focus-key after display()
  const suggestPill = nodes(get("loop-advisor")).find(
    (n) => n.dataset?.focusKey === "loop-verdict:suggest",
  );
  expect(suggestPill).toBeTruthy();
  suggestPill.focus();
  suggestPill.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-verdict:suggest");
  expect(h.document.activeElement.isConnected).toBeTrue();

  // Reset verdict to all
  const allPill = nodes(get("loop-advisor")).find(
    (n) => n.dataset?.focusKey === "loop-verdict:all",
  );
  allPill.focus();
  allPill.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-verdict:all");

  // 2. Final row checkbox uncheck triggers display() and keeps focus on the same checkbox
  const pickBox = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  const pickKey = pickBox.dataset?.focusKey;
  expect(pickKey).toBe("loop-pick:alt");
  pickBox.focus();
  pickBox.checked = true;
  pickBox.onchange();
  expect(h.document.activeElement.dataset?.focusKey).toBe(pickKey);
  pickBox.checked = false;
  pickBox.onchange();
  expect(h.document.activeElement.dataset?.focusKey).toBe(pickKey);
  expect(h.document.activeElement.isConnected).toBeTrue();

  // 3. Clearing selection from #loop-selection moves focus to fallback instead of body
  const pickBox2 = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  pickBox2.checked = true;
  pickBox2.onchange();
  const clearBtn = nodes(get("loop-selection")).find(
    (n) => n.dataset?.focusKey === "loop-selection-clear",
  );
  expect(clearBtn).toBeTruthy();
  clearBtn.focus();
  clearBtn.click();
  expect(h.document.activeElement).not.toBe(h.document.body);
  expect(h.document.activeElement.isConnected).toBeTrue();
  expect(["loop-selection-bulk", "loop-search"]).toContain(
    h.document.activeElement.dataset?.focusKey || h.document.activeElement.id,
  );

  // 4. Sidebar loop button preserves focus on its data-focus-key
  const sidebarLoop = nodes(get("loop-groups")).find(
    (n) => n.dataset?.focusKey === `loop-group:${repo}/g`,
  );
  expect(sidebarLoop).toBeTruthy();
  sidebarLoop.focus();
  sidebarLoop.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe(`loop-group:${repo}/g`);
  expect(h.document.activeElement.isConnected).toBeTrue();

  // 5. Tab switch and history toggle preserve focus
  const historyTab = nodes(get("loop-tabs")).find((n) => n.dataset?.focusKey === "loop-tab:3");
  historyTab.focus();
  historyTab.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-tab:3");

  const historyToggle = nodes(get("loop-history")).find(
    (n) => n.dataset?.focusKey === "loop-history-toggle",
  );
  expect(historyToggle).toBeTruthy();
  historyToggle.focus();
  historyToggle.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-history-toggle");
  expect(h.document.activeElement.isConnected).toBeTrue();

  // 6. Live refresh restores focus inside Loops without stealing focus from outside controls
  await h.api.refresh();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-history-toggle");
  expect(h.document.activeElement.isConnected).toBeTrue();

  const outsideRefresh = get("refresh");
  outsideRefresh.focus();
  await h.api.refresh();
  expect(h.document.activeElement).toBe(outsideRefresh);
});

test("Loops empty verdict filter renders inline reset button and initial load failure renders inline retry button", async () => {
  // 1. Initial load failure (!board && error) renders inline Reintentar button that triggers refresh()
  const failed = await loopPanel(sampleLoopSolutions(), { initialOffline: true });
  const retryBtn = failed
    .nodes(failed.get("loop-list"))
    .find((n) => n.dataset?.focusKey === "loop-retry");
  expect(retryBtn).toBeTruthy();
  expect(failed.text(failed.get("loop-list"))).toContain("Reintentar");

  failed.reconnect();
  retryBtn.focus();
  retryBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failed.get("loop-count").textContent).toBe("2 sugerencias");
  expect(failed.h.document.activeElement.isConnected).toBeTrue();

  // 2. Empty verdict filter renders inline Mostrar todas button that clears verdict and resets page
  const reviewPill = failed
    .nodes(failed.get("loop-advisor"))
    .find((n) => n.dataset?.focusKey === "loop-verdict:review");
  expect(reviewPill).toBeTruthy();
  reviewPill.click();
  expect(failed.get("loop-count").textContent).toBe("0 sugerencias");
  const clearVerdictBtn = failed
    .nodes(failed.get("loop-list"))
    .find((n) => n.dataset?.focusKey === "loop-clear-verdict");
  expect(clearVerdictBtn).toBeTruthy();
  expect(failed.text(failed.get("loop-list"))).toContain("Mostrar todas");

  clearVerdictBtn.focus();
  clearVerdictBtn.click();
  expect(failed.get("loop-count").textContent).toBe("2 sugerencias");
  expect(failed.h.document.activeElement.dataset?.focusKey).toBe("loop-verdict:all");
  expect(failed.h.document.activeElement.isConnected).toBeTrue();
});

test("transient Loops refresh error preserves picks while disabling bulk start and checkboxes until refresh succeeds", async () => {
  const { h, get, nodes, text, disconnect, reconnect } = await loopPanel();
  const box = nodes(get("loop-list")).find((n) => n.type === "checkbox");
  box.checked = true;
  box.onchange();
  expect(get("loop-selection").hidden).toBeFalse();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");

  // Transient refresh failure keeps picks intact, disables checkboxes & bulk start
  disconnect();
  await h.api.refresh();
  expect(get("loop-selection").hidden).toBeFalse();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");
  const startBtnDuringError = nodes(get("loop-selection")).find(
    (n) => n.dataset?.focusKey === "loop-selection-start",
  );
  expect(startBtnDuringError.disabled).toBeTrue();
  const checkboxesDuringError = nodes(get("loop-list")).filter((n) => n.type === "checkbox");
  expect(checkboxesDuringError.every((c) => c.disabled)).toBeTrue();
  expect(checkboxesDuringError.some((c) => c.checked)).toBeTrue();

  // Clean refresh re-enables the preserved selection
  reconnect();
  await h.api.refresh();
  expect(get("loop-selection").hidden).toBeFalse();
  expect(text(get("loop-selection"))).toContain("Iniciar selección (1)");
  const startBtnRecovered = nodes(get("loop-selection")).find(
    (n) => n.dataset?.focusKey === "loop-selection-start",
  );
  expect(startBtnRecovered.disabled).toBeFalse();
  const checkboxesRecovered = nodes(get("loop-list")).filter((n) => n.type === "checkbox");
  expect(checkboxesRecovered.some((c) => c.checked && !c.disabled)).toBeTrue();
});

test("#unblock async target fetch restores focus to #unblock on modal close and on fetch failure", async () => {
  const targetRow = {
    repo,
    num: 77,
    title: "PR bloqueado",
    sha: "abc1234567890",
    conflict: false,
    resolution: { status: "blocked", batch: "b-1", astra: "" },
  };
  let failTargets = false;
  const snapshot = sampleSnapshot({ repos: [repo], rows: [], batches: [] });
  const h = createPanelHarness(snapshot, {
    hash: "#prs",
    search: "?q=PR",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url.includes("targets=1")) {
        if (failTargets) return new Response(null, { status: 503 });
        return Response.json({
          items: [targetRow],
          total: 1,
          page: 0,
          pages: 1,
          pageSize: 10,
          unblockCount: 1,
          unblockTargets: [targetRow],
        });
      }
      if (url.startsWith("/dashboard/prs")) {
        return Response.json({
          items: [targetRow],
          total: 1,
          page: 0,
          pages: 1,
          pageSize: 10,
          unblockCount: 1,
          unblockTargets: [],
        });
      }
      return Response.json(snapshot);
    },
  });
  await h.api.displayList();
  const unblockBtn = h.elements.get("unblock");
  expect(unblockBtn.hidden).toBeFalse();

  // 1. Fetch failure: disabling #unblock blurs to body, then finally re-enables and restores focus to #unblock
  failTargets = true;
  unblockBtn.focus();
  const origSetDisabled = Object.getOwnPropertyDescriptor(unblockBtn, "disabled");
  let disabledVal = unblockBtn.disabled;
  Object.defineProperty(unblockBtn, "disabled", {
    configurable: true,
    get: () => disabledVal,
    set: (v: boolean) => {
      disabledVal = v;
      if (v && h.document.activeElement === unblockBtn) {
        h.document.activeElement = h.document.body;
      }
    },
  });
  await unblockBtn.onclick();
  expect(unblockBtn.disabled).toBeFalse();
  expect(h.document.activeElement).toBe(unblockBtn);

  // 2. Fetch succeeds: opens #detail modal, and closing #detail restores focus to #unblock
  failTargets = false;
  unblockBtn.focus();
  await unblockBtn.onclick();
  expect(h.elements.get("detail").open).toBeTrue();
  expect(h.document.activeElement).not.toBe(unblockBtn);
  h.elements.get("detail").close();
  h.api.restoreDetailFocus();
  expect(unblockBtn.disabled).toBeFalse();
  expect(h.document.activeElement).toBe(unblockBtn);
  if (origSetDisabled) Object.defineProperty(unblockBtn, "disabled", origSetDisabled);
});

function nodeText(node: any): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  return (node.textContent || "") + (node.children ?? []).map(nodeText).join("");
}

test("account menu separates Estado del servicio from Salud pública and aligns help dialog copy", () => {
  const snap = sampleSnapshot({
    quota: null,
    selectors: [
      {
        repo,
        mode: "github",
        revision: 0,
        models: ["haiku", "codex"],
        integrations: ["sonnet", "opus"],
        bounds: { complexLines: [1, 5000], complexFiles: [1, 100] },
        defaults: {
          simple: "haiku",
          standard: "codex",
          complex: "codex",
          standardBatch: "sonnet",
          complexBatch: "opus",
          complexLines: 400,
          complexFiles: 8,
        },
        settings: {
          simple: "haiku",
          standard: "codex",
          complex: "codex",
          standardBatch: "sonnet",
          complexBatch: "opus",
          complexLines: 400,
          complexFiles: 8,
        },
      },
    ],
  });
  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("csrf-token"), "nonce-account");
  expect(html).toContain(
    '<button type="button" id="account-service" aria-haspopup="dialog"><svg class="icon" aria-hidden="true"><use href="#i-pulse"/></svg>Estado del servicio</button>',
  );
  expect(html).toContain(
    '<a href="/"><svg class="icon" aria-hidden="true"><use href="#i-pulse"/></svg><span>Salud pública</span><svg class="icon" aria-hidden="true"><use href="#i-external"/></svg></a>',
  );
  expect(html).toContain(
    "Desde el indicador de estado del worker en la barra superior o en <strong>Cuenta → Estado del servicio → Selector de modelos</strong>",
  );

  const h = createPanelHarness(snap);
  const account = h.document.getElementById("account");
  account.open = true;
  h.elements.get("account-service").onclick({ type: "click" });
  expect(account.open).toBeFalse();
  const detailContent = h.elements.get("detail-content");
  expect(nodeText(collectNodes(detailContent, (el) => el.id === "detail-title")[0])).toBe(
    "Estado del servicio",
  );
  expect(
    collectNodes(
      detailContent,
      (el) => el.tagName === "BUTTON" && nodeText(el).includes("Selector de modelos"),
    ),
  ).toHaveLength(1);
});

test("canShowReviewAction hides reviewAction for non-inspection blocked PRs across prRow, batch detail, and PR detail", async () => {
  const blockedBatchId = "b-blocked-1";
  const inspectBatchId = "b-inspect-1";
  const makeBatch = (id: string, pr: number, sha: string) => ({
    id,
    repo,
    state: "hold",
    pr: null,
    attempt: 1,
    started: "2026-04-01T12:00:00Z",
    updated: "2026-04-01T12:05:00Z",
    reason: "Revisión bloqueada",
    items: [
      {
        pr,
        sha,
        currentSha: sha,
        title: `PR #${pr}`,
        repo,
      },
    ],
  });
  const blockedRow = {
    repo,
    num: 101,
    title: "PR bloqueado",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    updated: "2026-04-01T12:05:00Z",
    batchId: blockedBatchId,
    resolution: {
      batch: blockedBatchId,
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      kind: "block",
      reassess: "block",
    },
    reviewAction: { status: "ready" },
  };
  const inspectRow = {
    repo,
    num: 102,
    title: "PR con inspección",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    updated: "2026-04-01T12:06:00Z",
    batchId: inspectBatchId,
    resolution: {
      batch: inspectBatchId,
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      kind: "manual",
      reassess: "inspection",
    },
    reviewAction: { status: "ready" },
  };
  const blockedBatch = makeBatch(blockedBatchId, 101, blockedRow.sha);
  const inspectBatch = makeBatch(inspectBatchId, 102, inspectRow.sha);

  const snap = sampleSnapshot({
    batches: [blockedBatch, inspectBatch],
    rows: [blockedRow, inspectRow],
  });
  const h = createPanelHarness(snap, {
    hash: "#prs",
    fetchImpl: async (url) => {
      if (url.startsWith("/dashboard/prs?")) {
        return Response.json({
          items: [blockedRow, inspectRow],
          batches: { [blockedBatchId]: blockedBatch, [inspectBatchId]: inspectBatch },
          total: 2,
          unmergedTotal: 2,
          integratedTotal: 0,
          page: 0,
          pages: 1,
          pageSize: 10,
        });
      }
      if (url.includes(blockedBatchId)) {
        return Response.json({
          batch: {
            ...blockedBatch,
            items: [{ ...blockedBatch.items[0], prRow: blockedRow }],
          },
        });
      }
      if (url.includes(inspectBatchId)) {
        return Response.json({
          batch: {
            ...inspectBatch,
            items: [{ ...inspectBatch.items[0], prRow: inspectRow }],
          },
        });
      }
      if (url.includes("/dashboard/pr?") && url.includes("pr=101")) {
        return Response.json({ row: blockedRow, batch: blockedBatch });
      }
      if (url.includes("/dashboard/pr?") && url.includes("pr=102")) {
        return Response.json({ row: inspectRow, batch: inspectBatch });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  const list = h.elements.get("list");
  const rows = collectNodes(list, (el) => el.className === "pr-row");
  expect(rows).toHaveLength(2);
  const hasNewReview = (root: any) =>
    collectNodes(root, (el) => el.tagName === "BUTTON" && nodeText(el).includes("Nueva revisión"))
      .length > 0;

  // 1. PR list rows: blocked hides Nueva revisión, inspection+ready shows it.
  expect(hasNewReview(rows[0])).toBeFalse();
  expect(hasNewReview(rows[1])).toBeTrue();

  // 2. Batch detail modal: same predicate for both PRs.
  const detailContent = h.document.getElementById("detail-content");
  const blockedBatchBtn = collectNodes(rows[0], (el) => el.className === "association")[0];
  blockedBatchBtn.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(nodeText(detailContent)).toContain("#101");
  expect(hasNewReview(detailContent)).toBeFalse();

  const inspectBatchBtn = collectNodes(rows[1], (el) => el.className === "association")[0];
  inspectBatchBtn.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(nodeText(detailContent)).toContain("#102");
  expect(hasNewReview(detailContent)).toBeTrue();

  // 3. PR detail modal: same predicate for both PRs.
  const blockedMore = collectNodes(rows[0], (el) => el.className.includes("more"))[0];
  blockedMore.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(nodeText(detailContent)).toContain("PR bloqueado");
  expect(hasNewReview(detailContent)).toBeFalse();

  const inspectMore = collectNodes(rows[1], (el) => el.className.includes("more"))[0];
  inspectMore.onclick();
  await new Promise((r) => setTimeout(r, 0));
  expect(nodeText(detailContent)).toContain("PR con inspección");
  expect(hasNewReview(detailContent)).toBeTrue();
});

test("emptyList on #resumen shows Merge manual or Lotes desactivados without pipeline diagram for non-batch repos", async () => {
  const disabledRepo = "paused-batches-repo";
  const snap = sampleSnapshot({
    repos: [repo, disabledRepo],
    prRepos: [repo, disabledRepo, "stitch-orchestrator"],
    batchRepos: [repo],
    batches: [],
    rows: [
      {
        repo: "stitch-orchestrator",
        num: 401,
        title: "Self PR",
        state: "OPEN",
        draft: false,
        base: "develop",
        sha: "cccccccccccccccccccccccccccccccccccccccc",
        updated: "2026-04-01T12:00:00Z",
        batchId: null,
      },
    ],
  });
  const h = createPanelHarness(snap, {
    hash: "#resumen",
    fetchImpl: async () =>
      Response.json({
        items: [],
        total: 0,
        page: 0,
        pages: 1,
        pageSize: 6,
      }),
  });
  await new Promise((r) => setTimeout(r, 0));

  const list = h.elements.get("list");
  // Default "Todos los proyectos" still shows Todavía no hay lotes and the pipeline diagram.
  expect(nodeText(list)).toContain("Todavía no hay lotes");
  expect(collectNodes(list, (el) => el.className.includes("empty-route"))).toHaveLength(1);

  // Selecting stitch-orchestrator shows Merge manual, omits .empty-route, and links to unassigned PRs.
  h.elements.get("repo").value = "stitch-orchestrator";
  h.elements.get("repo").onchange();
  await new Promise((r) => setTimeout(r, 0));
  expect(nodeText(list)).toContain("Merge manual");
  expect(nodeText(list)).not.toContain("Todavía no hay lotes");
  expect(collectNodes(list, (el) => el.className.includes("empty-route"))).toHaveLength(0);
  expect(
    collectNodes(
      list,
      (el) => el.tagName === "BUTTON" && nodeText(el).includes("Ver PRs sin lote"),
    ),
  ).toHaveLength(1);

  // Selecting a repo excluded from data.batchRepos shows Lotes desactivados, omits .empty-route, and links to PRs.
  h.elements.get("repo").value = disabledRepo;
  h.elements.get("repo").onchange();
  await new Promise((r) => setTimeout(r, 0));
  expect(nodeText(list)).toContain("Lotes desactivados");
  expect(nodeText(list)).not.toContain("Todavía no hay lotes");
  expect(collectNodes(list, (el) => el.className.includes("empty-route"))).toHaveLength(0);
  const prsLink = collectNodes(list, (el) => el.tagName === "A" && el.href === "#prs")[0];
  expect(prsLink).toBeDefined();
  expect(nodeText(prsLink)).toContain("Ver pull requests");
});

test("shared modal mutation controller covers recover, release retry, confirmReview, and conflictDialog error/stale/CSRF/network flows", async () => {
  const panelSource = uiText("panel.js");
  const conflictsSource = uiText("conflicts.js");
  const classificationSource = uiText("classification.js");
  const batchMapSource = uiText("batch-map.js");
  const loopsSource = uiText("loops.js");
  const selectorSource = uiText("selector.js");
  const processingSource = uiText("processing.js");
  const resolutionSource = uiText("resolution.js");
  const unblockSource = uiText("unblock.js");
  const reasonsSource = uiText("reasons.js");

  const makeClassList = () => {
    const set = new Set<string>();
    return {
      add: (...c: string[]) => {
        for (const x of c) set.add(x);
      },
      remove: (...c: string[]) => {
        for (const x of c) set.delete(x);
      },
      toggle: (c: string, force = !set.has(c)) => {
        if (force) set.add(c);
        else set.delete(c);
        return force;
      },
      contains: (c: string) => set.has(c),
    };
  };
  const walk = (node: any, out: any[] = []): any[] => {
    if (!node || typeof node !== "object") return out;
    out.push(node);
    for (const child of node.children ?? []) walk(child, out);
    return out;
  };
  const textOf = (node: any): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    if (node.textContent) return node.textContent;
    return (node.children ?? []).map(textOf).join("");
  };
  const makeElement = (id = "", tag = "div") => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<{ fn: () => void; once?: boolean }>>();
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      hidden: id === "notice",
      disabled: false,
      checked: false,
      open: false,
      isConnected: true,
      value: "",
      type: "",
      name: "",
      action: "",
      method: "",
      href: "",
      scrollTop: 0,
      dataset: {} as Record<string, string>,
      children: [] as any[],
      parentNode: null as any,
      classList: makeClassList(),
      parentElement: { hidden: false },
      get firstElementChild() {
        if (!this._first) this._first = makeElement("", "span");
        return this._first;
      },
      get lastElementChild() {
        for (let i = this.children.length - 1; i >= 0; i--) {
          if (typeof this.children[i] === "object" && this.children[i] !== null)
            return this.children[i];
        }
        if (!this._last) this._last = makeElement("", "span");
        return this._last;
      },
      get childElementCount() {
        return this.children.filter((c: any) => typeof c === "object" && c !== null).length;
      },
      get selectedOptions() {
        return [{ text: "Todos" }];
      },
      get selectedIndex() {
        return 0;
      },
      add() {},
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n && typeof n === "object") n.parentNode = this;
          this.children.push(n);
        }
      },
      replaceChildren(...nodes: any[]) {
        for (const c of this.children) {
          if (c && typeof c === "object") c.parentNode = null;
        }
        this.children = [];
        this.append(...nodes);
      },
      insertBefore(n: any) {
        this.append(n);
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((c: any) => c !== this);
          this.parentNode = null;
        }
      },
      contains(target: any) {
        return walk(this).includes(target);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        if (k === "action" && this.action) return this.action;
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      addEventListener(event: string, fn: () => void, opts?: { once?: boolean }) {
        const list = listeners.get(event) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(event, list);
      },
      dispatchEvent(event: string) {
        const list = listeners.get(event) ?? [];
        listeners.set(
          event,
          list.filter((entry) => !entry.once),
        );
        for (const entry of list) entry.fn();
      },
      showModal() {
        this.open = true;
      },
      close() {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent("close");
      },
      focus() {},
      closest() {
        return null;
      },
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        const all = walk(this);
        if (
          sel === 'button[type="submit"]' ||
          sel === 'button[type="submit"], button:not([type])'
        ) {
          return all.filter((n) => n.tagName === "BUTTON" && (!n.type || n.type === "submit"));
        }
        if (sel === '[value="closed"]') {
          return [makeElement("", "option")];
        }
        if (sel === "button,input,select") {
          return all.filter(
            (n) => n.tagName === "BUTTON" || n.tagName === "INPUT" || n.tagName === "SELECT",
          );
        }
        if (sel === 'input[name="csrf"]') {
          return all.filter((n) => n.tagName === "INPUT" && n.name === "csrf");
        }
        if (sel === "dialog[open]") {
          return all.filter((n) => n.tagName === "DIALOG" && n.open);
        }
        if (sel === "form") {
          return all.filter((n) => n.tagName === "FORM");
        }
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return all.filter((n) => String(n.className).split(/\s+/).includes(cls));
        }
        return [];
      },
    };
    return node;
  };

  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "detail" || id === "modal" || id === "help" ? "dialog" : "div";
      elements.set(id, makeElement(id, tag));
    }
    return elements.get(id);
  };
  const detailDialog = getEl("detail");
  const detailContent = getEl("detail-content");
  detailDialog.append(detailContent);
  const modalDialog = getEl("modal");
  const modalForm = makeElement("", "form");
  modalForm.action = "/dashboard/release";
  const modalTarget = getEl("target");
  modalTarget.tagName = "SELECT";
  modalTarget.name = "repo";
  modalTarget.value = repo;
  const modalConfirm = getEl("confirmRepo");
  modalConfirm.tagName = "INPUT";
  modalConfirm.name = "confirm";
  modalConfirm.value = repo;
  const modalCsrf = makeElement("", "input");
  modalCsrf.name = "csrf";
  modalCsrf.value = "csrf-1";
  const modalWarning = getEl("warning");
  const modalCancel = getEl("cancel");
  modalCancel.tagName = "BUTTON";
  modalCancel.type = "button";
  modalCancel.textContent = "Cancelar";
  const modalSubmit = getEl("submit");
  modalSubmit.tagName = "BUTTON";
  modalSubmit.type = "submit";
  modalSubmit.textContent = "Encolar release";
  const modalActions = makeElement("", "div");
  modalActions.className = "dialog-actions flex";
  modalActions.append(modalCancel, modalSubmit);
  modalForm.append(modalTarget, modalConfirm, modalCsrf, modalWarning, modalActions);
  modalDialog.append(modalForm);
  const noticeEl = getEl("notice");
  const dismissBtn = makeElement("", "button");
  dismissBtn.className = "dismiss";
  noticeEl.append(dismissBtn);

  const doc: any = {
    hidden: false,
    activeElement: null,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeElement("", tag),
    createElementNS: (_ns: string, tag: string) => makeElement("", tag),
    addEventListener() {},
    querySelector: (sel: string) => {
      if (sel === "dialog[open]") return detailDialog.open ? detailDialog : null;
      return null;
    },
    querySelectorAll: (sel: string) => {
      if (sel === 'input[name="csrf"]') {
        return [...walk(detailContent), ...walk(modalForm)].filter(
          (n) => n.tagName === "INPUT" && n.name === "csrf",
        );
      }
      return [];
    },
  };

  class FakeFormData {
    private entries: [string, string][];
    constructor(form: any) {
      this.entries = walk(form)
        .filter((n) => n.tagName === "INPUT" && n.name)
        .map((n) => [n.name, String(n.value ?? "")]);
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  let fetchHandler: (url: string, init?: any) => Promise<Response> = async () =>
    Response.json({ ok: true });
  let refreshCount = 0;
  let reloadCount = 0;
  const locationObj = {
    hash: "#prs",
    search: "",
    pathname: "/dashboard",
    href: "https://stitch.example/dashboard#prs",
    replace() {},
    reload() {
      reloadCount++;
    },
  };

  const baseData = sampleSnapshot({ csrf: "csrf-1", publish: [repo], batchRepos: [repo] });
  const env = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "onRefreshHook",
    `${classificationSource}
    ${batchMapSource}
    ${loopsSource}
    ${selectorSource}
    ${processingSource}
    ${resolutionSource}
    ${conflictsSource}
    ${unblockSource}
    ${reasonsSource}
    ${panelSource}
    refresh = async () => {
      onRefreshHook();
    };
    return {
      renderBatchDetail,
      releaseDetail,
      confirmMerge,
      confirmReview,
      conflictDialog,
      resolutionDialog,
      submitMutation,
      getData: () => data,
      clearNotice,
    };`,
  )(
    structuredClone(baseData),
    doc,
    { onhashchange: null, scrollTo() {} },
    locationObj,
    { replaceState() {} },
    async (url: string, init?: any) => fetchHandler(url, init),
    FakeFormData,
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
    { escape: (s: string) => s },
    () => 1,
    () => {},
    () => 1,
    () => {
      refreshCount++;
    },
  );

  // --- 1. modalRetryForm (recover): loading copy, CSRF mismatch, network error, detached notice ---
  const heldBatch = {
    id: "batch-recover-1",
    repo,
    started: Date.now() - 30_000,
    state: "hold",
    attempt: 1,
    items: [{ pr: 5, sha: "a".repeat(40), files: 1 }],
    recoveryEligibility: { eligible: true },
  };
  env.renderBatchDetail({ batch: heldBatch, recoveryNext: {} });
  const recoverForm = walk(detailContent).find(
    (n) => n.tagName === "FORM" && n.action === "/dashboard/batch-recover",
  );
  const recoverSubmit = recoverForm.querySelectorAll('button[type="submit"]')[0];
  const recoverStatus = walk(recoverForm).find((n) => n.getAttribute("aria-live") === "polite");
  const recoverAlert = walk(recoverForm).find((n) => n.getAttribute("role") === "alert");
  expect(recoverStatus).toBeTruthy();
  expect(recoverAlert).toBeTruthy();

  let releasePending!: () => void;
  fetchHandler = (url: string) => {
    if (url === "/dashboard/batch-recover") {
      return new Promise<Response>((resolve) => {
        releasePending = () =>
          resolve(
            Response.json({ error: "La sesión cambió.", code: "csrf_mismatch" }, { status: 403 }),
          );
      });
    }
    return Promise.resolve(Response.json({ ...baseData, csrf: "csrf-refreshed" }));
  };
  const csrfPromise = env.submitMutation(recoverForm, recoverSubmit, "recover");
  expect(textOf(recoverStatus)).toContain("Verificando el lote en GitHub…");
  expect(walk(recoverStatus).some((n) => n.className === "spinner")).toBeTrue();
  expect(recoverSubmit.disabled).toBeTrue();
  releasePending();
  await csrfPromise;
  expect(textOf(recoverAlert)).toContain("La sesión se actualizó");
  expect(noticeEl.hidden).toBeTrue();
  expect(recoverSubmit.disabled).toBeFalse();
  expect(env.getData().csrf).toBe("csrf-refreshed");

  // Network failure keeps #detail alert visible, leaves #notice hidden, offers Actualizar panel
  fetchHandler = async () => {
    throw new Error("network down");
  };
  await env.submitMutation(recoverForm, recoverSubmit, "recover");
  expect(textOf(recoverAlert)).toContain("No se pudo enviar la solicitud");
  expect(noticeEl.hidden).toBeTrue();
  expect(recoverSubmit.disabled).toBeFalse();
  const recoverRefreshBtn = walk(recoverForm).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Actualizar panel",
  );
  expect(recoverRefreshBtn).toBeTruthy();
  const prevRefresh = refreshCount;
  recoverRefreshBtn.onclick();
  expect(detailDialog.open).toBeFalse();
  expect(refreshCount).toBe(prevRefresh + 1);

  // Detached failure after closing #detail routes to #notice
  env.renderBatchDetail({ batch: heldBatch, recoveryNext: {} });
  const detachedForm = walk(detailContent).find(
    (n) => n.tagName === "FORM" && n.action === "/dashboard/batch-recover",
  );
  const detachedSubmit = detachedForm.querySelectorAll('button[type="submit"]')[0];
  let failDetached!: () => void;
  fetchHandler = () =>
    new Promise<Response>((_resolve, reject) => {
      failDetached = () => reject(new Error("timeout"));
    });
  const detachedPromise = env.submitMutation(detachedForm, detachedSubmit, "recover");
  detailDialog.close();
  failDetached();
  await detachedPromise;
  expect(noticeEl.hidden).toBeFalse();
  expect(noticeEl.firstElementChild.textContent).toContain("No se pudo enviar la solicitud");
  env.clearNotice();

  // --- 2. releaseDetail handoff -> #modal releaseForm: loading copy, 409 stale, network failure ---
  const failedRelease = {
    id: 1,
    repo,
    version: "v1.0.0",
    start: Date.now() - 60_000,
    state: "failed",
    reason: "ci-failed",
    updated: Date.now(),
  };
  env.getData().releases = [failedRelease];
  env.releaseDetail(failedRelease);
  const detailRetryBtn = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…",
  );
  expect(detailRetryBtn).toBeTruthy();
  detailRetryBtn.onclick();
  expect(detailDialog.open).toBeFalse();
  expect(modalDialog.open).toBeTrue();
  const releaseForm = modalForm;
  const releaseSubmit = modalSubmit;
  const releaseStatus = walk(releaseForm).find((n) => n.getAttribute?.("aria-live") === "polite");
  const releaseAlert = walk(releaseForm).find((n) => n.getAttribute?.("role") === "alert");
  let resolveRel!: () => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveRel = () =>
        resolve(
          Response.json(
            { result: "blocked", error: "El proyecto está en pausa." },
            { status: 409 },
          ),
        );
    });
  const relPromise = env.submitMutation(releaseForm, releaseSubmit, "release");
  expect(textOf(releaseStatus)).toContain("Encolando la release…");
  expect(walk(releaseStatus).some((n) => n.className === "spinner")).toBeTrue();
  resolveRel();
  await relPromise;
  expect(textOf(releaseAlert)).toContain("El proyecto está en pausa");
  expect(noticeEl.hidden).toBeTrue();
  expect(
    walk(releaseForm).some((n) => n.tagName === "BUTTON" && textOf(n) === "Actualizar panel"),
  ).toBeTrue();

  // --- 3. confirmReview: spinner + loading copy, refused/unavailable recoverable, 409 stale, catch ---
  const codexPR = {
    repo,
    num: 12,
    title: "Fix review modal",
    sha: "c".repeat(40),
    base: "develop",
    state: "OPEN",
    reviewAction: { kind: "codex", status: "ready" },
  };
  env.confirmReview(codexPR);
  const reviewButtons = () => walk(detailContent).filter((n) => n.tagName === "BUTTON");
  let cancelBtn = reviewButtons().find((b) => textOf(b) === "Cancelar");
  let sendBtn = reviewButtons().find((b) => textOf(b).includes("Pedir revisión"));
  const reviewStatus = walk(detailContent).find((n) => n.getAttribute("aria-live") === "polite");
  const reviewAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  expect(cancelBtn).toBeTruthy();
  expect(sendBtn).toBeTruthy();

  // 3a. Recoverable refused error: shows spinner during flight, then re-enables send & cancel, no #notice
  let resolveCodex!: () => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveCodex = () => resolve(Response.json({ csrf: "csrf-x", result: "refused" }));
    });
  const refusedRun = sendBtn.onclick();
  expect(sendBtn.disabled).toBeTrue();
  expect(cancelBtn.disabled).toBeTrue();
  expect(textOf(reviewStatus)).toContain("Enviando solicitud a Codex…");
  expect(walk(reviewStatus).some((n) => n.className === "spinner")).toBeTrue();
  resolveCodex();
  await refusedRun;
  expect(textOf(reviewAlert)).toContain("GitHub rechazó el comentario");
  expect(sendBtn.disabled).toBeFalse();
  expect(cancelBtn.disabled).toBeFalse();
  expect(textOf(cancelBtn)).toBe("Cancelar");
  expect(noticeEl.hidden).toBeTrue();

  // 3b. Stale 409: switches Cancelar -> Cerrar, offers Actualizar panel, suppresses #notice
  fetchHandler = async () => new Response("", { status: 409 });
  await sendBtn.onclick();
  expect(textOf(reviewAlert)).toContain("Cambió el PR");
  expect(cancelBtn.disabled).toBeFalse();
  expect(cancelBtn.textContent).toBe("Cerrar");
  expect(sendBtn.disabled).toBeTrue();
  expect(noticeEl.hidden).toBeTrue();
  const reviewRefreshBtn = reviewButtons().find((b) => textOf(b) === "Actualizar panel");
  expect(reviewRefreshBtn).toBeTruthy();

  // 3c. Manual review catch: loading copy "Encolando revisión…", terminal Cerrar + Actualizar panel, no #notice
  const manualPR = {
    repo,
    num: 13,
    title: "Manual review PR",
    sha: "d".repeat(40),
    base: "develop",
    state: "OPEN",
    reviewAction: { kind: "review", status: "ready" },
  };
  env.confirmReview(manualPR);
  cancelBtn = reviewButtons().find((b) => textOf(b) === "Cancelar");
  sendBtn = reviewButtons().find((b) => textOf(b).includes("Encolar revisión"));
  const manualStatus = walk(detailContent).find((n) => n.getAttribute("aria-live") === "polite");
  const manualAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  let rejectManual!: () => void;
  fetchHandler = () =>
    new Promise<Response>((_resolve, reject) => {
      rejectManual = () => reject(new Error("timeout"));
    });
  const catchRun = sendBtn.onclick();
  expect(textOf(manualStatus)).toContain("Encolando revisión…");
  rejectManual();
  await catchRun;
  expect(textOf(manualAlert)).toContain("Sin confirmación");
  expect(cancelBtn.disabled).toBeFalse();
  expect(cancelBtn.textContent).toBe("Cerrar");
  expect(sendBtn.disabled).toBeTrue();
  expect(noticeEl.hidden).toBeTrue();
  expect(reviewButtons().some((b) => textOf(b) === "Actualizar panel")).toBeTrue();

  // --- 4. conflictDialog: no env var names, HTTP 400/409 stale copy + Actualizar panel + Cerrar, catch ---
  const noKeyPR = {
    repo,
    num: 20,
    title: "Conflict without key",
    sha: "e".repeat(40),
    base: "develop",
    conflictFix: {
      result: "ready",
      models: [
        { family: "opus", provider: "Anthropic", available: false },
        { family: "gpt", provider: "OpenAI", available: false },
      ],
    },
  };
  env.conflictDialog(noKeyPR);
  const noKeyText = textOf(detailContent);
  expect(noKeyText).not.toContain("ANTHROPIC_API_KEY");
  expect(noKeyText).not.toContain("OPENAI_API_KEY");
  expect(noKeyText).toContain("No hay ningún proveedor de IA configurado en el servidor.");

  // 4a. HTTP 409 stale on POST /dashboard/conflicts
  const conflictPR = {
    repo,
    num: 21,
    title: "Conflict stale test",
    sha: "f".repeat(40),
    base: "develop",
    conflictFix: {
      result: "ready",
      models: [{ family: "opus", provider: "Anthropic", available: true }],
    },
  };
  for (const staleStatus of [400, 409]) {
    env.conflictDialog(conflictPR);
    const checkbox = walk(detailContent).find(
      (n) => n.tagName === "INPUT" && n.type === "checkbox",
    );
    const generateBtn = walk(detailContent).find(
      (n) => n.tagName === "BUTTON" && textOf(n) === "Generar propuesta",
    );
    checkbox.checked = true;
    checkbox.onchange();
    expect(generateBtn.disabled).toBeFalse();
    fetchHandler = async () => new Response("", { status: staleStatus });
    await generateBtn.onclick();
    const conflictAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
    expect(textOf(conflictAlert)).toBe(
      "El PR, los conflictos o la propuesta cambiaron. Actualizá el panel para ver el estado actual.",
    );
    const conflictButtons = walk(detailContent).filter((n) => n.tagName === "BUTTON");
    const closeBtn = conflictButtons.find((b) => textOf(b) === "Cerrar");
    const refreshBtn = conflictButtons.find((b) => textOf(b) === "Actualizar panel");
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.disabled).toBeFalse();
    expect(refreshBtn).toBeTruthy();
    expect(refreshBtn.disabled).toBeFalse();
  }

  // 4b. Network failure on POST /dashboard/conflicts shows inline alert + Cerrar + Actualizar panel
  env.conflictDialog(conflictPR);
  const cb2 = walk(detailContent).find((n) => n.tagName === "INPUT" && n.type === "checkbox");
  const gen2 = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Generar propuesta",
  );
  cb2.checked = true;
  cb2.onchange();
  fetchHandler = async () => {
    throw new Error("connection reset");
  };
  await gen2.onclick();
  const netAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  expect(textOf(netAlert)).toContain("No se pudo confirmar el estado");
  expect(
    walk(detailContent).some((n) => n.tagName === "BUTTON" && textOf(n) === "Actualizar panel"),
  ).toBeTrue();
  expect(
    walk(detailContent).some((n) => n.tagName === "BUTTON" && textOf(n) === "Cerrar"),
  ).toBeTrue();

  // --- 5. confirmMerge: spinner, unavailable recoverable retry, stale + blocked/refused/unknown inline refresh ---
  const mergePR = {
    repo,
    num: 31,
    title: "Manual merge PR",
    sha: "9".repeat(40),
    base: "develop",
    codexReview: "approved",
    canMerge: true,
  };
  env.confirmMerge(mergePR);
  const mergeButtons = () => walk(detailContent).filter((n) => n.tagName === "BUTTON");
  const mergeCancel = mergeButtons().find((b) => textOf(b) === "Cancelar");
  const mergeSubmit = mergeButtons().find((b) => textOf(b).includes("Confirmar merge"));
  const mergeStatus = walk(detailContent).find((n) => n.getAttribute("aria-live") === "polite");
  const mergeAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  expect(mergeStatus.getAttribute("role")).toBe("status");

  // 5a. unavailable: shows spinner while in flight, keeps submit enabled for retry, no #notice
  let resolveUnavailable!: () => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveUnavailable = () => resolve(Response.json({ result: "unavailable" }));
    });
  const unavailRun = mergeSubmit.onclick();
  expect(mergeSubmit.disabled).toBeTrue();
  expect(mergeCancel.disabled).toBeTrue();
  expect(textOf(mergeStatus)).toContain("Verificando el PR en GitHub…");
  expect(walk(mergeStatus).some((n) => n.className === "spinner")).toBeTrue();
  resolveUnavailable();
  await unavailRun;
  expect(textOf(mergeAlert)).toContain("No se pudo verificar el PR en GitHub");
  expect(mergeSubmit.disabled).toBeFalse();
  expect(mergeCancel.disabled).toBeFalse();
  expect(noticeEl.hidden).toBeTrue();

  // 5b. stale (409): switches Cancelar -> Cerrar, disables submit, offers Actualizar panel
  fetchHandler = async () => new Response("", { status: 409 });
  await mergeSubmit.onclick();
  expect(textOf(mergeAlert)).toContain("Actualizá el panel antes de continuar");
  expect(mergeCancel.textContent).toBe("Cerrar");
  expect(mergeSubmit.disabled).toBeTrue();
  expect(mergeButtons().some((b) => textOf(b) === "Actualizar panel")).toBeTrue();
  expect(noticeEl.hidden).toBeTrue();

  // 5c. blocked / refused / unknown: shows inline Actualizar panel button and no #notice while open
  for (const outcome of ["blocked", "refused", "unknown"]) {
    env.confirmMerge(mergePR);
    const submitBtn = mergeButtons().find((b) => textOf(b).includes("Confirmar merge"));
    fetchHandler = async () => Response.json({ result: outcome });
    await submitBtn.onclick();
    const alertBox = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
    expect(textOf(alertBox).length).toBeGreaterThan(0);
    expect(submitBtn.disabled).toBeTrue();
    expect(mergeButtons().some((b) => textOf(b) === "Actualizar panel")).toBeTrue();
    expect(noticeEl.hidden).toBeTrue();
  }

  // --- 6. resolutionDialog: action menu (observe) + confirmation view spinner, stale refresh, no duplicate #notice ---
  const resPR = {
    repo,
    num: 42,
    title: "Blocked PR",
    sha: "8".repeat(40),
    base: "develop",
    resolution: { status: "blocked", batch: "b-res", astra: "", stopped: false },
  };
  env.resolutionDialog(resPR);
  const observeBtn = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n).includes("Pasar a observación"),
  );
  const resStatus = walk(detailContent).find((n) => n.getAttribute("aria-live") === "polite");
  const resAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  let resolveObserve!: () => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveObserve = () => resolve(new Response("", { status: 409 }));
    });
  const observeRun = observeBtn.onclick();
  expect(textOf(resStatus)).toContain("Pasando el PR a observación…");
  expect(walk(resStatus).some((n) => n.className === "spinner")).toBeTrue();
  resolveObserve();
  await observeRun;
  expect(textOf(resAlert)).toContain("Actualizá el panel");
  expect(observeBtn.disabled).toBeTrue();
  for (const btn of walk(detailContent).filter(
    (n) => n.tagName === "BUTTON" && String(n.className).includes("resolution-option"),
  )) {
    expect(btn.disabled).toBeTrue();
  }
  const resRefreshBtn = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Actualizar panel",
  );
  expect(resRefreshBtn).toBeTruthy();
  expect(resRefreshBtn.className).toContain("primary");
  expect(noticeEl.hidden).toBeTrue();

  // Network error while #detail is open suppresses #notice and locks option buttons; when closed routes to #notice
  env.resolutionDialog(resPR);
  const observeBtnTimeout = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n).includes("Pasar a observación"),
  );
  const resAlertTimeout = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  fetchHandler = async () => {
    throw new Error("resolve timeout");
  };
  await observeBtnTimeout.onclick();
  expect(textOf(resAlertTimeout)).toContain("Sin confirmación");
  expect(observeBtnTimeout.disabled).toBeTrue();
  expect(noticeEl.hidden).toBeTrue();

  env.resolutionDialog(resPR);
  const observeBtnClosed = walk(detailContent).find(
    (n) => n.tagName === "BUTTON" && textOf(n).includes("Pasar a observación"),
  );
  let failClosedResolve!: () => void;
  fetchHandler = () =>
    new Promise<Response>((_resolve, reject) => {
      failClosedResolve = () => reject(new Error("offline"));
    });
  const closedResolveRun = observeBtnClosed.onclick();
  detailDialog.close();
  failClosedResolve();
  await closedResolveRun;
  expect(noticeEl.hidden).toBeFalse();
  expect(noticeEl.firstElementChild.textContent).toContain("Sin confirmación");
  env.clearNotice();

  // --- 7. Manual release #modal: guards #cancel + #submit + #target, spinner, role="alert", inline refresh closes #modal ---
  getEl("new").onclick();
  expect(modalDialog.open).toBeTrue();
  const modalStatus = walk(modalForm).find((n) => n.getAttribute?.("aria-live") === "polite");
  const modalAlert = walk(modalForm).find((n) => n.getAttribute?.("role") === "alert");
  expect(modalStatus).toBeTruthy();
  expect(modalAlert).toBeTruthy();
  const initialWarning = modalWarning.textContent;
  let resolveModalRel!: () => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveModalRel = () =>
        resolve(
          Response.json(
            { result: "blocked", error: "El proyecto está en pausa." },
            { status: 409 },
          ),
        );
    });
  const modalRelRun = env.submitMutation(modalForm, modalSubmit, "release");
  expect(modalCancel.disabled).toBeTrue();
  expect(modalSubmit.disabled).toBeTrue();
  expect(modalTarget.disabled).toBeTrue();
  expect(textOf(modalStatus)).toContain("Encolando la release…");
  expect(walk(modalStatus).some((n) => n.className === "spinner")).toBeTrue();
  resolveModalRel();
  await modalRelRun;
  expect(modalCancel.disabled).toBeFalse();
  expect(modalTarget.disabled).toBeTrue();
  expect(textOf(modalAlert)).toContain("El proyecto está en pausa");
  expect(modalWarning.textContent).toBe(initialWarning);
  expect(noticeEl.hidden).toBeTrue();
  const modalRefreshBtn = walk(modalForm).find(
    (n) => n.tagName === "BUTTON" && textOf(n) === "Actualizar panel",
  );
  expect(modalRefreshBtn).toBeTruthy();
  const prevModalRefresh = refreshCount;
  modalRefreshBtn.onclick();
  expect(modalDialog.open).toBeFalse();
  expect(refreshCount).toBe(prevModalRefresh + 1);
  expect(reloadCount).toBe(0);
});

test("initial filtered or paginated list load failure renders inline error state with guarded retry and accurate banner copy", async () => {
  const initial = sampleSnapshot();
  const example = initial._allRows[0];
  const rows = Array.from({ length: 25 }, (_, i) => ({
    ...example,
    repo,
    num: 300 + i,
    state: "OPEN",
    integrated: false,
    conflict: false,
    resolution: { status: "blocked", stopped: false },
  }));
  initial._allRows = rows;
  initial.rows = rows.slice(0, 10);
  initial.rowsTotal = rows.length;
  initial.unmergedTotal = rows.length;
  initial.unblockCount = rows.length;

  let failFetch = true;
  let fetchCount = 0;
  const h = createPanelHarness(initial, {
    hash: "#prs",
    search: `?repo=${encodeURIComponent(repo)}&page=2`,
    manualTimers: true,
    fetchImpl: async (url) => {
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/prs") {
        fetchCount++;
        if (failFetch) return new Response("error", { status: 500 });
        return Response.json(queryPRs(rows, initial._allBatches, u.searchParams));
      }
      return Response.json(initial);
    },
  });

  // Allow the initial display() -> displayList() promise to settle.
  await new Promise((r) => setTimeout(r, 0));
  expect(fetchCount).toBe(1);

  // Inline error state is rendered inside #list using .empty and .empty-actions.
  const listChildren = h.elements.get("list").children;
  expect(listChildren).toHaveLength(1);
  const emptyBox = listChildren[0];
  expect(emptyBox.className).toBe("empty");
  expect(emptyBox.children[0].tagName).toBe("SVG");
  expect(emptyBox.children[1].tagName).toBe("H3");
  expect(emptyBox.children[1].children).toEqual(["No se pudo cargar la lista."]);
  const actionsBox = emptyBox.children[2];
  expect(actionsBox.className).toBe("empty-actions flex");
  const inlineRetry = actionsBox.children[0];
  expect(inlineRetry.tagName).toBe("BUTTON");
  expect(inlineRetry.type).toBe("button");
  expect(inlineRetry.getAttribute("aria-label")).toBe("Reintentar");
  expect(inlineRetry.children).toEqual(["Reintentar"]);

  // Pagination footer and controls reflect empty/uncommitted state even with page=2 in URL.
  expect(h.api.getPage()).toBe(2);
  expect(h.elements.get("count").textContent).toBe("Sin datos");
  expect(h.elements.get("page").textContent).toBe("–");
  expect(h.elements.get("prev").disabled).toBeTrue();
  expect(h.elements.get("next").disabled).toBeTrue();
  expect(h.elements.get("unblock").hidden).toBeTrue();
  expect(h.elements.get("unblock").disabled).toBeFalse();
  expect(h.elements.get("list").getAttribute("aria-busy")).toBeNull();

  // Banner uses accurate initial-load error copy instead of stale-data copy.
  const noticeEl = h.elements.get("notice");
  expect(noticeEl.hidden).toBeFalse();
  expect(noticeEl.dataset.sync).toBe("error");
  expect(noticeEl.firstElementChild.textContent).toBe("No se pudo cargar la lista.");
  expect(noticeEl.querySelector(".notice-action")).not.toBeNull();

  // Guard: clicking the inline retry button after switching to another tab must do nothing.
  h.location.hash = "#releases";
  inlineRetry.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(fetchCount).toBe(1);

  // Returning to the failed hash and clicking inline Reintentar recovers the list.
  h.location.hash = "#prs";
  failFetch = false;
  inlineRetry.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(fetchCount).toBe(2);
  expect(h.elements.get("count").textContent).toContain("de 25 PRs");
  expect(h.elements.get("page").textContent).toBe("3 / 3");
  expect(h.elements.get("prev").disabled).toBeFalse();
  expect(h.elements.get("next").disabled).toBeTrue();
  expect(h.elements.get("unblock").hidden).toBeFalse();
  expect(noticeEl.hidden).toBeTrue();
});

test("submitMutation csrf_mismatch recovery syncs dataEtag for subsequent refresh() calls", async () => {
  const initial = sampleSnapshot();
  initial.csrf = "csrf-v1";
  const seenDataHeaders: Array<string | null> = [];
  let dataVersion: string | null = 'W/"data-v1"';
  let currentCsrf = "csrf-v1";

  class FakeFormData {
    private entries: [string, string][];
    constructor(form: { fields: () => [string, string][] }) {
      this.entries = form.fields();
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  const h = createPanelHarness(initial, {
    manualTimers: true,
    formData: FakeFormData,
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const u = new URL(url, origin);
      if (u.pathname === "/dashboard/data") {
        const ifNoneMatch = headers.get("if-none-match");
        seenDataHeaders.push(ifNoneMatch);
        if (dataVersion && ifNoneMatch === dataVersion) {
          return new Response(null, {
            status: 304,
            headers: { ETag: dataVersion, "Cache-Control": "private, no-cache" },
          });
        }
        const responseHeaders: Record<string, string> = {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-cache",
        };
        if (dataVersion) responseHeaders.ETag = dataVersion;
        return new Response(JSON.stringify({ ...initial, csrf: currentCsrf }), {
          status: 200,
          headers: responseHeaders,
        });
      }
      if (u.pathname === "/dashboard/worker") {
        return Response.json(
          { error: "La sesión cambió.", code: "csrf_mismatch" },
          { status: 403 },
        );
      }
      return new Response("{}", { status: 200 });
    },
  });

  // Prime dataEtag with W/"data-v1" via refresh().
  await h.api.refresh();
  expect(seenDataHeaders).toEqual([null]);
  seenDataHeaders.length = 0;

  // Trigger csrf_mismatch recovery where /dashboard/data returns a new ETag W/"data-v2".
  currentCsrf = "csrf-v2";
  dataVersion = 'W/"data-v2"';
  const workerBtn = { disabled: false };
  const workerForm = {
    dataset: {} as Record<string, string>,
    isConnected: true,
    getAttribute: () => "/dashboard/worker",
    querySelectorAll: () => [workerBtn],
    fields: (): [string, string][] => [
      ["action", "save"],
      ["revision", "0"],
      ["csrf", h.api.getData().csrf],
    ],
  };
  await h.api.submitMutation(workerForm, workerBtn, "worker");
  expect(h.api.getData().csrf).toBe("csrf-v2");
  expect(seenDataHeaders).toEqual([null]);
  seenDataHeaders.length = 0;

  // Next refresh() must send the recovered ETag W/"data-v2" rather than stale W/"data-v1".
  await h.api.refresh();
  expect(seenDataHeaders).toEqual(['W/"data-v2"']);
  seenDataHeaders.length = 0;

  // Trigger csrf_mismatch recovery where /dashboard/data omits ETag -> dataEtag resets to null.
  currentCsrf = "csrf-v3";
  dataVersion = null;
  await h.api.submitMutation(workerForm, workerBtn, "worker");
  expect(h.api.getData().csrf).toBe("csrf-v3");
  expect(seenDataHeaders).toEqual([null]);
  seenDataHeaders.length = 0;

  // Next refresh() must not send any If-None-Match header.
  await h.api.refresh();
  expect(seenDataHeaders).toEqual([null]);
});

test("only the authenticated PR detail includes the current scope explanation", async () => {
  const { panel, send, login } = setup();
  const db = panel.worker.q.db;
  const sha = "a".repeat(40),
    base = "b".repeat(40),
    reason = "Se alteran los permisos de los usuarios.";
  const route = "/pr?repo=" + repo + "&num=37";
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    37,
    JSON.stringify({
      repo,
      num: 37,
      sha,
      state: "OPEN",
      base: "develop",
      scope: { status: "ok" },
      updated: new Date().toISOString(),
      title: "PR",
    }),
  ]);
  db.run("INSERT INTO astra_scope VALUES('d','manual',?,NULL)", [Date.now()]);
  db.run("INSERT INTO astra_scope_details VALUES('d',?,37,?,?,?,'Astra',?)", [
    repo,
    sha,
    base,
    Date.now(),
    reason,
  ]);
  expect((await send(route)).status).toBe(401);
  expect((await send("/data")).status).toBe(401);
  await login();
  expect(await (await send(route)).json()).toMatchObject({
    scopeDecision: { verdict: "manual", model: "Astra", reason, base },
  });
  expect((await (await send("/data")).json()).rows[0]).toMatchObject({
    num: 37,
    eligibility: {
      status: "excluded",
      source: "worker",
      reasons: ["astra-manual"],
      astraReason: reason,
      astraModel: "Astra",
    },
    processing: { status: "manual" },
  });
  db.run("UPDATE metrics SET data=json_set(data,'$.sha',?) WHERE num=37", [base]);
  expect(await (await send(route)).text()).not.toContain(reason);
  expect(await (await send("/data")).text()).not.toContain(reason);
});

test("PR table and detail modal show manual fallback controls and copy for handed-off Loop PRs while keeping transient waits automatic", async () => {
  const reviewRow = {
    repo: "stitch-orchestrator",
    num: 501,
    title: "Sensitive Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "1".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopManual: true,
    loopBlock: "La evaluación del diff no autorizó el procesamiento automático.",
    processing: {
      status: "manual",
      reason: "La evaluación del diff no autorizó el procesamiento automático.",
    },
    reviewAction: { kind: "codex", status: "ready" },
    canMerge: false,
  };
  const mergeRow = {
    repo: "stitch-orchestrator",
    num: 502,
    title: "Protected biome Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "2".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopManual: true,
    loopBlock: "El cambio de biome.json supera las declaraciones globales de la interfaz.",
    processing: {
      status: "manual",
      reason: "El cambio de biome.json supera las declaraciones globales de la interfaz.",
    },
    codexReview: "APPROVED",
    canMerge: true,
  };
  const transientRow = {
    repo: "stitch-orchestrator",
    num: 503,
    title: "Refreshing Loop PR",
    canRecheckLoop: true,
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "3".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopBlock: "Esperando la actualización de la rama con develop y el nuevo CI.",
    processing: {
      status: "blocked",
      reason: "Esperando la actualización de la rama con develop y el nuevo CI.",
    },
    canMerge: false,
  };
  const manualReasonRow = {
    repo: "stitch-orchestrator",
    num: 504,
    title: "Inconclusive Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "4".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopManual: true,
    loopBlock: "La segunda opinión no confirmó la aprobación. Se espera un nuevo commit.",
    processing: {
      status: "manual",
      reason: "La segunda opinión no confirmó la aprobación. Se espera un nuevo commit.",
    },
    codexReview: "COMMENTED",
    canMerge: false,
  };
  const rows = [reviewRow, mergeRow, manualReasonRow, transientRow];
  const snap = sampleSnapshot({
    repos: [repo],
    prRepos: [repo, "stitch-orchestrator"],
    batchRepos: [repo],
    batches: [],
    rows,
  });
  const h = createPanelHarness(snap, {
    hash: "#prs",
    fetchImpl: async (url: string) => {
      if (url.includes("/pr?")) {
        const num = Number(new URL(url, "https://stitch.test").searchParams.get("num"));
        const pr = rows.find((r) => r.num === num);
        return Response.json({ pr, batch: null, scopeDecision: null });
      }
      return Response.json({
        items: rows,
        total: rows.length,
        page: 0,
        pages: 1,
        pageSize: 10,
        processingCounts: { "": 4, eligible: 0, active: 0, blocked: 1, manual: 3, closed: 0 },
      });
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  const list = h.elements.get("list");
  const prRows = collectNodes(
    list,
    (el) =>
      el.className.split(" ").includes("pr-row") && !el.className.split(" ").includes("columns"),
  );
  expect(prRows).toHaveLength(4);

  // Handed-off PR #501 (review ready) exposes "Pedir a Codex" instead of "Merge automático".
  expect(nodeText(prRows[0])).toContain("Pedir a Codex");
  expect(nodeText(prRows[0])).not.toContain("Merge automático");

  // Handed-off PR #502 (Codex approved) exposes the manual "Mergear" button.
  expect(nodeText(prRows[1])).toContain("Mergear");
  expect(nodeText(prRows[1])).not.toContain("Merge automático");

  // Handed-off PR #504 (no reviewAction/canMerge) shows "Merge manual" instead of "Merge automático".
  expect(nodeText(prRows[2])).toContain("Merge manual");
  expect(nodeText(prRows[2])).not.toContain("Merge automático");

  // Transient wait PR #503 stays in "Merge automático".
  expect(nodeText(prRows[3])).toContain("Merge automático");

  // Inspect PR detail modal for each row.
  const openDetail = async (rowEl: any) => {
    const moreBtn = collectNodes(
      rowEl,
      (el) => el.tagName === "BUTTON" && el.className.split(" ").includes("more"),
    )[0];
    expect(moreBtn).toBeDefined();
    moreBtn.onclick();
    await new Promise((r) => setTimeout(r, 0));
    return nodeText(h.elements.get("detail-content"));
  };

  const reviewDetail = await openDetail(prRows[0]);
  expect(reviewDetail).toContain("La evaluación del diff no autorizó el procesamiento automático.");
  expect(reviewDetail).toContain("Pedir a Codex");
  expect(reviewDetail).toContain("El merge requiere tu confirmación.");
  expect(reviewDetail).not.toContain("El worker verifica la revisión y los dos controles de CI");

  const mergeDetail = await openDetail(prRows[1]);
  expect(mergeDetail).toContain(
    "El cambio de biome.json supera las declaraciones globales de la interfaz.",
  );
  expect(mergeDetail).toContain("Mergear");
  expect(mergeDetail).toContain("El merge requiere tu confirmación.");
  expect(mergeDetail).not.toContain("El worker verifica la revisión y los dos controles de CI");

  const manualReasonDetail = await openDetail(prRows[2]);
  expect(manualReasonDetail).toContain(
    "La segunda opinión no confirmó la aprobación. Se espera un nuevo commit.",
  );
  expect(manualReasonDetail).toContain("El merge requiere tu confirmación.");
  expect(manualReasonDetail).not.toContain(
    "El worker verifica la revisión y los dos controles de CI",
  );

  const transientDetail = await openDetail(prRows[3]);
  expect(transientDetail).toContain(
    "Esperando la actualización de la rama con develop y el nuevo CI.",
  );
  expect(transientDetail).toContain("Loops verifica la tarea de Stitch");
  expect(transientDetail).toContain("Volver a verificar");
  expect(transientDetail).not.toContain("El merge requiere tu confirmación.");
  expect(transientDetail).not.toContain("Pedir a Codex");
  expect(transientDetail).not.toContain("Mergear");
});

test("Loops #loop-alerts renders active dismissal failures with Stitch links without disabling pending controls", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    automation: { [repo]: { enabled: true, astra: true } },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        at: Date.now(),
        githubAt: Date.now(),
        githubStale: false,
        goals: [{ id: "g1", title: "Loop A" }],
        solutions: [
          {
            id: "s1",
            key: "k1",
            title: "Solución pendiente",
            problem: "Sugerencia fallida al descartar",
            summary: "Resumen",
            goals: ["g1"],
            insights: ["ins-1"],
            rank: 1,
            risk: "LOW",
            size: "SMALL",
            updated: 100,
            advice: { verdict: "reject", reason: "Duplicada" },
          },
          {
            id: "s2",
            key: "k2",
            title: "Otra solución lista",
            problem: "Sugerencia independiente",
            summary: "Resumen 2",
            goals: ["g1"],
            insights: ["ins-2"],
            rank: 1,
            risk: "LOW",
            size: "SMALL",
            updated: 90,
            advice: { verdict: "suggest", reason: "Lista para iniciar" },
          },
        ],
        tasks: [],
        dismissals: [],
        dismissalErrors: [
          {
            insight: "ins-1",
            title: "Sugerencia fallida al descartar",
            goals: ["g1"],
            error: "Stitch rechazó el descarte.",
            state: "REFUSED",
            at: Date.now(),
          },
        ],
      },
    ],
  };
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  const alertsEl = get("loop-alerts");
  expect(text(alertsEl)).toContain(repo);
  expect(text(alertsEl)).toContain("Sugerencia fallida al descartar");
  expect(text(alertsEl)).toContain("Stitch rechazó el descarte.");
  const alertLink = nodes(alertsEl).find((n) => n.tagName === "A");
  expect(alertLink).toBeTruthy();
  expect(alertLink.href).toBe(
    `https://stitch.google.com/loop/franprince/${repo}/loops/g1/insights/ins-1`,
  );
  // Pending controls in #loop-list remain enabled because p.ready is still true.
  const checkboxes = nodes(get("loop-list")).filter(
    (n) => n.tagName === "INPUT" && n.type === "checkbox",
  );
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes.every((c) => !c.disabled)).toBeTrue();
  const startBtns = nodes(get("loop-list")).filter(
    (n) => n.tagName === "BUTTON" && text(n).includes("Iniciar"),
  );
  expect(startBtns).toHaveLength(2);
  expect(startBtns.every((b) => !b.disabled)).toBeTrue();
});

test("Loops History tab includes Dismissed toggle with search, loop filtering, badges, Stitch links, detail modal, and focus preservation", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const now = Date.now();
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    automation: { [repo]: { enabled: true, astra: true } },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        at: now,
        githubAt: now,
        githubStale: false,
        goals: [
          { id: "g1", title: "Loop Alfa" },
          { id: "g2", title: "Loop Beta" },
        ],
        solutions: [],
        tasks: [
          {
            id: "t1",
            title: "Tarea completada",
            state: "COMPLETED",
            goals: ["g1"],
            insights: ["i-task"],
            updated: now - 1000,
            archived: false,
          },
        ],
        dismissals: [
          {
            insight: "ins-sent",
            title: "Optimizar caché duplicada",
            goals: ["g1"],
            reason: "El título coincide con un PR integrado.",
            created: now - 2000,
            state: "SENT",
          },
          {
            insight: "ins-refused",
            title: "Cambiar permisos de sesión",
            goals: ["g2"],
            reason: "Astra · Redundante con el cambio actual.",
            created: now - 500,
            state: "REFUSED",
          },
        ],
        dismissalErrors: [],
      },
    ],
  };
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  // Auto-selected Historial tab (no pending, active, or ready-for-review tasks).
  expect(get("loop-tabs").children[3].getAttribute("aria-pressed")).toBe("true");
  const dismissedToggle = nodes(get("loop-history")).find(
    (n) => n.dataset?.focusKey === "loop-history-dismissed",
  );
  expect(dismissedToggle).toBeTruthy();
  expect(text(dismissedToggle)).toBe("Descartadas (2)");

  dismissedToggle.focus();
  dismissedToggle.click();
  expect(h.document.activeElement.dataset?.focusKey).toBe("loop-history-dismissed");
  expect(get("loop-metric").textContent).toBe("Sugerencias descartadas");
  expect(get("loop-count").textContent).toBe("2 sugerencias");

  const listText = text(get("loop-list"));
  expect(listText).toContain("Cambiar permisos de sesión");
  expect(listText).toContain("Optimizar caché duplicada");
  expect(listText).toContain("Loop Alfa");
  expect(listText).toContain("Loop Beta");
  expect(listText).toContain("El título coincide con un PR integrado.");
  expect(listText).toContain("Descartada");
  expect(listText).toContain("Rechazada");

  const stitchLinks = nodes(get("loop-list")).filter((n) => n.tagName === "A");
  expect(stitchLinks.map((a) => a.href)).toEqual([
    `https://stitch.google.com/loop/franprince/${repo}/loops/g2/insights/ins-refused`,
    `https://stitch.google.com/loop/franprince/${repo}/loops/g1/insights/ins-sent`,
  ]);

  // Search filters dismissed suggestions by reason/status/title.
  get("loop-search").value = "caché";
  get("loop-search").oninput();
  expect(get("loop-count").textContent).toBe("1 sugerencia");
  expect(text(get("loop-list"))).toContain("Optimizar caché duplicada");
  expect(text(get("loop-list"))).not.toContain("Cambiar permisos de sesión");
  get("loop-search").value = "";
  get("loop-search").oninput();

  // Sidebar loop filter narrows dismissed suggestions by goal while preserving Dismissed view.
  const loopBeta = nodes(get("loop-groups")).find(
    (n) => n.dataset?.focusKey === `loop-group:${repo}/g2`,
  );
  loopBeta.click();
  expect(get("loop-metric").textContent).toBe("Sugerencias descartadas");
  expect(get("loop-count").textContent).toBe("1 sugerencia");
  expect(text(get("loop-list"))).toContain("Cambiar permisos de sesión");
  expect(text(get("loop-list"))).not.toContain("Optimizar caché duplicada");

  // Clicking a dismissed row opens detail modal with reason and Stitch link.
  const rowBtn = nodes(get("loop-list")).find((n) => n.className === "loop-name");
  rowBtn.click();
  expect(get("detail").open).toBeTrue();
  expect(text(get("detail-content"))).toContain("Cambiar permisos de sesión");
  expect(text(get("detail-content"))).toContain("Astra · Redundante con el cambio actual.");
  const modalLink = nodes(get("detail-content")).find((n) => n.tagName === "A");
  expect(modalLink?.href).toBe(
    `https://stitch.google.com/loop/franprince/${repo}/loops/g2/insights/ins-refused`,
  );
});

test("POST /dashboard/retry-scope enforces auth, CSRF, SHA revision, protects confirmed manual verdicts, and wakes worker on error retry", async () => {
  const { panel, send, login } = setup();
  const db = panel.worker.q.db;
  const sha = "a".repeat(40),
    base = "b".repeat(40),
    otherSha = "c".repeat(40);
  let woke = 0;
  panel.wake = () => {
    woke++;
  };
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    41,
    JSON.stringify({
      repo,
      num: 41,
      sha,
      state: "OPEN",
      base: "develop",
      scope: { status: "ok" },
      updated: new Date().toISOString(),
      title: "PR 41",
    }),
  ]);
  db.run("INSERT INTO astra_scope VALUES('err-1','error',?,NULL)", [Date.now()]);
  db.run("INSERT INTO astra_scope_details VALUES('err-1',?,41,?,?,?,'Astra',?)", [
    repo,
    sha,
    base,
    Date.now(),
    "No se pudo confirmar la evaluación del modelo.",
  ]);
  db.run("INSERT INTO pr_eligibility VALUES(?,?,?,?,?)", [
    repo,
    41,
    sha,
    JSON.stringify({ status: "excluded", source: "worker", reasons: ["astra-error"] }),
    Date.now(),
  ]);

  // Unauthenticated POST is rejected.
  expect((await send("/retry-scope", { repo, pr: "41", sha, csrf: "bad" })).status).toBe(403);

  await login();
  let { csrf } = (await (await send("/data")).json()) as { csrf: string };
  // Processing status distinguishes provider error from manual sensitivity block.
  const detailBefore = await (await send("/pr?repo=" + repo + "&num=41")).json();
  expect(detailBefore.scopeDecision).toMatchObject({ verdict: "error", model: "Astra" });
  expect(detailBefore.pr.processing).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("error del proveedor"),
  });

  // Stale SHA returns 409 without waking worker.
  expect((await send("/retry-scope", { repo, pr: "41", sha: otherSha, csrf })).status).toBe(409);
  expect(woke).toBe(0);

  // Valid retry clears failed state, updates eligibility to astra-pending, rotates CSRF, and wakes worker.
  const ok = await send("/retry-scope", { repo, pr: "41", sha, csrf });
  expect(ok.status).toBe(200);
  const okBody = (await ok.json()) as { result: string; csrf: string };
  expect(okBody.result).toBe("retried");
  expect(typeof okBody.csrf).toBe("string");
  expect(okBody.csrf).not.toBe(csrf);
  csrf = okBody.csrf;
  expect(woke).toBe(1);
  expect(panel.worker.scopeDecision(repo, 41, sha)).toBeNull();
  expect(panel.worker.eligibility().get(repo + ":41:" + sha)).toMatchObject({
    status: "waiting",
    reason: "astra-pending",
  });

  // Confirmed manual verdict exposes persisted astraReason in processing and rejects manual retry with 409.
  const manualReason = "Cambia la lógica de autenticación y permisos.";
  db.run("INSERT INTO astra_scope VALUES('man-1','manual',?,NULL)", [Date.now()]);
  db.run("INSERT INTO astra_scope_details VALUES('man-1',?,41,?,?,?,'Astra',?)", [
    repo,
    sha,
    base,
    Date.now(),
    manualReason,
  ]);
  db.run("INSERT OR REPLACE INTO pr_eligibility VALUES(?,?,?,?,?)", [
    repo,
    41,
    sha,
    JSON.stringify({
      status: "excluded",
      source: "worker",
      reasons: ["astra-manual"],
      astraReason: manualReason,
    }),
    Date.now(),
  ]);
  const manualDetail = await (await send("/pr?repo=" + repo + "&num=41")).json();
  expect(manualDetail.pr.processing).toMatchObject({
    status: "manual",
    reason: expect.stringContaining(manualReason),
  });
  expect((await send("/retry-scope", { repo, pr: "41", sha, csrf })).status).toBe(409);
  expect(woke).toBe(1);
});

test("PR detail UI renders distinct copy and retry control for Astra provider errors vs confirmed manual reasons", async () => {
  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("t"), "n");
  const code = extractDashboardScript(html);
  const makeNode = (tag: string): any => ({
    tagName: tag.toUpperCase(),
    children: [] as any[],
    dataset: {},
    style: {},
    value: "",
    title: "",
    selectedOptions: [{ text: "" }],
    parentElement: { hidden: false },
    attrs: new Map<string, string>(),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
    removeAttribute(k: string) {
      this.attrs.delete(k);
    },
    hasAttribute(k: string) {
      return this.attrs.has(k);
    },
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    },
    get lastElementChild() {
      return this.children[this.children.length - 1];
    },
    append(...items: any[]) {
      this.children.push(...items.filter((x) => x != null && x !== false));
    },
    replaceChildren(...items: any[]) {
      this.children = items.filter((x) => x != null && x !== false);
    },
    querySelector: () => makeNode("div"),
    querySelectorAll: () => [],
    add() {},
    focus() {},
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    get textContent(): string {
      return this.children
        .map((c: any) =>
          typeof c === "string" || typeof c === "number" ? String(c) : c.textContent,
        )
        .join(" ");
    },
    set textContent(v: string) {
      this.children = [v];
    },
  });
  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeNode("div"));
    return elements.get(id);
  };
  getEl("unblock").append(makeNode("span"));
  const doc: any = {
    hidden: false,
    activeElement: { isConnected: true },
    getElementById: getEl,
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const fn = new Function(
    "document",
    "window",
    "location",
    "history",
    "Option",
    "setInterval",
    "setTimeout",
    "clearTimeout",
    "fetch",
    code +
      "\nreturn { reason, prDetail: (pr,scopeDecision) => renderPRDetail({pr,scopeDecision}), data };",
  );
  const api = fn(
    doc,
    { scrollTo: () => {} },
    { hash: "", search: "", replace: () => {}, reload: () => {} },
    { replaceState: () => {} },
    function Option(text: string, value: string) {
      return { text, value };
    },
    () => 0,
    () => 0,
    () => {},
    async () => Response.json({}),
  );
  const basePR = {
    repo,
    num: 55,
    title: "Test PR",
    state: "OPEN",
    base: "develop",
    sha: "a".repeat(40),
    updated: new Date().toISOString(),
    draft: false,
    conflict: false,
    integrated: false,
  };
  const errPR = {
    ...basePR,
    eligibility: { status: "excluded", source: "worker", reasons: ["astra-error"] },
    processing: {
      status: "blocked",
      reason:
        "No se pudo confirmar la evaluación de Astra por un error del proveedor. Podés reintentarla manualmente.",
    },
  };
  expect(api.reason(errPR).textContent).toContain("Error de Astra");
  expect(api.reason(errPR).textContent).toContain("Error al consultar Astra");
  api.prDetail(errPR, {
    verdict: "error",
    model: "Astra",
    base: "b".repeat(40),
    updated: Date.now(),
    reason: "No se pudo confirmar la evaluación del modelo.",
  });
  const errDetailText = getEl("detail-content").textContent;
  expect(errDetailText).toContain("Error del proveedor");
  expect(errDetailText).toContain("Reintentar evaluación de Astra");

  const manualReason = "Modifica el aislamiento entre cuentas de clientes.";
  const manualPR = {
    ...basePR,
    eligibility: {
      status: "excluded",
      source: "worker",
      reasons: ["astra-manual"],
      astraReason: manualReason,
    },
    processing: {
      status: "manual",
      reason: "Astra solicitó revisión manual: " + manualReason,
    },
  };
  expect(api.reason(manualPR).textContent).toContain("Revisión manual");
  api.prDetail(manualPR, {
    verdict: "manual",
    model: "Astra",
    base: "b".repeat(40),
    updated: Date.now(),
    reason: manualReason,
  });
  const manualDetailText = getEl("detail-content").textContent;
  expect(manualDetailText).toContain(manualReason);
  expect(manualDetailText).not.toContain("Reintentar evaluación de Astra");
});

test("pending Loop rows prioritize automation-selected alternative and pre-select it in confirmation modal", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const now = Date.now();
  const makeSolution = (
    key: string,
    rank: number,
    insights: string[],
    verdict: "suggest" | "review" | "reject",
    title: string,
    problem: string,
    automatic?: string,
  ) => ({
    key,
    rank,
    title,
    problem,
    summary: "Resumen " + key,
    goals: ["g1"],
    insights,
    updated: 100 - rank,
    risk: "HIGH",
    advice: { verdict, reason: "Detalle " + key },
    ...(automatic ? { automatic } : {}),
  });

  const autoNote = "Inicio automático · Astra · Menor riesgo.";
  const evalNote = "En evaluación · Pendiente de Astra";
  const waitNote = "En espera · Esperando cupo";

  let currentBoard = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [{ id: "g1", title: "Loop A" }],
        solutions: [
          makeSolution("k1", 1, ["i1"], "review", "Opción 1 (rank 1)", "Problema auto"),
          makeSolution("k2", 2, ["i1"], "review", "Opción 2 (elegida)", "Problema auto", autoNote),
          makeSolution("n2", 2, ["i2"], "review", "No-start rank 2", "Problema eval", evalNote),
          {
            ...makeSolution(
              "n1",
              1,
              ["i2"],
              "review",
              "No-start rank 1",
              "Problema eval",
              evalNote,
            ),
            advice: { verdict: "review", reason: "Este objetivo tiene un PR abierto.", pr: 55 },
            sharedGoalPR: true,
          },
          makeSolution("a1", 1, ["i3"], "review", "Advice review", "Problema advice", waitNote),
          makeSolution("a2", 2, ["i3"], "suggest", "Advice suggest", "Problema advice", waitNote),
        ],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(currentBoard) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...(el?.children ?? []).filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  const rows = get("loop-list").children;
  expect(rows).toHaveLength(3);

  const autoRow = rows.find((r: any) => text(r).includes("Problema auto"));
  expect(autoRow).toBeDefined();
  expect(text(autoRow)).toContain("Opción 2 (elegida)");
  expect(text(autoRow)).toContain(autoNote);

  const autoStartBtn = nodes(autoRow).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Iniciar Problema auto",
  );
  autoStartBtn.click();
  const modalSelect = nodes(get("detail-content")).find(
    (n) => n.tagName === "SELECT" && n.name === "pick",
  );
  expect(modalSelect.value).toBe("k2");
  expect(text(get("detail-content"))).toContain(autoNote);

  const evalRow = rows.find((r: any) => text(r).includes("Problema eval"));
  expect(evalRow).toBeDefined();
  expect(text(evalRow)).toContain("No-start rank 1");
  expect(text(evalRow)).toContain(evalNote);
  expect(text(evalRow)).toContain("Mismo objetivo");
  expect(text(evalRow)).toContain("#55");
  expect(text(evalRow)).not.toContain("Revisar");

  const evalStartBtn = nodes(evalRow).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Iniciar Problema eval",
  );
  evalStartBtn.click();
  const evalSelect = nodes(get("detail-content")).find(
    (n) => n.tagName === "SELECT" && n.name === "pick",
  );
  expect(evalSelect.value).toBe("n1");

  const adviceRow = rows.find((r: any) => text(r).includes("Problema advice"));
  expect(adviceRow).toBeDefined();
  expect(text(adviceRow)).toContain("Advice suggest");
  expect(text(adviceRow)).toContain(waitNote);

  // Close the confirmation modal before testing refresh reconciliation.
  get("detail").close();

  // If a user checks the rank-1 option before automation selects a lower-ranked option,
  // refreshing drops the stale pick key instead of keeping the superseded option checked.
  currentBoard = {
    ...currentBoard,
    projects: [
      {
        ...currentBoard.projects[0],
        solutions: [
          makeSolution("k1", 1, ["i1"], "review", "Opción 1 (rank 1)", "Problema auto"),
          makeSolution("k2", 2, ["i1"], "review", "Opción 2 (elegida)", "Problema auto"),
        ],
      },
    ],
  };
  await h.api.refresh();
  const beforeCheckbox = nodes(get("loop-list")).find(
    (n) => n.tagName === "INPUT" && n.type === "checkbox",
  );
  beforeCheckbox.checked = true;
  beforeCheckbox.onchange();
  expect(get("loop-selection").hidden).toBe(false);

  currentBoard = {
    ...currentBoard,
    projects: [
      {
        ...currentBoard.projects[0],
        solutions: [
          makeSolution("k1", 1, ["i1"], "review", "Opción 1 (rank 1)", "Problema auto"),
          makeSolution("k2", 2, ["i1"], "review", "Opción 2 (elegida)", "Problema auto", autoNote),
        ],
      },
    ],
  };
  await h.api.refresh();
  const afterCheckbox = nodes(get("loop-list")).find(
    (n) => n.tagName === "INPUT" && n.type === "checkbox",
  );
  expect(afterCheckbox.checked).toBe(false);
  expect(get("loop-selection").hidden).toBe(true);
});

test("Service Status expands invalid collapsed quota groups, preserves edits via modalMutation, focuses Cancelar on pause, and renders Próximo cupo once", async () => {
  const walk = (node: any, visit: (el: any) => void) => {
    if (!node || typeof node !== "object") return;
    visit(node);
    for (const child of node.children ?? []) walk(child, visit);
  };
  const findAll = (root: any, pred: (el: any) => boolean) => {
    const out: any[] = [];
    walk(root, (el) => {
      if (pred(el)) out.push(el);
    });
    return out;
  };
  const textOf = (node: any): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };

  class SubmitterFormData {
    private entries: [string, string][];
    constructor(form: any, submitter?: any) {
      const out: [string, string][] = [];
      const visit = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (
          (node.tagName === "INPUT" || node.tagName === "SELECT" || node.tagName === "TEXTAREA") &&
          node.name &&
          !node.disabled
        ) {
          out.push([node.name, String(node.value ?? "")]);
        }
        for (const child of node.children ?? []) visit(child);
      };
      visit(form);
      if (submitter?.name) out.push([submitter.name, String(submitter.value ?? "")]);
      this.entries = out;
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  let fetchCalls = 0;
  let fetchHandler: (url: string, init?: any) => Promise<Response> = async () =>
    Response.json({ result: "save" });

  const snap = sampleSnapshot({
    csrf: "csrf-initial",
    stopped: [],
    quota: {
      limit: 10,
      used: 2,
      remaining: 8,
      paused: false,
      revision: 3,
      caps: { [repo]: 4 },
      counts: { [repo]: 2 },
      activeRepos: [],
      nextAt: Date.now() + 3600_000,
      busySeconds: 30,
      idleSeconds: 120,
      singleMinutes: 60,
      batchSize: 5,
      parallelBatches: 4,
      ranges: {
        busySeconds: [5, 300],
        idleSeconds: [10, 600],
        singleMinutes: [0, 1440],
        batchSize: [1, 10],
        parallelBatches: [1, 8],
        loopLimit: [1, 20],
      },
    },
  });

  const h = createPanelHarness(snap, {
    manualTimers: true,
    formData: SubmitterFormData,
    fetchImpl: async (url, init) => {
      fetchCalls++;
      return fetchHandler(url, init);
    },
  });
  // Mirror real DOM containment so $("detail").contains(form) is true.
  const detailEl = h.document.getElementById("detail");
  const detailContent = h.document.getElementById("detail-content");
  detailEl.append(detailContent);
  const noticeEl = h.document.getElementById("notice");
  noticeEl.hidden = true;

  // Open Service Status on the Limits tab.
  h.elements.get("loop-settings").onclick({ type: "click" });
  expect(detailEl.open).toBeTrue();

  // 1. Single "Próximo cupo" notice in Limits tab when data.quota.nextAt is present.
  const limitsPanel = findAll(detailContent, (el) => el.id === "service-panel-limits")[0];
  const nextQuotaNotices = findAll(
    limitsPanel,
    (el) => el.tagName === "P" && textOf(el).includes("Próximo cupo"),
  );
  expect(nextQuotaNotices).toHaveLength(1);

  // 2. Clicking "Pausar" in pauseControls focuses "Cancelar", not "Confirmar pausa".
  const pausePanel = findAll(detailContent, (el) => el.id === "service-panel-pause")[0];
  const pauseForm = findAll(pausePanel, (el) => el.tagName === "FORM")[0];
  const pauseTrigger = findAll(
    pauseForm,
    (el) =>
      el.tagName === "BUTTON" && el.getAttribute("aria-label") === "Pausar Orquestador completo",
  )[0];
  const cancelBtn = findAll(
    pauseForm,
    (el) => el.tagName === "BUTTON" && textOf(el) === "Cancelar",
  )[0];
  const confirmBtn = findAll(
    pauseForm,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === "Confirmar pausa de Orquestador completo",
  )[0];
  expect(pauseTrigger).toBeDefined();
  expect(cancelBtn).toBeDefined();
  expect(confirmBtn).toBeDefined();
  pauseTrigger.onclick();
  expect(h.document.activeElement).toBe(cancelBtn);
  expect(h.document.activeElement).not.toBe(confirmBtn);
  cancelBtn.onclick();

  // 3. Collapsed quota validation expands <details class="settings-group">, focuses invalid input, and blocks fetch.
  const reviewForm = findAll(limitsPanel, (el) => el.tagName === "FORM")[0];
  expect(reviewForm.noValidate).toBeTrue();
  const quotaGroup = findAll(
    reviewForm,
    (el) => el.tagName === "DETAILS" && String(el.className).includes("settings-group"),
  )[0];
  expect(quotaGroup.open).toBeFalse();
  const limitInput = reviewForm.elements.limit;
  const capInput = reviewForm.elements["cap." + repo];
  const reviewSubmit = findAll(
    reviewForm,
    (el) => el.tagName === "BUTTON" && el.type === "submit",
  )[0];
  let reportedInvalid = 0;
  limitInput.validity = { valid: false };
  limitInput.value = "0";
  limitInput.reportValidity = () => {
    reportedInvalid++;
    return false;
  };
  reviewForm.checkValidity = () => false;
  reviewForm.onsubmit({ preventDefault() {}, submitter: reviewSubmit });
  expect(quotaGroup.open).toBeTrue();
  expect(h.document.activeElement).toBe(limitInput);
  expect(reportedInvalid).toBe(1);
  expect(fetchCalls).toBe(0);

  // Also verify collapsed cap.* input expands and receives focus.
  quotaGroup.open = false;
  limitInput.validity = { valid: true };
  limitInput.value = "15";
  capInput.validity = { valid: false };
  capInput.value = "-1";
  let reportedCap = 0;
  capInput.reportValidity = () => {
    reportedCap++;
    return false;
  };
  reviewForm.onsubmit({ preventDefault() {}, submitter: reviewSubmit });
  expect(quotaGroup.open).toBeTrue();
  expect(h.document.activeElement).toBe(capInput);
  expect(reportedCap).toBe(1);
  expect(fetchCalls).toBe(0);

  // Restore validity for submission tests and mirror action attribute.
  capInput.validity = { valid: true };
  capInput.value = "7";
  reviewForm.elements.busySeconds.value = "45";
  reviewForm.checkValidity = () => true;
  reviewForm.setAttribute("action", "/dashboard/worker");

  const reviewAlert = findAll(reviewForm, (el) => el.getAttribute("role") === "alert")[0];
  expect(reviewAlert).toBeDefined();

  // 4. Network error shows one alert inside #detail, leaves #notice hidden, preserves typed fields.
  fetchHandler = async () => {
    throw new Error("offline");
  };
  await h.api.submitMutation(reviewForm, reviewSubmit, "worker");
  expect(textOf(reviewAlert)).toContain("No se pudo enviar la solicitud");
  expect(noticeEl.hidden).toBeTrue();
  expect(reviewForm.elements.limit.value).toBe("15");
  expect(reviewForm.elements["cap." + repo].value).toBe("7");
  expect(reviewForm.elements.busySeconds.value).toBe("45");
  expect(findAll(detailContent, (el) => el.tagName === "FORM")[0]).toBe(reviewForm);

  // 5. Server error (500) shows one alert inside #detail, leaves #notice hidden, preserves typed fields.
  fetchHandler = async () => Response.json({ error: "Error interno del worker." }, { status: 500 });
  await h.api.submitMutation(reviewForm, reviewSubmit, "worker");
  expect(textOf(reviewAlert)).toContain("Error interno del worker.");
  expect(noticeEl.hidden).toBeTrue();
  expect(reviewForm.elements.limit.value).toBe("15");
  expect(reviewForm.elements["cap." + repo].value).toBe("7");
  expect(reviewForm.elements.busySeconds.value).toBe("45");

  // 6. Stale response (409) calls modalMutation.setStale, hides/disables submit, and promotes Actualizar panel to primary.
  fetchHandler = async () =>
    Response.json(
      { result: "stale", snapshot: { ...snap, csrf: "csrf-after-stale" } },
      { status: 409 },
    );
  await h.api.submitMutation(reviewForm, reviewSubmit, "worker");
  expect(textOf(reviewAlert)).toContain("La configuración cambió en otra pestaña");
  expect(noticeEl.hidden).toBeTrue();
  expect(reviewForm.elements.limit.value).toBe("15");
  expect(reviewForm.elements.csrf.value).toBe("csrf-after-stale");
  expect(reviewSubmit.disabled).toBeTrue();
  expect(reviewSubmit.hidden).toBeTrue();
  const reviewRefreshBtns = findAll(
    reviewForm,
    (el) => el.tagName === "BUTTON" && textOf(el) === "Actualizar panel",
  );
  expect(reviewRefreshBtns).toHaveLength(1);
  expect(reviewRefreshBtns[0].className).toContain("primary");

  // 7. csrf_mismatch updates hidden csrf input in place, preserves edits, leaves #notice hidden, and retry succeeds.
  const postedCsrfs: string[] = [];
  fetchHandler = async (url, init) => {
    if (url === "/dashboard/data") {
      return Response.json({ ...snap, csrf: "csrf-rotated" });
    }
    const body = init?.body as URLSearchParams | undefined;
    const sentCsrf = body?.get("csrf") ?? "";
    postedCsrfs.push(sentCsrf);
    if (sentCsrf !== "csrf-rotated") {
      return Response.json({ error: "La sesión cambió.", code: "csrf_mismatch" }, { status: 403 });
    }
    return Response.json({
      result: "save",
      snapshot: {
        ...snap,
        csrf: "csrf-saved",
        quota: {
          ...snap.quota,
          limit: 15,
          revision: 4,
        },
      },
    });
  };
  await h.api.submitMutation(reviewForm, reviewSubmit, "worker");
  expect(textOf(reviewAlert)).toContain("La sesión se actualizó");
  expect(noticeEl.hidden).toBeTrue();
  expect(reviewForm.elements.csrf.value).toBe("csrf-rotated");
  expect(reviewForm.elements.limit.value).toBe("15");
  expect(reviewForm.elements["cap." + repo].value).toBe("7");

  // Retrying immediately uses the rotated CSRF and rebuilds #detail-content with success feedback on the active Limits tab.
  // Re-attach querySelector for active tab detection in healthDetail.
  detailContent.querySelector = (sel: string) =>
    sel === '.service-tab[aria-selected="true"]'
      ? (findAll(
          detailContent,
          (el) =>
            String(el.className).includes("service-tab") &&
            el.getAttribute("aria-selected") === "true",
        )[0] ?? null)
      : null;
  await h.api.submitMutation(reviewForm, reviewSubmit, "worker");
  expect(postedCsrfs).toEqual(["csrf-after-stale", "csrf-rotated"]);
  expect(h.api.getData().quota.limit).toBe(15);
  expect(
    findAll(detailContent, (el) => el.id === "service-tab-limits")[0].getAttribute("aria-selected"),
  ).toBe("true");
  expect(findAll(detailContent, (el) => el.role === "status")).toHaveLength(1);
  expect(textOf(findAll(detailContent, (el) => el.role === "status")[0])).toContain(
    "Configuración guardada",
  );

  // 8. pauseControls also uses modalMutation in place on error without touching #notice.
  noticeEl.hidden = true;
  const freshPausePanel = findAll(detailContent, (el) => el.id === "service-panel-pause")[0];
  const freshPauseForm = findAll(freshPausePanel, (el) => el.tagName === "FORM")[0];
  freshPauseForm.setAttribute("action", "/dashboard/worker");
  const pauseAlert = findAll(freshPauseForm, (el) => el.getAttribute("role") === "alert")[0];
  const freshConfirmBtn = findAll(
    freshPauseForm,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === "Confirmar pausa de Orquestador completo",
  )[0];
  freshPauseForm.elements.action.value = "stop";
  fetchHandler = async () => {
    throw new Error("network down");
  };
  await h.api.submitMutation(freshPauseForm, freshConfirmBtn, "worker");
  expect(textOf(pauseAlert)).toContain("No se pudo enviar la solicitud");
  expect(noticeEl.hidden).toBeTrue();

  // 9. pauseControls 409 stale disables all action buttons (including secondary triggers) and promotes Actualizar panel to primary.
  fetchHandler = async () =>
    Response.json(
      { result: "stale", snapshot: { ...snap, csrf: "csrf-pause-stale" } },
      { status: 409 },
    );
  await h.api.submitMutation(freshPauseForm, freshConfirmBtn, "worker");
  expect(textOf(pauseAlert)).toContain("La configuración cambió en otra pestaña");
  const pauseRefreshBtns = findAll(
    freshPauseForm,
    (el) => el.tagName === "BUTTON" && textOf(el) === "Actualizar panel",
  );
  expect(pauseRefreshBtns).toHaveLength(1);
  expect(pauseRefreshBtns[0].className).toContain("primary");
  for (const btn of findAll(
    freshPauseForm,
    (el) => el.tagName === "BUTTON" && textOf(el) !== "Actualizar panel",
  )) {
    expect(btn.disabled).toBeTrue();
  }
});

test("Loops can refresh without /data and a slow GET cannot replace a newer manual sync", async () => {
  const snap = sampleSnapshot({ loopRepos: [repo] });
  let old: ((r: Response) => void) | undefined;
  let lag = false,
    githubSyncing = false,
    at = Date.now() - 600_000,
    name = "Antes",
    posts = 0;
  const board = () => ({
    active: 0,
    limit: 5,
    revision: 0,
    githubSyncing,
    projects: [
      {
        repo,
        at,
        ready: true,
        tasks: [],
        goals: [{ id: "g", title: "Foco" }],
        solutions: [],
        waiting: [{ id: "w", title: name, goals: ["g"], updated: at }],
      },
    ],
  });
  const h = createPanelHarness(snap, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url !== "/dashboard/loops") return new Response(null, { status: 503 });
      if (init?.method === "POST") {
        posts++;
        name = "Actualizada";
        githubSyncing = true;
        return Response.json({ result: "syncing", board: board(), csrf: "next" });
      }
      if (lag)
        return new Promise<Response>((resolve) => {
          old = resolve;
        });
      return Response.json(board());
    },
  });
  const get = (id: string) => h.elements.get(id);
  await h.api.refresh();
  expect(get("refresh").classList.contains("stale-sync")).toBeTrue();
  expect(get("stamp").textContent).toContain("Última sincronización");
  const previous = board();
  lag = true;
  const slow = h.api.refresh();
  await get("refresh").onclick();
  expect(posts).toBe(1);
  expect(get("stamp").textContent).toContain("Sincronizando");
  expect(get("loop-list").children[0].children[1].children[0].children).toContain("Actualizada");
  old!(Response.json(previous));
  await slow;
  expect(get("loop-list").children[0].children[1].children[0].children).toContain("Actualizada");
  lag = false;
  at = Date.now();
  await h.api.refresh();
  expect(get("stamp").textContent).toContain("Sincronizando");
  githubSyncing = false;
  const poll = [...h.timers.values()].find((t) => t.ms === 4000);
  expect(poll).toBeDefined();
  poll!.fn();
  await Bun.sleep(0);
  expect(get("stamp").textContent).toContain("Stitch actualizado");
  expect(get("refresh").classList.contains("stale-sync")).toBeFalse();
  expect(posts).toBe(1);
  expect([...h.timers.values()].some((t) => t.ms === 20_000)).toBeTrue();
});

test("Por revisar renders distinct PR status badges, Ver PR actions, stale-sync banner, and PR footer count", async () => {
  const prDetailCalls: string[] = [];
  let syncPosts = 0;
  const now = Date.now();
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    syncCycle: 1,
    githubSyncing: false,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        githubAt: now - 25 * 60_000,
        githubStale: true,
        goals: [{ id: "g", title: "Rendimiento" }],
        solutions: [],
        tasks: [
          {
            id: "t-conflict",
            title: "Mejorar lista de artistas",
            goals: ["g"],
            insights: ["i1"],
            state: "COMPLETED",
            updated: now - 1000,
            pr: 264,
            readyForReview: true,
            prStatus: { conflict: true, base: "develop" },
          },
          {
            id: "t-rejected",
            title: "Ajustar el contraste del panel",
            goals: ["g"],
            insights: ["i2"],
            state: "COMPLETED",
            updated: now - 2000,
            pr: 204,
            readyForReview: true,
            prStatus: { rejected: true, base: "develop" },
          },
          {
            id: "t-ci",
            title: "Validar pipeline de pruebas",
            goals: ["g"],
            insights: ["i3"],
            state: "COMPLETED",
            updated: now - 3000,
            pr: 205,
            readyForReview: true,
            prStatus: { batchStage: "checking", base: "develop" },
          },
          {
            id: "t-review",
            title: "Revisar índices de consultas",
            goals: ["g"],
            insights: ["i4"],
            state: "COMPLETED",
            updated: now - 4000,
            pr: 206,
            readyForReview: true,
            prStatus: { batchStage: "awaiting", base: "develop" },
          },
          {
            id: "t-ready",
            title: "Limpiar caché de sesión",
            goals: ["g"],
            insights: ["i5"],
            state: "COMPLETED",
            updated: now - 5000,
            pr: 207,
            readyForReview: true,
            prStatus: { base: "develop" },
          },
          {
            id: "t-stale",
            title: "Verificar la rama de integración",
            goals: ["g"],
            insights: ["i6"],
            state: "COMPLETED",
            updated: now - 6000,
            pr: 208,
            readyForReview: true,
            prStatus: { conflict: true, stale: true, base: "develop" },
          },
        ],
      },
    ],
  };
  let resolveSync: ((res: Response) => void) | null = null;
  let nextCooldownMs = 2_000;
  let csrfSeq = 1;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        syncPosts++;
        csrfSeq++;
        if (resolveSync === null && syncPosts === 1) {
          return await new Promise<Response>((resolve) => {
            resolveSync = resolve;
          });
        }
        return Response.json({
          result: "cooldown",
          status: "cooldown",
          cooldownMs: nextCooldownMs,
          csrf: "csrf-token-" + csrfSeq,
          board,
        });
      }
      if (url === "/dashboard/loops") return Response.json(board);
      if (url.startsWith("/dashboard/pr?")) {
        prDetailCalls.push(url);
        const q = new URL("https://example.test" + url).searchParams;
        const num = Number(q.get("num"));
        return Response.json({
          pr: {
            repo: q.get("repo"),
            num,
            title: "PR #" + num,
            sha: "a".repeat(40),
            base: "develop",
            updated: new Date(now).toISOString(),
            state: "OPEN",
            draft: false,
            conflict: num === 264,
            reviewed: false,
            modified: false,
            rejected: num === 204,
            integrated: false,
          },
          batch: null,
          history: [],
        });
      }
      return Response.json(snapshot);
    },
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string")
      .join(" ");

  // Auto-selected tab is Por revisar (index 2) since Pendientes and En curso are empty.
  expect(get("loop-count").textContent).toBe("6 PRs");

  // Stale-sync banner is visible with Sincronizar ahora button sharing busy and cooldown state.
  const banner = get("loop-review-banner");
  expect(banner.hidden).toBeFalse();
  expect(text(banner)).toContain("GitHub desactualizado");
  expect(text(banner)).toContain("Mostrando el último estado conocido de los PRs.");
  const getSyncBtn = () => nodes(banner).find((n) => n.className?.includes("loop-review-sync"));
  const getStaleBtn = () =>
    nodes(get("loop-alerts")).find((n) => n.className?.includes("loop-alert-stale-refresh"));
  const syncBtn = getSyncBtn();
  const staleBtn = getStaleBtn();
  expect(syncBtn).toBeDefined();
  expect(staleBtn).toBeDefined();
  expect(syncBtn.disabled).toBeFalse();
  expect(syncBtn.getAttribute("aria-busy")).toBeNull();
  expect(text(syncBtn)).toBe("Sincronizar ahora");
  expect(syncBtn.getAttribute("aria-label")).toBe("Sincronizar ahora");
  expect(syncBtn.title).toBe("");

  // Trigger sync: verify in-flight busy state across reviewSyncBtn, staleRefreshBtn, and #refresh.
  syncBtn.onclick();
  expect(syncPosts).toBe(1);
  expect(syncBtn.disabled).toBeTrue();
  expect(syncBtn.getAttribute("aria-busy")).toBe("true");
  expect(text(syncBtn)).toBe("Sincronizando…");
  expect(syncBtn.getAttribute("aria-label")).toBe("Sincronizando…");
  expect(staleBtn.disabled).toBeTrue();
  expect(staleBtn.getAttribute("aria-busy")).toBe("true");
  expect(get("refresh").getAttribute("aria-busy")).toBe("true");
  // Duplicate click while in flight is ignored.
  syncBtn.onclick();
  expect(syncPosts).toBe(1);

  // Resolve with 2s cooldown: display() re-renders banner with cooldown disabled and countdown tooltip.
  resolveSync!(
    Response.json({
      result: "cooldown",
      status: "cooldown",
      cooldownMs: 2_000,
      csrf: "csrf-token-2",
      board,
    }),
  );
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));

  const cooldownSyncBtn = getSyncBtn();
  const cooldownStaleBtn = getStaleBtn();
  expect(cooldownSyncBtn.disabled).toBeTrue();
  expect(cooldownSyncBtn.getAttribute("aria-busy")).toBeNull();
  expect(text(cooldownSyncBtn)).toBe("Sincronizar ahora");
  expect(cooldownSyncBtn.getAttribute("aria-label")).toBe("Sincronizar ahora");
  expect(cooldownSyncBtn.title).toBe("Esperá 2 s para volver a actualizar");
  expect(cooldownStaleBtn.disabled).toBeTrue();
  expect(cooldownStaleBtn.title).toBe("Esperá 2 s para volver a actualizar");
  expect(get("refresh").disabled).toBeTrue();
  expect(get("refresh").title).toBe("Esperá 2 s para volver a actualizar");

  // Clicks and manual refresh calls are blocked during active cooldown, and re-rendering preserves cooldown state immediately.
  cooldownSyncBtn.onclick();
  await h.api.refresh({ manual: true });
  expect(syncPosts).toBe(1);
  const rerenderedSyncBtn = getSyncBtn();
  const rerenderedStaleBtn = getStaleBtn();
  expect(rerenderedSyncBtn.disabled).toBeTrue();
  expect(rerenderedSyncBtn.title).toBe("Esperá 2 s para volver a actualizar");

  // Tick down 2 -> 1 -> 0 (expired) and verify cleanup.
  const tickCooldown = () => {
    const entry = [...h.timers.entries()].find(([, t]) => t.ms === 1000);
    expect(entry).toBeDefined();
    h.timers.delete(entry![0]);
    entry![1].fn();
  };
  tickCooldown();
  expect(rerenderedSyncBtn.disabled).toBeTrue();
  expect(rerenderedSyncBtn.title).toBe("Esperá 1 s para volver a actualizar");
  tickCooldown();
  expect(rerenderedSyncBtn.disabled).toBeFalse();
  expect(rerenderedSyncBtn.title).toBe("");
  expect(rerenderedStaleBtn.disabled).toBeFalse();
  expect(get("refresh").disabled).toBeFalse();
  expect([...h.timers.values()].some((entry) => entry.ms === 1000)).toBeFalse();

  // Verify all 6 distinct badges and their colors.
  const rows = get("loop-list").children;
  expect(rows).toHaveLength(6);
  const badges = rows.map((r: any) => {
    const b = nodes(r).find((n) => n.className?.startsWith("badge "));
    return [text(b), b.className];
  });
  expect(badges).toEqual([
    ["Con conflictos", "badge orange"],
    ["Cambios pedidos", "badge pink"],
    ["Validando CI", "badge blue"],
    ["En revisión", "badge purple"],
    ["Listo para revisar", "badge green"],
    ["Sin verificar", "badge muted"],
  ]);

  // Verify external #N link is preserved and Ver PR opens prDetail modal.
  const firstRow = rows[0];
  expect(nodes(firstRow).find((n) => n.tagName === "A").href).toEndWith("/pull/264");
  const verPrBtn = nodes(firstRow).find((n) => n.className?.includes("loop-pr-btn"));
  expect(text(verPrBtn)).toBe("Ver PR");
  await verPrBtn.onclick();
  expect(prDetailCalls).toEqual(["/dashboard/pr?repo=" + repo + "&num=264"]);
  expect(text(get("detail-content"))).toContain(repo + " #264");

  // Open taskDetail for second row and click Ver PR inside taskDetail.
  const secondTitle = nodes(rows[1]).find((n) => n.className === "loop-name");
  secondTitle.onclick();
  expect(text(get("detail-content"))).toContain("Cambios pedidos");
  const detailVerPr = nodes(get("detail-content")).find((n) =>
    n.className?.includes("loop-detail-pr"),
  );
  expect(detailVerPr).toBeDefined();
  await detailVerPr.onclick();
  expect(prDetailCalls).toEqual([
    "/dashboard/pr?repo=" + repo + "&num=264",
    "/dashboard/pr?repo=" + repo + "&num=204",
  ]);
  expect(text(get("detail-content"))).toContain(repo + " #204");

  // Search filtering by 1 PR displays singular "1 PR".
  get("loop-search").value = "#264";
  get("loop-search").oninput();
  expect(get("loop-count").textContent).toBe("1 PR");

  // Close the detail modal opened above, start a new cooldown, switch to Historial (hiding banner), and leave #loops without mutating detached nodes.
  get("detail").close();
  nextCooldownMs = 5_000;
  h.timers.clear();
  getSyncBtn().onclick();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  expect(syncPosts).toBe(2);
  const detachedSyncBtn = getSyncBtn();
  expect(detachedSyncBtn.disabled).toBeTrue();
  expect(detachedSyncBtn.title).toBe("Esperá 5 s para volver a actualizar");

  // Switching to Historial hides the Por revisar stale-sync banner and uses "tareas".
  get("loop-tabs").children[3].click();
  expect(banner.hidden).toBeTrue();
  expect(detachedSyncBtn.isConnected).toBeFalse();
  expect(get("loop-count").textContent).toBe("0 tareas");

  // Leaving #loops during an active cooldown clears timer, re-enables #refresh, and leaves detached button untouched.
  h.location.hash = "#resumen";
  h.window.onhashchange({ oldURL: origin + "/dashboard#loops" });
  expect(get("refresh").disabled).toBeFalse();
  expect([...h.timers.values()].some((entry) => entry.ms === 1000)).toBeFalse();
  expect(detachedSyncBtn.disabled).toBeTrue();
  expect(detachedSyncBtn.title).toBe("Esperá 5 s para volver a actualizar");
});

test("/dashboard/data includes live githubRetryAt and invalidates ETag without stateVersion changes", async () => {
  const previousToken = process.env.GITHUB_TOKEN;
  try {
    process.env.GITHUB_TOKEN = "dashboard-data-rate-limit-" + Date.now();
    const q = new Queue();
    const worker = new Worker(q);
    const panel = new Dashboard(
      worker,
      new Releases(q.db),
      [repo],
      [],
      new GitHubLogin({ client: "c", key: "k", owner: "1" }),
    );
    const sid = "a".repeat(64);
    const session = { csrf: "csrf-live-limit", expires: Date.now() + 60_000 };
    panel.sessions.set(sid, session);
    const getData = (etag?: string) =>
      panel.handle(
        new Request(origin + "/dashboard/data", {
          headers: {
            cookie: "__Host-stitch=" + sid,
            ...(etag ? { "If-None-Match": etag } : {}),
          },
        }),
      );

    const initial = await getData();
    expect(initial.status).toBe(200);
    const initialBody = await initial.json();
    expect(initialBody.githubRetryAt).toBe(0);
    const etag0 = initial.headers.get("etag")!;
    expect(etag0).toBeTruthy();

    // Unchanged state returns 304.
    expect((await getData(etag0)).status).toBe(304);

    // Trigger REST 429 lockout without changing any SQLite/stateVersion state.
    const resetSec = Math.floor(Date.now() / 1000) + 900;
    const api = orchestratorReviewAPI(
      1,
      (async () =>
        new Response(null, {
          status: 429,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSec) },
        })) as unknown as typeof fetch,
    );
    await api("pulls/1").catch(() => {});
    const expectedRetryAt = githubRetryAt();
    expect(expectedRetryAt).toBeGreaterThan(Date.now());

    // Same ETag must now return 200 with live githubRetryAt.
    const during = await getData(etag0);
    expect(during.status).toBe(200);
    const duringBody = await during.json();
    expect(duringBody.githubRetryAt).toBe(expectedRetryAt);
    const etag1 = during.headers.get("etag")!;
    expect(etag1).not.toBe(etag0);

    // Clear lockout by rotating token; next refresh returns 200 with githubRetryAt: 0.
    process.env.GITHUB_TOKEN = "dashboard-data-rate-limit-cleared-" + Date.now();
    expect(githubRetryAt()).toBe(0);
    const after = await getData(etag1);
    expect(after.status).toBe(200);
    expect((await after.json()).githubRetryAt).toBe(0);
  } finally {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
  }
});

test("GitHub REST lockout updates header worker pill, Service Status Estado tab, and PR action modals", async () => {
  // 2099-12-22T02:45:00.000Z is 23:45 in America/Argentina/Buenos_Aires (UTC-3).
  const retryAt = Date.parse("2099-12-22T02:45:00.000Z");
  const q = new Queue();
  const realQuota = new Worker(q).budget([repo]);
  const snap = sampleSnapshot({
    prRepos: [repo, ownRepo],
    repos: [repo, ownRepo],
    githubRetryAt: retryAt,
    quota: { ...realQuota, used: realQuota.limit, remaining: 0 },
    stamps: [
      { repo, stamp: new Date(Date.now() - 120_000).toISOString() },
      { repo: ownRepo, stamp: new Date(Date.now() - 120_000).toISOString() },
    ],
    sync: [
      { repo, state: "ok", stamp: new Date(Date.now() - 120_000).toISOString(), error: null },
      {
        repo: ownRepo,
        state: "ok",
        stamp: new Date(Date.now() - 120_000).toISOString(),
        error: null,
      },
    ],
  });
  const postResponse: Record<string, unknown> = {
    result: "rate_limited",
    retryAt,
    csrf: snap.csrf,
  };
  const h = createPanelHarness(snap, {
    fetchImpl: async (url, init) => {
      if (init?.method === "POST") {
        return Response.json(postResponse);
      }
      if (url === "/dashboard/data") {
        return Response.json({ ...snap, githubRetryAt: 0 });
      }
      return Response.json({ items: [], total: 0, page: 0, pages: 1, pageSize: 10 });
    },
  });
  const get = (id: string) => h.elements.get(id);
  const textOf = (node: any): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    const own = typeof node.textContent === "string" ? node.textContent : "";
    const kids = Array.isArray(node.children) ? node.children.map(textOf).join(" ") : "";
    return (own + " " + kids).trim();
  };
  const findAll = (node: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!node || typeof node === "string") return out;
    if (pred(node)) out.push(node);
    for (const child of node.children || []) findAll(child, pred, out);
    return out;
  };

  // 1. Header worker pill shows amber "Límite de GitHub".
  expect(get("worker-label").textContent).toBe("Límite de GitHub");
  expect(get("worker").classList.contains("limited")).toBeTrue();
  expect(get("worker").classList.contains("offline")).toBeFalse();

  // 2. Service Status selects "Estado" by default even when quota remaining === 0,
  //    renders amber tab dot, REST lockout callout with Buenos Aires reset time, and keeps green GraphQL sync rows.
  h.api.healthDetail();
  const detailContent = get("detail-content");
  const statusTab = findAll(detailContent, (n) => n.id === "service-tab-status")[0];
  expect(statusTab.getAttribute("aria-selected")).toBe("true");
  expect(findAll(statusTab, (n) => n.className === "tab-dot")).toHaveLength(1);
  const callout = findAll(detailContent, (n) => n.className === "github-limit-callout")[0];
  expect(callout).toBeDefined();
  const calloutText = textOf(callout);
  expect(calloutText).toContain("23:45");
  expect(calloutText).toContain("GraphQL");
  const syncItems = findAll(detailContent, (n) => String(n.className || "").includes("sync-item"));
  expect(syncItems.length).toBeGreaterThanOrEqual(2);
  expect(syncItems.every((item) => String(item.className).includes("green"))).toBeTrue();

  // 3. confirmMerge shows inline lockout callout and renders rate_limited reset time on submit.
  const mergeRow = {
    repo: ownRepo,
    num: 12,
    sha: "a".repeat(40),
    title: "Test PR",
    base: "develop",
    codexReview: "CLEAN",
    canMerge: true,
  };
  h.api.confirmMerge(mergeRow);
  expect(textOf(detailContent)).toContain("23:45");
  const mergeBtn = findAll(
    detailContent,
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Confirmar merge",
  )[0];
  await mergeBtn.onclick();
  expect(textOf(detailContent)).toContain("23:45");
  expect(textOf(detailContent)).not.toContain("reglas de la rama");
  expect(textOf(detailContent)).not.toContain("No se pudo verificar");

  // 4. confirmReview (Codex) shows inline lockout callout and renders rate_limited reset time on submit.
  const codexRow = {
    repo: ownRepo,
    num: 13,
    sha: "b".repeat(40),
    title: "Codex PR",
    base: "develop",
    state: "OPEN",
    reviewAction: { kind: "codex", status: "ready" },
  };
  h.api.confirmReview(codexRow);
  expect(textOf(detailContent)).toContain("23:45");
  const codexBtn = findAll(
    detailContent,
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Pedir revisión",
  )[0];
  await codexBtn.onclick();
  expect(textOf(detailContent)).toContain("23:45");
  expect(textOf(detailContent)).not.toContain("rechazó el comentario");

  // 5. confirmReview (queued local review) shows non-blocking note and keeps submit enabled.
  const queuedRow = {
    repo,
    num: 14,
    sha: "c".repeat(40),
    title: "Queued PR",
    base: "develop",
    state: "OPEN",
    reviewAction: { status: "ready" },
  };
  h.api.confirmReview(queuedRow);
  expect(textOf(detailContent)).toContain("esperará el reinicio de cuota a las 23:45");
  const queueBtn = findAll(
    detailContent,
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Encolar revisión",
  )[0];
  expect(queueBtn.disabled).toBeFalse();

  // 6. resolutionDialog (discard) shows inline lockout callout and keeps modal open with reset time on rate_limited.
  const discardRow = {
    repo,
    num: 15,
    sha: "d".repeat(40),
    title: "Blocked PR",
    resolution: { status: "blocked", batch: "b1", astra: "", stopped: false },
  };
  h.api.resolutionDialog(discardRow, "discard");
  expect(textOf(detailContent)).toContain("23:45");
  const discardBtn = findAll(
    detailContent,
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Cerrar PR en GitHub",
  )[0];
  await discardBtn.onclick();
  expect(get("detail").open).toBeTrue();
  expect(textOf(detailContent)).toContain("23:45");
  expect(textOf(detailContent)).toContain("no se cerró ni pasó a observación");
  expect(textOf(detailContent)).not.toContain("Cierre sin confirmar");

  // 7. When lockout expires (githubRetryAt: 0), next refresh clears amber "Límite de GitHub".
  get("detail").close();
  snap.quota.used = 1;
  snap.quota.remaining = 5;
  await h.api.refresh();
  expect(get("worker-label").textContent).toBe("Worker activo");
  expect(get("worker").classList.contains("limited")).toBeFalse();
});

test("GET /dashboard/loops returns ETag 304 without running snapshot or plan and /dashboard/data calls capacity() once", async () => {
  const { panel, send, login } = setup();
  const now = Date.now();
  panel.metrics.recordSync(repo, "ok", new Date(now - 60_000).toISOString());
  panel.worker.q.db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [
    repo,
    new Date(now - 60_000).toISOString(),
  ]);
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo],
    {
      read: async () => ({
        workspace: "w",
        goals: [{ id: "g1", title: "Goal" }],
        solutions: [
          {
            id: "s1",
            key: "k1",
            title: "Solution 1",
            problem: "Problem",
            summary: "Summary",
            goals: ["g1"],
            insights: ["i1"],
            rank: 1,
            risk: "HIGH",
            size: "SMALL",
            updated: now,
          },
        ],
        tasks: [],
      }),
      check: async () => true,
      start: async () => {
        throw new Error("unused");
      },
    },
    (r) => panel.worker.controls.stopped(r),
    panel.metrics,
    4,
    (rs) => panel.worker.listForRepos(rs),
    { repos: [repo], env: { OPENAI_API_KEY: "test-key" } },
  );
  await panel.loops.tick();

  // Unauthenticated conditional GET /dashboard/loops still returns 401 private, no-store.
  const unauth = await panel.handle(
    new Request(origin + "/dashboard/loops", {
      headers: { "If-None-Match": 'W/"anything"' },
    }),
  );
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("cache-control")).toBe("private, no-store");

  await login();

  let snapshotCalls = 0;
  const origSnapshot = (panel.loops as any).snapshot.bind(panel.loops);
  (panel.loops as any).snapshot = (...args: any[]) => {
    snapshotCalls++;
    return origSnapshot(...args);
  };
  let planCalls = 0;
  const decisions = (panel.loops as any).decisions;
  const origPlan = decisions.plan.bind(decisions);
  decisions.plan = (...args: any[]) => {
    planCalls++;
    return origPlan(...args);
  };

  // First GET /dashboard/loops returns 200 with weak ETag and private, no-cache.
  const res200 = await send("/loops");
  expect(res200.status).toBe(200);
  expect(res200.headers.get("cache-control")).toBe("private, no-cache");
  const etag = res200.headers.get("etag")!;
  expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
  expect((await res200.json()).projects[0].repo).toBe(repo);
  expect(snapshotCalls).toBe(1);
  expect(planCalls).toBe(1);

  // Second GET with matching If-None-Match returns 304 with empty body and 0 snapshot/plan calls.
  const res304 = await send("/loops", undefined, origin, { "If-None-Match": etag });
  expect(res304.status).toBe(304);
  expect(res304.headers.get("cache-control")).toBe("private, no-cache");
  expect(res304.headers.get("etag")).toBe(etag);
  expect(await res304.text()).toBe("");
  expect(snapshotCalls).toBe(1);
  expect(planCalls).toBe(1);

  // Mutating loop_settings invalidates ETag and returns 200 with fresh data.
  panel.loops.saveLimit(8, panel.loops.settings().revision);
  const resAfter = await send("/loops", undefined, origin, { "If-None-Match": etag });
  expect(resAfter.status).toBe(200);
  expect(resAfter.headers.get("etag")).not.toBe(etag);
  expect((await resAfter.json()).limit).toBe(8);
  expect(snapshotCalls).toBe(2);

  // A /dashboard/data cache miss invokes Loops.capacity() exactly once.
  let capacityCalls = 0;
  const origCapacity = panel.loops.capacity.bind(panel.loops);
  panel.loops.capacity = () => {
    capacityCalls++;
    return origCapacity();
  };
  const dataRes = await send("/data");
  expect(dataRes.status).toBe(200);
  const dataBody = await dataRes.json();
  expect(dataBody.loopCapacity.limit).toBe(8);
  expect(capacityCalls).toBe(1);
});

test("src/ui/loops.js sends If-None-Match, skips DOM rebuild on 304, clears ETag on mutations/sync, and deduplicates 60s auto refresh", async () => {
  const snap = sampleSnapshot({ loopRepos: [repo], csrf: "csrf-etag-1" });
  let etag = 'W/"loops-v1"';
  let board = {
    active: 0,
    limit: 5,
    revision: 0,
    syncCycle: 1,
    githubSyncing: false,
    projects: [
      {
        repo,
        at: Date.now() - 10_000,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g1", title: "Foco" }],
        solutions: [
          {
            id: "s1",
            key: "k1",
            title: "Proposal 1",
            problem: "Problem",
            summary: "Summary",
            goals: ["g1"],
            insights: ["i1"],
            rank: 1,
            risk: "LOW",
            size: "SMALL",
            updated: Date.now(),
            advice: { verdict: "suggest", reason: "Ok" },
          },
        ],
      },
    ],
  };
  const loopGets: Array<string | null> = [];
  let dataGets = 0;
  const dataEtag = 'W/"data-v1"';

  const h = createPanelHarness(snap, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const inm = headers.get("if-none-match");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/dashboard/loops" && method === "POST") {
        etag = 'W/"loops-v2"';
        board = { ...board, syncCycle: board.syncCycle + 1, githubSyncing: true };
        return Response.json({
          result: "syncing",
          status: "syncing",
          board: structuredClone(board),
          csrf: "csrf-etag-2",
        });
      }
      if (url === "/dashboard/loops") {
        loopGets.push(inm);
        if (inm && inm === etag) {
          return new Response(null, {
            status: 304,
            headers: { ETag: etag, "Cache-Control": "private, no-cache" },
          });
        }
        return Response.json(structuredClone(board), {
          headers: { ETag: etag, "Cache-Control": "private, no-cache" },
        });
      }
      dataGets++;
      if (inm && inm === dataEtag) {
        return new Response(null, {
          status: 304,
          headers: { ETag: dataEtag, "Cache-Control": "private, no-cache" },
        });
      }
      return Response.json(snap, {
        headers: { ETag: dataEtag, "Cache-Control": "private, no-cache" },
      });
    },
  });
  const get = (id: string) => h.elements.get(id);

  // Initial load sends no If-None-Match and renders DOM.
  await h.api.refresh();
  expect(loopGets).toEqual([null]);
  const initialListNode = get("loop-list").children[0];
  expect(initialListNode).toBeDefined();

  // Spy on #loop-list.replaceChildren to confirm 304 does NOT rebuild the Loops DOM.
  let rebuilds = 0;
  const origReplace = get("loop-list").replaceChildren.bind(get("loop-list"));
  get("loop-list").replaceChildren = (...nodes: any[]) => {
    rebuilds++;
    return origReplace(...nodes);
  };

  // Timer-driven poll sends If-None-Match, gets 304, skips DOM rebuild, and reschedules 20s timer.
  const poll20 = [...h.timers.values()].find((t) => t.ms === 20_000);
  expect(poll20).toBeDefined();
  h.timers.clear();
  poll20!.fn();
  await Bun.sleep(0);
  expect(loopGets).toEqual([null, 'W/"loops-v1"']);
  expect(rebuilds).toBe(0);
  expect([...h.timers.values()].some((t) => t.ms === 20_000)).toBeTrue();

  // Automatic 60-second refresh while #loops timer is active skips duplicate /dashboard/loops fetch.
  const loopGetsBeforeAuto = loopGets.length;
  const dataGetsBeforeAuto = dataGets;
  await h.api.refresh({ auto: true });
  expect(dataGets).toBe(dataGetsBeforeAuto + 1);
  expect(loopGets.length).toBe(loopGetsBeforeAuto);
  expect(rebuilds).toBe(0);

  // Manual sync clears stored ETag so the next conditional GET sends no stale If-None-Match.
  await get("refresh").onclick();
  expect(rebuilds).toBeGreaterThan(0);
  const poll4 = [...h.timers.values()].find((t) => t.ms === 4000);
  expect(poll4).toBeDefined();
  h.timers.clear();
  poll4!.fn();
  await Bun.sleep(0);
  expect(loopGets[loopGets.length - 1]).toBeNull();

  // invalidate() also clears stored ETag so subsequent load sends no If-None-Match.
  h.api.loopPanel.invalidate();
  await h.api.loopPanel.load();
  expect(loopGets[loopGets.length - 1]).toBeNull();
});

test("src/ui/loops.js reschedules 4s syncPoll and 20s steady polls while a dialog is open and stops when hidden or off #loops", async () => {
  const t0 = Date.now() - 120_000;
  const snap = sampleSnapshot({ loopRepos: [repo], csrf: "csrf-dialog-poll-1" });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    syncCycle: 1,
    githubSyncing: false,
    projects: [
      {
        repo,
        at: t0,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g1", title: "Foco" }],
        solutions: [],
      },
    ],
  };
  let loopGets = 0;
  let csrfSeq = 1;
  const h = createPanelHarness(snap, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/dashboard/loops" && method === "POST") {
        csrfSeq++;
        return Response.json({
          result: "syncing",
          status: "syncing",
          board: structuredClone(board),
          csrf: "csrf-dialog-poll-" + csrfSeq,
        });
      }
      if (url === "/dashboard/loops") {
        loopGets++;
        return Response.json(structuredClone(board));
      }
      return Response.json({ ...snap, csrf: "csrf-dialog-poll-" + csrfSeq });
    },
  });
  const get = (id: string) => h.document.getElementById(id);
  await h.api.refresh();
  expect(loopGets).toBe(1);
  expect(h.api.loopPanel.polling()).toBeTrue();
  expect([...h.timers.values()].some((t) => t.ms === 20_000)).toBeTrue();

  // 1. Opening #detail, #help, or #modal during a 4s syncPoll window skips network calls,
  // keeps polling() true, reschedules at 4000ms, and recovers after the dialog closes.
  h.timers.clear();
  await get("refresh").onclick();
  expect(get("stamp").textContent).toBe("Sincronizando Stitch…");
  expect(h.api.loopPanel.polling()).toBeTrue();

  for (const dialogId of ["detail", "help", "modal"] as const) {
    get(dialogId).open = true;
    const poll4 = [...h.timers.values()].find((t) => t.ms === 4000);
    expect(poll4).toBeDefined();
    const getsBefore = loopGets;
    h.timers.clear();
    poll4!.fn();
    await Bun.sleep(0);
    expect(loopGets).toBe(getsBefore);
    expect(h.api.loopPanel.polling()).toBeTrue();
    expect([...h.timers.values()].some((t) => t.ms === 4000)).toBeTrue();
    expect(get("stamp").textContent).toBe("Sincronizando Stitch…");
    get(dialogId).open = false;
  }

  // While the rescheduled 4s timer is still pending after dialog close, 60s auto-refresh
  // does not issue a duplicate /dashboard/loops fetch.
  const getsBeforeAuto = loopGets;
  await h.api.refresh({ auto: true });
  expect(loopGets).toBe(getsBeforeAuto);

  // Next 4s tick after closing the dialog fetches fresh state and clears the syncing stamp.
  board.projects[0].at = Date.now();
  board.syncCycle = 2;
  const resumeSyncPoll = [...h.timers.values()].find((t) => t.ms === 4000);
  expect(resumeSyncPoll).toBeDefined();
  h.timers.clear();
  resumeSyncPoll!.fn();
  await Bun.sleep(0);
  await Bun.sleep(0);
  expect(loopGets).toBe(getsBeforeAuto + 1);
  expect(get("stamp").textContent).toContain("Stitch actualizado");
  expect([...h.timers.values()].some((t) => t.ms === 20_000)).toBeTrue();
  expect([...h.timers.values()].some((t) => t.ms === 4000)).toBeFalse();

  // 2. Opening a dialog during 20s steady-state polling skips /dashboard/loops, keeps
  // polling() true at 20000ms, and resumes load() on the next tick after closing.
  get("detail").open = true;
  const steadyWhileOpen = [...h.timers.values()].find((t) => t.ms === 20_000);
  expect(steadyWhileOpen).toBeDefined();
  const getsBeforeSteadyOpen = loopGets;
  h.timers.clear();
  steadyWhileOpen!.fn();
  await Bun.sleep(0);
  expect(loopGets).toBe(getsBeforeSteadyOpen);
  expect(h.api.loopPanel.polling()).toBeTrue();
  const steadyAfterOpen = [...h.timers.values()].find((t) => t.ms === 20_000);
  expect(steadyAfterOpen).toBeDefined();

  get("detail").open = false;
  h.timers.clear();
  steadyAfterOpen!.fn();
  await Bun.sleep(0);
  await Bun.sleep(0);
  expect(loopGets).toBe(getsBeforeSteadyOpen + 1);
  expect(h.api.loopPanel.polling()).toBeTrue();

  // 3. Hiding the tab stops rescheduling even when a dialog is open.
  get("modal").open = true;
  h.document.hidden = true;
  const hiddenTick = [...h.timers.values()].find((t) => t.ms === 20_000);
  expect(hiddenTick).toBeDefined();
  const getsBeforeHidden = loopGets;
  h.timers.clear();
  hiddenTick!.fn();
  await Bun.sleep(0);
  expect(loopGets).toBe(getsBeforeHidden);
  expect(h.api.loopPanel.polling()).toBeFalse();
  expect(h.timers.size).toBe(0);

  // Restore visibility and restart polling via refresh, then verify leaving #loops stops rescheduling.
  get("modal").open = false;
  h.document.hidden = false;
  await h.api.refresh();
  expect(h.api.loopPanel.polling()).toBeTrue();

  get("help").open = true;
  h.location.hash = "#prs";
  const awayTick = [...h.timers.values()].find((t) => t.ms === 20_000);
  expect(awayTick).toBeDefined();
  const getsBeforeAway = loopGets;
  h.timers.clear();
  awayTick!.fn();
  await Bun.sleep(0);
  expect(loopGets).toBe(getsBeforeAway);
  expect(h.api.loopPanel.polling()).toBeFalse();
  expect(h.timers.size).toBe(0);
});

test("Dashboard.reviewRows batch-hydrates expired Astra verdicts, preserves fresh planning entries, and transitions cleanly on retryAstraScope", () => {
  const { panel } = setup();
  const db = panel.worker.q.db;
  const old = Date.now() - 600_000;
  const sha = (n: number) => n.toString(16).padStart(40, "0");
  const base = "f".repeat(40);
  const saveRow = (num: number, extra: Record<string, unknown> = {}) =>
    db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      num,
      JSON.stringify({
        repo,
        num,
        sha: sha(num),
        state: "OPEN",
        draft: false,
        base: "develop",
        scope: { status: "ok" },
        eligibility: { status: "eligible", source: "preliminary" },
        updated: new Date().toISOString(),
        title: "PR " + num,
        ...extra,
      }),
    ]);
  const saveScope = (num: number, verdict: string, reason = "reason " + num) => {
    const id = "batch-scope-" + num;
    db.run("INSERT INTO astra_scope VALUES(?,?,?,NULL)", [id, verdict, old]);
    db.run("INSERT INTO astra_scope_details VALUES(?,?,?,?,?,?,?,?)", [
      id,
      repo,
      num,
      sha(num),
      base,
      old,
      "Astra",
      reason,
    ]);
  };

  saveRow(1);
  saveRow(2);
  saveRow(3);
  saveRow(4);
  saveRow(5);
  saveScope(1, "manual", "Cambia permisos");
  saveScope(2, "error", "Provider timeout");
  saveScope(3, "sent", "Timed out in flight");
  saveScope(4, "backoff", "Rate limit");
  saveScope(5, "manual", "Old manual overridden by fresh scope-repair");

  // Fresh planning entry for PR #5 must not be overridden by persisted astra_scope.
  panel.worker.recordEligibility(repo, 5, sha(5), {
    status: "waiting",
    source: "worker",
    reason: "scope-repair",
  });

  let batchCalls = 0;
  let singleCalls = 0;
  const origBatch = panel.worker.scopeDecisions.bind(panel.worker);
  const origSingle = panel.worker.scopeDecision.bind(panel.worker);
  panel.worker.scopeDecisions = (targets) => {
    batchCalls++;
    return origBatch(targets);
  };
  panel.worker.scopeDecision = (r, pr, head) => {
    singleCalls++;
    return origSingle(r, pr, head);
  };

  const list = panel.listPRs(new URLSearchParams({ integrated: "0" }));
  expect(batchCalls).toBe(1);
  expect(singleCalls).toBe(0);

  const byNum = new Map(list.items.map((r) => [r.num, r]));
  expect(byNum.get(1)?.processing).toMatchObject({ status: "manual" });
  expect(byNum.get(2)?.eligibility).toMatchObject({ status: "excluded", reasons: ["astra-error"] });
  expect(byNum.get(2)?.processing?.status).toBe("blocked");
  expect(byNum.get(3)?.eligibility).toMatchObject({ status: "excluded", reasons: ["astra-error"] });
  expect(byNum.get(3)?.processing?.status).toBe("blocked");
  expect(byNum.get(4)?.eligibility).toMatchObject({ status: "waiting", reason: "astra-backoff" });
  expect(byNum.get(5)?.eligibility).toMatchObject({ status: "waiting", reason: "scope-repair" });
  expect(panel.prDetail(repo, 2)?.scopeDecision?.verdict).toBe("error");
  expect(panel.prDetail(repo, 3)?.scopeDecision?.verdict).toBe("error");

  // Retrying PR #2 clears the error receipt and transitions both PR list and PR detail to astra-pending.
  expect(panel.worker.retryAstraScope(repo, 2, sha(2))).toBeTrue();
  const afterRetry = panel.listPRs(new URLSearchParams({ integrated: "0" }));
  const retriedRow = afterRetry.items.find((r) => r.num === 2);
  expect(retriedRow?.eligibility).toEqual({
    status: "waiting",
    source: "worker",
    reason: "astra-pending",
  });
  expect(retriedRow?.processing?.status).toBe("eligible");
  const retriedDetail = panel.prDetail(repo, 2);
  expect(retriedDetail?.scopeDecision).toBeUndefined();
  expect(retriedDetail?.pr.eligibility).toEqual({
    status: "waiting",
    source: "worker",
    reason: "astra-pending",
  });
});

test("Loops read-only projects unlock detail modal, replace row controls, add sidebar/capacity indicators, and consolidate alerts", async () => {
  const roA = "asaichi-coffee";
  const roB = "spoty-stats";
  const snapshot = sampleSnapshot({ loopRepos: [repo, roA, roB] });
  const now = Date.now();
  const board = {
    active: 1,
    limit: 5,
    revision: 0,
    automation: { [repo]: { enabled: true, astra: true } },
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [{ id: "g-w", title: "Rendimiento" }],
        solutions: [
          {
            key: "w-1",
            rank: 1,
            title: "Cachear consulta",
            problem: "Consultas repetidas",
            summary: "Guardar resultado en memoria.",
            goals: ["g-w"],
            insights: ["i-w1"],
            updated: now,
            risk: "LOW",
            size: "SMALL",
            advice: { verdict: "suggest", reason: "Sin coincidencias." },
          },
        ],
        tasks: [],
      },
      {
        repo: roA,
        at: now,
        ready: true,
        readOnly: true,
        baseBranch: "main",
        goals: [{ id: "g-a", title: "Velocidad" }],
        solutions: [
          {
            key: "ro-a-1",
            rank: 1,
            title: "Precargar mazo activo",
            problem: "Optimizar carga inicial",
            summary: "Resumen de la opción 1 para precarga.",
            goals: ["g-a"],
            insights: ["i-a1"],
            updated: now,
            risk: "LOW",
            size: "MEDIUM",
            advice: { verdict: "review", reason: "El título coincide con un PR abierto.", pr: 48 },
          },
          {
            key: "ro-a-2",
            rank: 2,
            title: "Diferir mazos secundarios",
            problem: "Optimizar carga inicial",
            summary: "Resumen de la opción 2 diferida.",
            goals: ["g-a"],
            insights: ["i-a1"],
            updated: now - 1000,
            risk: "MEDIUM",
            size: "SMALL",
            advice: {
              verdict: "suggest",
              reason: "Sin tareas ni PRs coincidentes en main.",
            },
          },
        ],
        tasks: [],
      },
      {
        repo: roB,
        at: now,
        ready: true,
        readOnly: true,
        baseBranch: "master",
        goals: [{ id: "g-b", title: "Accesibilidad" }],
        solutions: [
          {
            key: "ro-b-1",
            rank: 1,
            title: "Mejorar contraste",
            problem: "Contraste bajo en filtros",
            summary: "Aumentar contraste de badges.",
            goals: ["g-b"],
            insights: ["i-b1"],
            updated: now - 2000,
            risk: "LOW",
            size: "SMALL",
            advice: {
              verdict: "suggest",
              reason: "Sin tareas ni PRs coincidentes en master.",
            },
          },
        ],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...(el?.children ?? []).filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  // Sidebar badges on read-only projects only
  const summaries = nodes(get("loop-groups")).filter((n) => n.tagName === "SUMMARY");
  const summaryFor = (name: string) => summaries.find((s) => text(s).includes(name));
  expect(text(summaryFor(repo))).not.toContain("Solo lectura");
  expect(text(summaryFor(roA))).toContain("Solo lectura");
  expect(text(summaryFor(roB))).toContain("Solo lectura");

  // Capacity summary includes read-only count in multi-project view
  expect(get("loop-capacity").textContent).toContain("2 en solo lectura");

  // Consolidated single read-only banner listing both repos
  const alertNodes = get("loop-alerts").children;
  expect(alertNodes).toHaveLength(1);
  expect(text(alertNodes[0])).toContain(roA);
  expect(text(alertNodes[0])).toContain(roB);
  expect(text(alertNodes[0])).toContain("develop");

  // Read-only pending rows: no checkboxes, no Iniciar, enabled title + Ver detalle
  const rows = get("loop-list").children;
  expect(rows).toHaveLength(3);
  const roRowA = rows.find((r: any) => text(r).includes("Optimizar carga inicial"));
  const roRowB = rows.find((r: any) => text(r).includes("Contraste bajo en filtros"));
  const writableRow = rows.find((r: any) => text(r).includes("Consultas repetidas"));

  expect(nodes(roRowA).filter((n) => n.tagName === "INPUT")).toHaveLength(0);
  expect(nodes(roRowB).filter((n) => n.tagName === "INPUT")).toHaveLength(0);
  expect(nodes(writableRow).filter((n) => n.tagName === "INPUT")).toHaveLength(1);
  expect(text(roRowB)).toContain("Solo lectura");
  expect(text(roRowB)).not.toContain("Sugerida");

  const titleBtn = nodes(roRowA).find((n) => n.tagName === "BUTTON" && n.className === "loop-name");
  const detailBtn = nodes(roRowA).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.getAttribute("aria-label") === "Ver detalle de Optimizar carga inicial",
  );
  expect(titleBtn.disabled).toBeFalse();
  expect(detailBtn).toBeDefined();
  expect(detailBtn.disabled).toBeFalse();
  expect(
    nodes(roRowA).some(
      (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label")?.startsWith("Iniciar "),
    ),
  ).toBeFalse();

  // Open read-only modal via title click and verify focus restoration on close
  titleBtn.focus();
  titleBtn.click();
  expect(get("detail").open).toBeTrue();
  const modal = get("detail-content");
  expect(text(modal)).toContain("Detalle de solución");
  expect(text(modal)).toContain("Solo lectura");
  expect(text(modal)).toContain("main");
  const summaryEl = nodes(modal).find((n) => n.className === "loop-choice-summary");
  expect(summaryEl?.textContent).toBe("Resumen de la opción 2 diferida.");
  expect(text(modal)).toContain("Opción 1 de 2");
  expect(text(modal)).toContain("Ver sugerencia en Stitch");
  expect(nodes(modal).filter((n) => n.tagName === "FORM")).toHaveLength(0);
  expect(
    nodes(modal).some((n) => n.tagName === "BUTTON" && text(n).includes("Quitar")),
  ).toBeFalse();
  expect(
    nodes(modal).some((n) => n.tagName === "BUTTON" && text(n).includes("Iniciar")),
  ).toBeFalse();

  // Switch solution in dropdown and verify summary & advisor update
  const select = nodes(modal).find((n) => n.tagName === "SELECT");
  expect(select).toBeDefined();
  select.value = "ro-a-1";
  select.onchange();
  expect(summaryEl?.textContent).toBe("Resumen de la opción 1 para precarga.");
  expect(text(modal)).toContain("#48");
  expect(text(modal)).toContain("Opción 2 de 2");

  // Close modal via Cerrar button and confirm focus returns to triggering title button
  const closeBtn = nodes(modal).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Cerrar",
  );
  expect(closeBtn).toBeDefined();
  closeBtn.click();
  expect(get("detail").open).toBeFalse();
  h.api.restoreDetailFocus();
  expect(h.document.activeElement).toBe(titleBtn);
});

test("Loops read-only suggestion with API suggest verdict derives Solo lectura in row, ordering, detail modal, search, and filters without enabling start", async () => {
  const roRepo = "asaichi-coffee";
  const snapshot = sampleSnapshot({ loopRepos: [repo, roRepo] });
  const now = Date.now();
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    automation: { [repo]: { enabled: true, astra: true } },
    projects: [
      {
        repo,
        at: now,
        ready: true,
        goals: [{ id: "g-w", title: "Rendimiento" }],
        solutions: [
          {
            key: "w-1",
            rank: 1,
            title: "Cachear consulta",
            problem: "Consultas repetidas",
            summary: "Guardar resultado en memoria.",
            goals: ["g-w"],
            insights: ["i-w1"],
            updated: now,
            risk: "LOW",
            size: "SMALL",
            advice: { verdict: "suggest", reason: "Sin coincidencias." },
          },
        ],
        tasks: [],
      },
      {
        repo: roRepo,
        at: now,
        ready: true,
        readOnly: true,
        baseBranch: "main",
        goals: [{ id: "g-ro", title: "Velocidad" }],
        solutions: [
          {
            key: "ro-dup",
            rank: 1,
            title: "Opción duplicada en PR",
            problem: "Reducir latencia de inicio",
            summary: "Resumen de la opción duplicada.",
            goals: ["g-ro"],
            insights: ["i-combo"],
            updated: now,
            risk: "LOW",
            size: "MEDIUM",
            advice: { verdict: "reject", reason: "El título coincide con un PR abierto.", pr: 91 },
          },
          {
            key: "ro-clean",
            rank: 2,
            title: "Opción limpia alternativa",
            problem: "Reducir latencia de inicio",
            summary: "Resumen de la opción limpia.",
            goals: ["g-ro"],
            insights: ["i-combo"],
            updated: now + 5000,
            risk: "LOW",
            size: "SMALL",
            advice: {
              verdict: "suggest",
              reason:
                "Sin tareas ni PRs coincidentes en main. Configurá develop como rama base en Stitch para iniciar tareas.",
            },
          },
          {
            key: "ro-only-dup",
            rank: 1,
            title: "PR ya integrado",
            problem: "Duplicada sin alternativa limpia",
            summary: "Resumen de la sugerencia duplicada.",
            goals: ["g-ro"],
            insights: ["i-dup-only"],
            updated: now - 2000,
            risk: "LOW",
            size: "SMALL",
            advice: {
              verdict: "reject",
              reason: "El título coincide con un PR integrado.",
              pr: 92,
            },
          },
        ],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...(el?.children ?? []).filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  // The combined suggestion row must be headed by the clean readonly option, not the duplicate reject option
  const rows = get("loop-list").children;
  expect(rows).toHaveLength(3);
  expect(text(rows[0])).toContain("Consultas repetidas");
  expect(text(rows[1])).toContain("Reducir latencia de inicio");
  expect(text(rows[2])).toContain("Duplicada sin alternativa limpia");

  const comboRow = rows[1];
  expect(text(comboRow)).toContain("Opción limpia alternativa");
  expect(text(comboRow)).toContain("Solo lectura");
  expect(text(comboRow)).not.toContain("Descartar");
  expect(nodes(comboRow).filter((n) => n.tagName === "INPUT")).toHaveLength(0);
  expect(
    nodes(comboRow).some(
      (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label")?.startsWith("Iniciar "),
    ),
  ).toBeFalse();

  // Opening the detail modal must select the clean readonly option first and preserve read-only protections
  const detailBtn = nodes(comboRow).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.getAttribute("aria-label") === "Ver detalle de Reducir latencia de inicio",
  );
  expect(detailBtn).toBeDefined();
  detailBtn.click();
  expect(get("detail").open).toBeTrue();
  const modal = get("detail-content");
  const select = nodes(modal).find((n) => n.tagName === "SELECT");
  const summaryEl = nodes(modal).find((n) => n.className === "loop-choice-summary");
  expect(select?.value).toBe("ro-clean");
  expect(summaryEl?.textContent).toBe("Resumen de la opción limpia.");
  expect(text(modal)).toContain("Opción 1 de 2");
  expect(nodes(modal).filter((n) => n.tagName === "FORM")).toHaveLength(0);
  expect(
    nodes(modal).some((n) => n.tagName === "BUTTON" && text(n).includes("Iniciar")),
  ).toBeFalse();

  // Switching to the second option exposes the duplicate reject option and its PR link
  select.value = "ro-dup";
  select.onchange();
  expect(summaryEl?.textContent).toBe("Resumen de la opción duplicada.");
  expect(text(modal)).toContain("Descartar");
  expect(text(modal)).toContain("#91");
  expect(text(modal)).toContain("Opción 2 de 2");

  const closeBtn = nodes(modal).find(
    (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Cerrar",
  );
  closeBtn.click();
  expect(get("detail").open).toBeFalse();

  // Filtering by Sugeridas must count and show only writable suggest rows, excluding read-only suggest rows
  const suggestFilter = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === "loop-verdict:suggest",
  );
  expect(suggestFilter).toBeDefined();
  expect(text(suggestFilter)).toContain("Sugeridas");
  expect(text(suggestFilter)).toContain("1");
  suggestFilter.click();
  expect(get("loop-list").children).toHaveLength(1);
  expect(text(get("loop-list").children[0])).toContain("Consultas repetidas");

  // Filtering by Solo lectura must derive from readOnly + suggest and omit writable/reject rows
  const readonlyFilter = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === "loop-verdict:readonly",
  );
  expect(readonlyFilter).toBeDefined();
  expect(text(readonlyFilter)).toContain("Solo lectura");
  expect(text(readonlyFilter)).toContain("1");
  readonlyFilter.click();

  const filteredRows = get("loop-list").children;
  expect(filteredRows).toHaveLength(1);
  expect(text(filteredRows[0])).toContain("Reducir latencia de inicio");
  expect(text(filteredRows[0])).toContain("Opción limpia alternativa");
  expect(nodes(filteredRows[0]).filter((n) => n.tagName === "INPUT")).toHaveLength(0);

  // Searching for "solo lectura" matches the derived label on read-only suggest rows
  const allFilter = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === "loop-verdict:all",
  );
  allFilter.click();
  get("loop-search").value = "solo lectura";
  get("loop-search").oninput();
  const searchedRows = get("loop-list").children;
  expect(searchedRows).toHaveLength(1);
  expect(text(searchedRows[0])).toContain("Reducir latencia de inicio");
});

test("Loops advisorHelp, README operator guide, and Loops spec document base-branch matching, Solo lectura verdict, and Ver detalle inspection", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const now = Date.now();
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    projects: [
      {
        repo,
        at: now,
        ready: true,
        readOnly: true,
        baseBranch: "main",
        goals: [{ id: "g-1", title: "Calidad" }],
        solutions: [
          {
            key: "s-1",
            rank: 1,
            title: "Mejorar ayuda",
            problem: "Ayuda incompleta",
            summary: "Actualizar textos de ayuda.",
            goals: ["g-1"],
            insights: ["i-1"],
            updated: now,
            risk: "LOW",
            size: "SMALL",
            advice: {
              verdict: "suggest",
              reason:
                "Sin tareas ni PRs coincidentes en main. Configurá develop como rama base en Stitch para iniciar tareas.",
            },
          },
        ],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...(el?.children ?? []).filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  const helpBtn = nodes(get("loop-advisor")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === "loop-advisor-help",
  );
  expect(helpBtn).toBeDefined();
  helpBtn.click();

  const helpCopy = text(get("detail-content"));
  expect(helpCopy).toContain("rama base");
  expect(helpCopy).not.toContain("hacia develop");
  expect(helpCopy).toContain("Solo lectura");
  expect(helpCopy).toContain("Ver detalle");

  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  const loopsSectionStart = readme.indexOf("### Loops del panel privado");
  const loopsSectionEnd = readme.indexOf("## Panel privado", loopsSectionStart);
  expect(loopsSectionStart).toBeGreaterThan(-1);
  expect(loopsSectionEnd).toBeGreaterThan(loopsSectionStart);
  const loopsGuide = readme.slice(loopsSectionStart, loopsSectionEnd);
  expect(loopsGuide).toContain("**Solo lectura**");
  expect(loopsGuide).toContain("**Ver detalle**");
  expect(loopsGuide).toContain("**Detalle de solución**");
  expect(loopsGuide).toContain("rama base del proyecto");
  expect(loopsGuide).not.toContain("abierto o integrado en `develop`");

  const loopsSpec = await Bun.file(
    new URL("../specs/2026-12-22-loops-to-great/spec.md", import.meta.url),
  ).text();
  const loopsPlan = await Bun.file(
    new URL("../specs/2026-12-22-loops-to-great/implementation_plan.md", import.meta.url),
  ).text();
  const loopsTasks = await Bun.file(
    new URL("../specs/2026-12-22-loops-to-great/tasks.md", import.meta.url),
  ).text();

  expect(loopsSpec).toContain("baseBranch");
  expect(loopsSpec).toContain("Solo lectura");
  expect(loopsSpec).toContain("Ver detalle");
  expect(loopsSpec).toContain("Detalle de solución");
  expect(loopsSpec).toContain("suggest");
  expect(loopsSpec).not.toContain("(`readonly`)");

  for (const doc of [loopsSpec, loopsPlan, loopsTasks]) {
    expect(doc).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m);
    for (const heading of [
      "## Recovery from stalled reviews",
      "## Read-only inspection and base-branch advice",
    ]) {
      const headingMatches = doc.match(new RegExp(`^${heading}$`, "gm")) ?? [];
      expect(headingMatches).toHaveLength(1);
    }
    for (const num of [34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51]) {
      const matches = doc.match(new RegExp(`^(?:-\\s+(?:\\[x\\]\\s+)?)?${num}\\.`, "gm")) ?? [];
      expect(matches).toHaveLength(1);
    }
  }
  expect(loopsSpec).toMatch(/^50\.\s+Preserve the resolved workspace `baseBranch`/m);
  expect(loopsSpec).toMatch(/^51\.\s+Keep task starts and automatic dispatch blocked/m);
  expect(loopsPlan).toMatch(/^- 50\.\s+Preserve `baseBranch`/m);
  expect(loopsPlan).toMatch(/^- 51\.\s+Replace disabled row checkboxes/m);
  expect(loopsTasks).toMatch(/^- \[x\] 50\.\s+Verify `baseBranch` preservation/m);
  expect(loopsTasks).toMatch(/^- \[x\] 51\.\s+Verify read-only `Solo lectura` derivation/m);
});

test("batchSummaries exposes sanitized scopeRepair metadata and omits it for standard batches", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const publishedSha = "a4c91e2".padEnd(40, "0");
  const secretEvidence = "e".repeat(64);
  const secretSession = "session-secret-12345";
  const secretPath = "src/private/auth-guard.ts";

  const makeBatch = (overrides: Record<string, any> = {}) =>
    ({
      id: "3fb26a90000000000000000000000001",
      repo,
      base_sha: baseSha,
      items: [
        {
          pr: 272,
          branch: "feat/filtro-nivel",
          head_sha: headSha,
          paths: [secretPath],
          lines: 42,
        },
      ],
      review: { model: "opus", reasons: ["scope-repair"], files: 1, lines: 42 },
      attempt: 1,
      started: Date.now() - 60_000,
      state: "awaiting",
      session: secretSession,
      ...overrides,
    }) as any;

  const standard = makeBatch({ id: "10000000000000000000000000000000" });
  const activeRepair = makeBatch({
    id: "20000000000000000000000000000000",
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Modifica verificación de permisos en sesión",
        evidence: secretEvidence,
      },
    },
  });
  const alternativeRepair = makeBatch({
    id: "30000000000000000000000000000000",
    isolatedFrom: activeRepair.id,
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Modifica verificación de permisos en sesión",
        evidence: secretEvidence,
      },
      alternative: true,
    },
  });
  const publishingRepair = makeBatch({
    id: "35000000000000000000000000000000",
    state: "awaiting",
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Modifica verificación de permisos en sesión",
        evidence: secretEvidence,
      },
      publishing: publishedSha,
    },
  });
  const publishedRepair = makeBatch({
    id: "3fb26a90000000000000000000000001",
    state: "superseded",
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Modifica verificación de permisos en sesión",
        evidence: secretEvidence,
      },
      publishing: publishedSha,
    },
  });
  const intendedSha = "d00d1e0".padEnd(40, "0");
  const stoppedWithIntendedCommit = makeBatch({
    id: "4fb26a90000000000000000000000001",
    state: "waiting",
    message: "No se pudo confirmar la publicación de la corrección.",
    recovery: [
      {
        pr: 272,
        sha: headSha,
        status: "waiting",
        reason: "No se pudo confirmar la publicación de la corrección.",
      },
    ],
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Modifica verificación de permisos en sesión",
        evidence: secretEvidence,
      },
      publishing: intendedSha,
    },
  });
  const supersededAfterUnconfirmedPublish = makeBatch({
    id: "4fb26a90000000000000000000000002",
    state: "superseded",
    message: "No se pudo confirmar la publicación de la corrección.",
    recovery: [
      {
        pr: 272,
        sha: headSha,
        status: "skipped",
        reason: "Llegó una nueva revisión en el PR.",
      },
    ],
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Modifica verificación de permisos en sesión",
        evidence: secretEvidence,
      },
      publishing: intendedSha,
    },
  });
  const stoppedRepair = makeBatch({
    id: "5802c070000000000000000000000001",
    state: "waiting",
    message: "Sin alternativa segura. Cambió el CI del PR durante la consulta.",
    scopeRepair: {
      finding: {
        head: headSha,
        reason: "Altera regla de aislamiento de usuarios",
        evidence: secretEvidence,
      },
      alternative: true,
    },
  });

  const summaries = batchSummaries([
    standard,
    activeRepair,
    alternativeRepair,
    publishingRepair,
    publishedRepair,
    stoppedWithIntendedCommit,
    supersededAfterUnconfirmedPublish,
    stoppedRepair,
  ]);
  expect(summaries[0].scopeRepair).toBeUndefined();
  expect(summaries[1].scopeRepair).toEqual({
    reason: "Modifica verificación de permisos en sesión",
    alternative: false,
    publishing: undefined,
    published: undefined,
    branch: "feat/filtro-nivel",
  });
  expect(summaries[2].scopeRepair).toEqual({
    reason: "Modifica verificación de permisos en sesión",
    alternative: true,
    publishing: undefined,
    published: undefined,
    branch: "feat/filtro-nivel",
  });
  expect(summaries[3].scopeRepair).toEqual({
    reason: "Modifica verificación de permisos en sesión",
    alternative: false,
    publishing: publishedSha,
    published: undefined,
    branch: "feat/filtro-nivel",
  });
  expect(summaries[4].scopeRepair).toEqual({
    reason: "Modifica verificación de permisos en sesión",
    alternative: false,
    publishing: undefined,
    published: publishedSha,
    branch: "feat/filtro-nivel",
  });
  expect(summaries[5].scopeRepair).toEqual({
    reason: "Modifica verificación de permisos en sesión",
    alternative: false,
    publishing: undefined,
    published: undefined,
    branch: "feat/filtro-nivel",
  });
  expect(summaries[6].scopeRepair).toEqual({
    reason: "Modifica verificación de permisos en sesión",
    alternative: false,
    publishing: undefined,
    published: undefined,
    branch: "feat/filtro-nivel",
  });
  expect(summaries[7].scopeRepair).toEqual({
    reason: "Altera regla de aislamiento de usuarios",
    alternative: true,
    publishing: undefined,
    published: undefined,
    branch: "feat/filtro-nivel",
  });

  const serialized = JSON.stringify(summaries);
  expect(serialized).not.toContain(secretEvidence);
  expect(serialized).not.toContain(secretSession);
  expect(serialized).not.toContain(secretPath);
  expect(serialized).not.toContain(intendedSha);
});

test("scope repair batches render dedicated stage badges, repair tracks, stop reasons, and detail card", () => {
  type FakeNode = {
    tagName: string;
    className: string;
    textContent: string;
    title: string;
    href?: string;
    children: FakeNode[];
    attrs: Record<string, string>;
    dataset: Record<string, string>;
    parentElement?: { hidden: boolean };
    lastElementChild?: { textContent: string };
    open?: boolean;
    value?: string;
    options?: any[];
    selectedOptions?: any[];
    classList: {
      add: (...cls: string[]) => void;
      toggle: (cls: string, force?: boolean) => boolean;
      contains: (cls: string) => boolean;
    };
    append: (...nodes: any[]) => void;
    replaceChildren: (...nodes: any[]) => void;
    setAttribute: (k: string, v: any) => void;
    getAttribute: (k: string) => string | undefined;
    removeAttribute: (k: string) => void;
    querySelector: () => FakeNode | null;
    querySelectorAll: () => any[];
    closest: () => FakeNode | null;
    addEventListener: () => void;
    removeEventListener: () => void;
    focus: () => void;
    click: () => void;
    showModal: () => void;
    close: () => void;
  };

  const makeEl = (tag: string): FakeNode => {
    const node: FakeNode = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      value: "",
      options: [],
      selectedOptions: [{ textContent: "" }],
      children: [],
      attrs: {},
      dataset: {},
      parentElement: { hidden: false },
      lastElementChild: { textContent: "" },
      classList: {
        add(...cls: string[]) {
          const set = new Set(node.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          node.className = [...set].join(" ");
        },
        toggle(cls: string, force?: boolean) {
          const set = new Set(node.className.split(/\s+/).filter(Boolean));
          const has = set.has(cls);
          const next = force === undefined ? !has : Boolean(force);
          if (next) set.add(cls);
          else set.delete(cls);
          node.className = [...set].join(" ");
          return next;
        },
        contains(cls: string) {
          return node.className.split(/\s+/).includes(cls);
        },
      },
      append(...items: any[]) {
        for (const item of items) {
          if (item == null || item === false) continue;
          if (typeof item === "string" || typeof item === "number") {
            node.children.push({
              ...makeEl("#text"),
              textContent: String(item),
            });
          } else {
            node.children.push(item);
          }
        }
      },
      replaceChildren(...items: any[]) {
        node.children = [];
        node.textContent = "";
        node.append(...items);
      },
      setAttribute(k: string, v: any) {
        node.attrs[k] = String(v);
        if (k === "class") node.className = String(v);
      },
      getAttribute(k: string) {
        return node.attrs[k];
      },
      removeAttribute(k: string) {
        delete node.attrs[k];
      },
      querySelector: () => makeEl("div"),
      querySelectorAll: () => [],
      closest: () => null,
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      click() {},
      showModal() {
        node.open = true;
      },
      close() {
        node.open = false;
      },
    };
    return node;
  };

  const textOf = (n: FakeNode): string =>
    (n.textContent || "") + n.children.map((c) => textOf(c)).join(" ");
  const findAll = (n: FakeNode, pred: (x: FakeNode) => boolean): FakeNode[] => {
    const out: FakeNode[] = [];
    if (pred(n)) out.push(n);
    for (const c of n.children) out.push(...findAll(c, pred));
    return out;
  };

  const elements = new Map<string, FakeNode>();
  for (const id of [
    "detail",
    "detail-title",
    "detail-content",
    "detail-close",
    "notice",
    "repo",
    "metrics",
    "list",
  ]) {
    elements.set(id, makeEl(id === "detail" ? "dialog" : "div"));
  }
  const fakeDoc = {
    getElementById: (id: string) => {
      if (id.startsWith("i-")) return null;
      let existing = elements.get(id);
      if (!existing) {
        existing = makeEl(id === "detail" ? "dialog" : "div");
        elements.set(id, existing);
      }
      return existing;
    },
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    activeElement: null,
  };
  const snapshot: Record<string, any> = {
    ...sampleSnapshot(),
    repos: [repo, "spoty-stats"],
    batchRepos: [repo, "spoty-stats"],
    stopped: [],
    turns: [],
    csrf: "csrf-scope",
  };

  const api = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    `${uiText("reasons.js")}
    ${uiText("classification.js")}
    ${uiText("batch-map.js")}
    ${uiText("loops.js")}
    ${uiText("processing.js")}
    ${uiText("resolution.js")}
    ${uiText("unblock.js")}
    ${uiText("panel.js")}
    return { batchStage, batchRow, pipeline, batchMap, renderBatchDetail };`,
  )(
    snapshot,
    fakeDoc,
    { onhashchange: null, scrollTo() {} },
    { hash: "#resumen", pathname: "/dashboard", search: "" },
    { replaceState() {} },
    async () => ({ ok: true, json: async () => ({}) }),
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
    { escape: (s: string) => s },
    () => 1,
    () => {},
    () => 1,
  );

  const started = Date.now() - 12 * 60_000;
  const publishedSha = "a4c91e2".padEnd(40, "0");
  const baseItem = {
    pr: 272,
    sha: "1111111".padEnd(40, "0"),
    currentSha: "1111111".padEnd(40, "0"),
    title: "Añadir filtro por nivel",
    files: 2,
    classification: { level: "simple", lines: 24, reasons: ["code"] },
  };
  const makeRepairBatch = (overrides: Record<string, any>) => ({
    id: "3fb26a90000000000000000000000001",
    repo,
    started,
    state: "awaiting",
    attempt: 1,
    review: { model: "opus", reasons: ["scope-repair"], files: 2, lines: 24 },
    items: [baseItem],
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      branch: "feat/filtro-nivel",
    },
    ...overrides,
  });

  const activeRepair = makeRepairBatch({});
  const alternativeRepair = makeRepairBatch({
    isolatedFrom: "prev-batch-1",
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: true,
      branch: "feat/filtro-nivel",
    },
  });
  const publishingRepair = makeRepairBatch({
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      publishing: publishedSha,
      branch: "feat/filtro-nivel",
    },
  });
  const publishedRepair = makeRepairBatch({
    state: "superseded",
    message: "Corrección publicada. El nuevo commit requiere revisión y CI desde cero.",
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      published: publishedSha,
      branch: "feat/filtro-nivel",
    },
  });
  const intendedUnconfirmedSha = "d00d1e0".padEnd(40, "0");
  const [supersededAfterUnconfirmedSummary] = batchSummaries([
    {
      id: "4fb26a90000000000000000000000009",
      repo,
      base_sha: "a".repeat(40),
      items: [
        {
          pr: 272,
          branch: "feat/filtro-nivel",
          head_sha: baseItem.sha,
          paths: ["src/filter.ts"],
          lines: 24,
        },
      ],
      review: { model: "opus", reasons: ["scope-repair"], files: 1, lines: 24 },
      attempt: 1,
      started,
      state: "superseded",
      message: "No se pudo confirmar la publicación de la corrección.",
      recovery: [
        {
          pr: 272,
          sha: baseItem.sha,
          status: "skipped",
          reason: "Llegó una nueva revisión en el PR.",
        },
      ],
      scopeRepair: {
        finding: {
          head: baseItem.sha,
          reason: "Modifica verificación de permisos en sesión",
          evidence: "e".repeat(64),
        },
        publishing: intendedUnconfirmedSha,
      },
    } as any,
  ]);
  const supersededAfterUnconfirmed = {
    ...supersededAfterUnconfirmedSummary,
    items: [baseItem],
  };
  const supersededWithoutPublish = makeRepairBatch({
    id: "4ac91b20000000000000000000000001",
    state: "superseded",
    message: "Opus bloqueó el intento inicial.",
    recovery: [
      {
        pr: 272,
        sha: "1111111".padEnd(40, "0"),
        status: "sent",
        next: "5bd02c30000000000000000000000001",
        reason: "Se consulta una alternativa independiente.",
      },
    ],
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      branch: "feat/filtro-nivel",
    },
  });
  const heldRepair = makeRepairBatch({
    id: "6ce13d40000000000000000000000001",
    state: "hold",
    message: "Inputs changed",
    reason: { code: "inputs_changed" },
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      branch: "feat/filtro-nivel",
    },
  });
  const stoppedRepair = makeRepairBatch({
    id: "5802c070000000000000000000000001",
    repo: "spoty-stats",
    state: "waiting",
    message: "Sin alternativa segura. Cambió el CI del PR durante la consulta.",
    recovery: [
      {
        pr: 286,
        sha: "2222222".padEnd(40, "0"),
        status: "waiting",
        reason: "Sin alternativa segura. Cambió el CI del PR durante la consulta.",
      },
    ],
    items: [
      {
        pr: 286,
        sha: "2222222".padEnd(40, "0"),
        currentSha: "2222222".padEnd(40, "0"),
        title: "Filtros de actividad",
        files: 4,
        classification: { level: "complex", lines: 180, reasons: ["code"] },
      },
    ],
    scopeRepair: {
      reason: "Altera regla de aislamiento de usuarios",
      alternative: true,
      branch: "feat/filtros-actividad",
    },
  });
  const declinedFirstRepair = makeRepairBatch({
    id: "7913d180000000000000000000000001",
    state: "waiting",
    message: "Claude bloqueó el lote durante la revisión.",
    recovery: [
      {
        pr: 272,
        sha: baseItem.sha,
        status: "waiting",
        reason: "Claude bloqueó el lote durante la revisión.",
      },
    ],
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      branch: "feat/filtro-nivel",
    },
  });
  const recoveringRepair = makeRepairBatch({
    id: "8a24e290000000000000000000000001",
    state: "recovering",
    message: "Llegó una nueva revisión del PR.",
    recovery: [
      {
        pr: 272,
        sha: "3333333".padEnd(40, "0"),
        status: "queued",
        reason: "Nuevo commit en el PR de origen.",
      },
    ],
    items: [
      {
        ...baseItem,
        currentSha: "3333333".padEnd(40, "0"),
      },
    ],
    scopeRepair: {
      reason: "Modifica verificación de permisos en sesión",
      alternative: false,
      branch: "feat/filtro-nivel",
    },
  });
  const standardBatch = {
    id: "5ab64110000000000000000000000001",
    repo,
    started,
    state: "superseded",
    attempt: 1,
    review: { model: "sonnet", reasons: [], files: 2, lines: 24 },
    items: [baseItem],
  };

  const noPublishOrActive = (text: string) => {
    expect(text).not.toMatch(/publicad|publicó|publicación|publicando/i);
    expect(text).not.toMatch(
      /corrigiendo|buscando alternativa|opus prepara|opus consulta|en curso/i,
    );
  };

  // 1. batchStage labels, colors, and distinct tooltips
  expect(api.batchStage(activeRepair)[0]).toBe("Corrigiendo alcance");
  expect(api.batchStage(activeRepair)[1]).toBe("purple");
  expect(api.batchStage(alternativeRepair)[0]).toBe("Buscando alternativa");
  expect(api.batchStage(alternativeRepair)[1]).toBe("purple");
  expect(api.batchStage(publishingRepair)[0]).toBe("Publicando corrección");
  expect(api.batchStage(publishingRepair)[1]).toBe("blue");
  expect(api.batchStage(publishedRepair)[0]).toBe("Corrección publicada");
  expect(api.batchStage(publishedRepair)[1]).toBe("green");
  const supersededStage = api.batchStage(supersededWithoutPublish);
  expect(supersededStage[0]).toBe("Corrección reemplazada");
  expect(supersededStage[1]).toBe("muted");
  expect(supersededStage.join(" ")).not.toMatch(/alternativa/i);
  noPublishOrActive(supersededStage.join(" "));
  const unconfirmedStage = api.batchStage(supersededAfterUnconfirmed);
  expect(unconfirmedStage[0]).toBe("Corrección reemplazada");
  expect(unconfirmedStage[1]).toBe("muted");
  expect(unconfirmedStage.join(" ")).not.toMatch(/alternativa/i);
  noPublishOrActive(unconfirmedStage.join(" "));
  const heldStage = api.batchStage(heldRepair);
  expect(heldStage[0]).toBe("Corrección en pausa");
  expect(heldStage[1]).toBe("orange");
  expect(heldStage[2]).toContain("en pausa");
  noPublishOrActive(heldStage.join(" "));
  expect(api.batchStage(stoppedRepair)[0]).toBe("Corrección detenida");
  expect(api.batchStage(stoppedRepair)[1]).toBe("orange");
  expect(api.batchStage(stoppedRepair)[2]).toContain("no se reintentará automáticamente");
  expect(api.batchStage(standardBatch)[0]).toBe("Reemplazado");

  // 2. batchRow and pipeline
  const publishedRow = api.batchRow(publishedRepair);
  const publishedRowText = textOf(publishedRow);
  expect(publishedRowText).toContain("Corrección de alcance");
  expect(publishedRowText).toContain("Corrección publicada");
  expect(publishedRowText).toContain("feat/filtro-nivel");
  expect(publishedRowText).not.toContain("PR + CI");
  expect(publishedRowText).not.toContain("develop");

  const supersededRow = api.batchRow(supersededWithoutPublish);
  const supersededRowText = textOf(supersededRow);
  expect(supersededRowText).toContain("Corrección de alcance");
  expect(supersededRowText).toContain("Corrección reemplazada");
  expect(supersededRowText).toContain("Reemplazado");
  expect(supersededRowText).toContain("feat/filtro-nivel");
  expect(supersededRowText).not.toContain("PR + CI");
  expect(supersededRowText).not.toContain("develop");
  expect(supersededRowText).not.toMatch(/alternativa/i);
  noPublishOrActive(supersededRowText);
  const supersededDest = findAll(supersededRow, (n) => n.className.includes("node branch"));
  expect(supersededDest.length).toBe(1);
  expect(supersededDest[0].className).toContain("replaced");
  expect(supersededDest[0].title).toBe("feat/filtro-nivel · Reemplazada");

  const unconfirmedRow = api.batchRow(supersededAfterUnconfirmed);
  const unconfirmedRowText = textOf(unconfirmedRow);
  expect(unconfirmedRowText).toContain("Corrección de alcance");
  expect(unconfirmedRowText).toContain("Corrección reemplazada");
  expect(unconfirmedRowText).toContain("feat/filtro-nivel");
  expect(unconfirmedRowText).not.toContain("PR + CI");
  expect(unconfirmedRowText).not.toContain("develop");
  expect(unconfirmedRowText).not.toContain(intendedUnconfirmedSha.slice(0, 7));
  expect(unconfirmedRowText).not.toMatch(/alternativa/i);
  noPublishOrActive(unconfirmedRowText);
  const unconfirmedDest = findAll(unconfirmedRow, (n) => n.className.includes("node branch"));
  expect(unconfirmedDest.length).toBe(1);
  expect(unconfirmedDest[0].className).toContain("replaced");
  expect(unconfirmedDest[0].title).toBe("feat/filtro-nivel · Reemplazada");

  const heldRow = api.batchRow(heldRepair);
  const heldRowText = textOf(heldRow);
  expect(heldRowText).toContain("Corrección de alcance");
  expect(heldRowText).toContain("Corrección en pausa");
  expect(heldRowText).toContain("En pausa");
  expect(heldRowText).toContain("feat/filtro-nivel");
  expect(heldRowText).not.toContain("PR + CI");
  noPublishOrActive(heldRowText);
  const heldPipeline = findAll(heldRow, (n) => n.className.includes("pipeline"));
  expect(heldPipeline.length).toBe(1);
  expect(textOf(heldPipeline[0])).not.toContain("develop");
  expect(textOf(heldPipeline[0])).not.toContain("PR + CI");
  const heldDest = findAll(heldRow, (n) => n.className.includes("node branch"));
  expect(heldDest.length).toBe(1);
  expect(heldDest[0].className).toContain("stopped");
  expect(heldDest[0].title).toBe("feat/filtro-nivel · En pausa");
  const heldReasons = findAll(heldRow, (n) => n.className.includes("hold-reason"));
  expect(heldReasons.length).toBe(1);
  expect(textOf(heldReasons[0])).toContain("Cambiaron develop o los PRs de origen");

  const altRowText = textOf(api.batchRow(alternativeRepair));
  expect(altRowText).toContain("Corrección de alcance");
  expect(altRowText).not.toContain("Recuperación");

  const stoppedRow = api.batchRow(stoppedRepair);
  const stoppedRowText = textOf(stoppedRow);
  expect(stoppedRowText).toContain("Corrección detenida");
  expect(stoppedRowText).toContain("feat/filtros-actividad");
  const inlineReasons = findAll(stoppedRow, (n) => n.className.includes("hold-reason"));
  expect(inlineReasons.length).toBe(1);
  expect(textOf(inlineReasons[0])).toContain("Sin alternativa segura");

  const standardRowText = textOf(api.batchRow(standardBatch));
  expect(standardRowText).toContain("PR + CI");
  expect(standardRowText).toContain("develop");

  // 3. batchMap
  for (const [b, expectedCaption, expectedTone] of [
    [activeRepair, "Pendiente", "live"],
    [publishingRepair, "Publicando", "live"],
    [publishedRepair, "Publicada", "done"],
    [supersededWithoutPublish, "Reemplazada", "past"],
    [supersededAfterUnconfirmed, "Reemplazada", "past"],
    [heldRepair, "En pausa", "paused"],
    [stoppedRepair, "Detenida", "paused"],
  ] as const) {
    const map = api.batchMap(b);
    const mapText = textOf(map);
    expect(map.className).toContain(expectedTone);
    expect(mapText).toContain(b.scopeRepair!.branch!);
    expect(mapText).toContain(expectedCaption);
    expect(mapText).not.toContain("PR + CI");
    expect(mapText).not.toContain("develop");
    expect(mapText).not.toContain("Sin integrar");
  }
  const supersededMap = api.batchMap(supersededWithoutPublish);
  expect(supersededMap.className).not.toContain("done");
  const supersededMapText = textOf(supersededMap);
  expect(supersededMapText).toContain("Corrección reemplazada");
  expect(supersededMapText).toContain("Reemplazada");
  expect(supersededMapText).not.toMatch(/alternativa/i);
  noPublishOrActive(supersededMapText);

  const unconfirmedMap = api.batchMap(supersededAfterUnconfirmed);
  expect(unconfirmedMap.className).not.toContain("done");
  const unconfirmedMapText = textOf(unconfirmedMap);
  expect(unconfirmedMapText).toContain("Corrección reemplazada");
  expect(unconfirmedMapText).toContain("Reemplazada");
  expect(unconfirmedMapText).not.toMatch(/alternativa/i);
  noPublishOrActive(unconfirmedMapText);

  const heldMap = api.batchMap(heldRepair);
  const heldMapText = textOf(heldMap);
  expect(heldMapText).toContain("Corrección en pausa");
  expect(heldMapText).toContain("En pausa");
  noPublishOrActive(heldMapText);

  const standardMapText = textOf(api.batchMap(standardBatch));
  expect(standardMapText).toContain("PR + CI");
  expect(standardMapText).toContain("develop");
  expect(standardMapText).toContain("Sin integrar");

  // 4. renderBatchDetail for published repair
  api.renderBatchDetail({ batch: publishedRepair, recoveryNext: {} });
  const publishedDetail = elements.get("detail-content")!;
  const publishedHeading = findAll(publishedDetail, (n) => n.tagName === "H2")[0];
  expect(textOf(publishedHeading)).toBe("Lote 3fb26a9 · Corrección de alcance");
  const publishedDetailText = textOf(publishedDetail);
  expect(publishedDetailText).toContain("Corrección de alcance");
  expect(publishedDetailText).toContain("Modifica verificación de permisos en sesión");
  expect(publishedDetailText).toContain("feat/filtro-nivel");
  expect(publishedDetailText).toContain("a4c91e2");
  expect(publishedDetailText).toContain("No (primer intento)");
  expect(publishedDetailText).not.toContain("PR de integración");
  expect(publishedDetailText).not.toContain("develop · squash");
  const commitLinks = findAll(
    publishedDetail,
    (n) => n.tagName === "A" && Boolean(n.href?.includes("/commit/" + publishedSha)),
  );
  expect(commitLinks.length).toBe(1);

  // 4b. renderBatchDetail for superseded repair without confirmed publication
  api.renderBatchDetail({ batch: supersededWithoutPublish, recoveryNext: {} });
  const supersededDetail = elements.get("detail-content")!;
  const supersededDetailText = textOf(supersededDetail);
  expect(supersededDetailText).toContain("Corrección reemplazada");
  expect(supersededDetailText).toContain("ya no está vigente");
  expect(supersededDetailText).toContain("feat/filtro-nivel");
  expect(supersededDetailText).not.toContain("Commit publicado");
  expect(supersededDetailText).not.toContain("alternativa posterior");
  noPublishOrActive(supersededDetailText);

  // 4b-ii. renderBatchDetail for repair stopped with intended commit and later superseded
  api.renderBatchDetail({ batch: supersededAfterUnconfirmed, recoveryNext: {} });
  const unconfirmedDetail = elements.get("detail-content")!;
  const unconfirmedDetailText = textOf(unconfirmedDetail);
  expect(unconfirmedDetailText).toContain("Corrección reemplazada");
  expect(unconfirmedDetailText).toContain("ya no está vigente");
  expect(unconfirmedDetailText).toContain("Llegó una nueva revisión en el PR.");
  expect(unconfirmedDetailText).toContain("feat/filtro-nivel");
  expect(unconfirmedDetailText).not.toContain("Commit publicado");
  expect(unconfirmedDetailText).not.toContain("Commit por publicar");
  expect(unconfirmedDetailText).not.toContain(intendedUnconfirmedSha.slice(0, 7));
  expect(unconfirmedDetailText).not.toContain("alternativa posterior");
  expect(unconfirmedDetailText).not.toContain("Corrección publicada");
  const unconfirmedCommitLinks = findAll(
    unconfirmedDetail,
    (n) => n.tagName === "A" && Boolean(n.href?.includes("/commit/")),
  );
  expect(unconfirmedCommitLinks.length).toBe(0);

  // 4c. renderBatchDetail for held repair (paused, orange callout, no publish/active text)
  api.renderBatchDetail({ batch: heldRepair, recoveryNext: {} });
  const heldDetail = elements.get("detail-content")!;
  const heldDetailText = textOf(heldDetail);
  expect(heldDetailText).toContain("Corrección en pausa");
  expect(heldDetailText).toContain("en pausa");
  expect(heldDetailText).toContain("feat/filtro-nivel");
  expect(heldDetailText).not.toContain("Commit publicado");
  noPublishOrActive(heldDetailText);
  const heldCallouts = findAll(heldDetail, (n) => n.className.includes("callout orange"));
  expect(heldCallouts.length).toBe(1);

  // 5. renderBatchDetail for stopped repair (alternative attempt, no commit link, orange callout)
  api.renderBatchDetail({ batch: stoppedRepair, recoveryNext: {} });
  const stoppedDetail = elements.get("detail-content")!;
  const stoppedDetailText = textOf(stoppedDetail);
  expect(stoppedDetailText).toContain("Altera regla de aislamiento de usuarios");
  expect(stoppedDetailText).toContain("Sí (alternativa independiente)");
  expect(stoppedDetailText).toContain("no se reintentará automáticamente");
  expect(stoppedDetailText).not.toContain("Commit publicado");
  const callouts = findAll(stoppedDetail, (n) => n.className.includes("callout orange"));
  expect(callouts.length).toBe(1);
  expect(textOf(callouts[0])).toContain("Sin alternativa segura");

  // 5b. renderBatchDetail, batchMap, and batchRow for declined first-attempt scope repair
  const declinedFirstStage = api.batchStage(declinedFirstRepair);
  expect(declinedFirstStage[0]).toBe("Corrección detenida");
  expect(declinedFirstStage[1]).toBe("orange");
  expect(declinedFirstStage[2]).toMatch(/única alternativa/i);
  expect(declinedFirstStage[2]).not.toMatch(/no se reintentará|no habrá reintento/i);

  const declinedFirstRow = api.batchRow(declinedFirstRepair);
  const declinedFirstRowText = textOf(declinedFirstRow);
  expect(declinedFirstRowText).toContain("Corrección detenida");
  expect(declinedFirstRowText).toContain("feat/filtro-nivel");
  const declinedFirstVerdict = findAll(declinedFirstRow, (n) => n.className.includes("verdict"));
  expect(declinedFirstVerdict.length).toBe(1);
  expect(declinedFirstVerdict[0].title).toMatch(/única alternativa/i);
  expect(declinedFirstVerdict[0].title).not.toMatch(/no se reintentará|no habrá reintento/i);

  const declinedFirstMap = api.batchMap(declinedFirstRepair);
  const declinedFirstMapText = textOf(declinedFirstMap);
  expect(declinedFirstMap.className).toContain("paused");
  expect(declinedFirstMapText).toContain("Corrección detenida");
  expect(declinedFirstMapText).toContain("Detenida");
  expect(declinedFirstMapText).toMatch(/única alternativa/i);
  expect(declinedFirstMapText).not.toMatch(
    /no se ejecutará un reintento|no se reintentará|no habrá reintento/i,
  );
  expect(declinedFirstMapText).not.toContain("Sin actividad");
  expect(declinedFirstMapText).not.toContain("PR + CI");
  expect(declinedFirstMapText).not.toContain("Sin integrar");

  api.renderBatchDetail({ batch: declinedFirstRepair, recoveryNext: {} });
  const declinedFirstDetail = elements.get("detail-content")!;
  const declinedFirstDetailText = textOf(declinedFirstDetail);
  expect(declinedFirstDetailText).toContain("No (primer intento)");
  expect(declinedFirstDetailText).toMatch(/única alternativa/i);
  expect(declinedFirstDetailText).not.toMatch(
    /no se ejecutará un reintento|no se reintentará|no habrá reintento/i,
  );
  const declinedFirstCallouts = findAll(declinedFirstDetail, (n) =>
    n.className.includes("callout orange"),
  );
  expect(declinedFirstCallouts.length).toBe(1);

  // 5c. batchStage, batchRow, batchMap, and renderBatchDetail for recovering scope repair
  const recoveringStage = api.batchStage(recoveringRepair);
  expect(recoveringStage[0]).toBe("Recuperación en cola");
  expect(recoveringStage[1]).toBe("blue");
  expect(recoveringStage[2]).toMatch(/nuevo commit|nueva revisión/i);
  expect(recoveringStage[2]).not.toMatch(/sin actividad|agrupar revisiones/i);

  const recoveringRow = api.batchRow(recoveringRepair);
  const recoveringRowText = textOf(recoveringRow);
  expect(recoveringRowText).toContain("Corrección de alcance");
  expect(recoveringRowText).toContain("Recuperación en cola");
  expect(recoveringRowText).toContain("En recuperación");
  expect(recoveringRowText).toContain("feat/filtro-nivel");
  expect(recoveringRowText).not.toContain("Sin actividad");
  expect(recoveringRowText).not.toContain("PR + CI");
  expect(recoveringRowText).not.toContain("develop");
  const recoveringDest = findAll(recoveringRow, (n) => n.className.includes("node branch"));
  expect(recoveringDest.length).toBe(1);
  expect(recoveringDest[0].title).toBe("feat/filtro-nivel · En cola");

  const recoveringMap = api.batchMap(recoveringRepair);
  const recoveringMapText = textOf(recoveringMap);
  expect(recoveringMap.className).toContain("past");
  expect(recoveringMapText).toContain("Recuperación en cola");
  expect(recoveringMapText).toContain("En recuperación");
  expect(recoveringMapText).toContain("En cola");
  expect(recoveringMapText).toContain("feat/filtro-nivel");
  expect(recoveringMapText).not.toMatch(/sin actividad/i);
  expect(recoveringMapText).not.toContain("PR + CI");
  expect(recoveringMapText).not.toContain("develop");
  expect(recoveringMapText).not.toContain("Sin integrar");

  api.renderBatchDetail({ batch: recoveringRepair, recoveryNext: {} });
  const recoveringDetail = elements.get("detail-content")!;
  const recoveringDetailText = textOf(recoveringDetail);
  expect(recoveringDetailText).toContain("Recuperación en cola");
  expect(recoveringDetailText).toContain("En recuperación");
  expect(recoveringDetailText).toContain("Nuevo commit en el PR de origen.");
  expect(recoveringDetailText).not.toMatch(/sin actividad/i);
  expect(recoveringDetailText).not.toContain("Commit publicado");

  // 5d. renderBatchDetail, batchMap, and batchRow for scope repair without a recorded source branch
  const branchlessRepair = {
    ...stoppedRepair,
    id: "88ee1122aabb",
    originalBranch: undefined,
    scopeRepair: {
      reason: "Altera regla de aislamiento de usuarios",
      alternative: false,
      branch: undefined,
    },
  };
  const branchlessRowText = textOf(api.batchRow(branchlessRepair));
  expect(branchlessRowText).toContain("Rama del PR");
  expect(branchlessRowText).not.toContain("claude/stitch-");

  const branchlessMap = api.batchMap(branchlessRepair);
  const branchlessMapText = textOf(branchlessMap);
  expect(branchlessMapText).toContain("Rama del PR");
  expect(branchlessMapText).not.toContain("claude/stitch-");
  expect(
    findAll(branchlessMap, (n) => n.tagName === "A" && Boolean(n.href?.includes("/tree/"))),
  ).toHaveLength(0);

  api.renderBatchDetail({ batch: branchlessRepair, recoveryNext: {} });
  const branchlessDetail = elements.get("detail-content")!;
  const branchlessDetailText = textOf(branchlessDetail);
  expect(branchlessDetailText).toContain("Rama de origen");
  expect(branchlessDetailText).toContain("Sin registro");
  expect(branchlessDetailText).not.toContain("claude/stitch-");
  expect(
    findAll(branchlessDetail, (n) => n.tagName === "A" && Boolean(n.href?.includes("/tree/"))),
  ).toHaveLength(0);
  expect(
    findAll(
      branchlessDetail,
      (n) => n.tagName === "A" && Boolean(n.href?.includes("claude/stitch-")),
    ),
  ).toHaveLength(0);
  expect(findAll(branchlessDetail, (n) => n.className.includes("detail-links"))).toHaveLength(0);

  // 6. renderBatchDetail for standard batch remains unchanged
  api.renderBatchDetail({ batch: standardBatch, recoveryNext: {} });
  const standardDetail = elements.get("detail-content")!;
  const standardDetailText = textOf(standardDetail);
  expect(standardDetailText).toContain("Integración");
  expect(standardDetailText).toContain("PR de integración");
  expect(standardDetailText).toContain("develop · squash");
  expect(
    findAll(
      standardDetail,
      (n) =>
        n.tagName === "A" && Boolean(n.href?.includes("/tree/claude/stitch-" + standardBatch.id)),
    ).length,
  ).toBeGreaterThanOrEqual(1);

  // 7. Paused project (repo stopped or global "*" pause) keeps stage, map, and row coherent
  for (const stoppedList of [[repo], ["*"]]) {
    snapshot.stopped = stoppedList;
    for (const pausedBatch of [activeRepair, alternativeRepair, publishingRepair]) {
      expect(api.batchStage(pausedBatch)[0]).toBe("En pausa");
      expect(api.batchStage(pausedBatch)[1]).toBe("orange");

      const pausedMap = api.batchMap(pausedBatch);
      const pausedMapText = textOf(pausedMap);
      expect(pausedMap.className).toContain("paused");
      expect(pausedMap.className).not.toContain("live");
      expect(pausedMapText).toContain("En pausa");
      expect(pausedMapText).toContain("en pausa hasta que se reanude el proyecto");
      expect(pausedMapText).toContain(pausedBatch.scopeRepair!.branch!);
      expect(pausedMapText).not.toContain("Pendiente");
      expect(pausedMapText).not.toContain("PR + CI");
      expect(pausedMapText).not.toContain("develop");
      expect(pausedMapText).not.toContain("Sin integrar");
      noPublishOrActive(pausedMapText);

      const mapReview = findAll(pausedMap, (n) => n.className.includes("map-node review"));
      expect(mapReview.length).toBe(1);
      expect(mapReview[0].className).toContain("stopped");
      expect(textOf(mapReview[0])).toContain("En pausa");

      const mapDest = findAll(pausedMap, (n) => n.className.includes("map-node destination"));
      expect(mapDest.length).toBe(1);
      expect(mapDest[0].className).toContain("stopped");
      expect(mapDest[0].className).not.toContain("current");
      expect(textOf(mapDest[0])).toContain("En pausa");

      const pausedRow = api.batchRow(pausedBatch);
      const pausedRowText = textOf(pausedRow);
      expect(pausedRowText).toContain("En pausa");
      expect(pausedRowText).toContain(pausedBatch.scopeRepair!.branch!);
      noPublishOrActive(pausedRowText);
      const pausedRowDest = findAll(pausedRow, (n) => n.className.includes("node branch"));
      expect(pausedRowDest.length).toBe(1);
      expect(pausedRowDest[0].className).toContain("stopped");
      expect(pausedRowDest[0].title).toBe("feat/filtro-nivel · En pausa");
    }

    // Terminal published repair stays published even when the project is paused
    const pausedPublishedMap = api.batchMap(publishedRepair);
    expect(pausedPublishedMap.className).toContain("done");
    expect(textOf(pausedPublishedMap)).toContain("Publicada");
  }
  snapshot.stopped = [];
});

test("conflictDialog preserves polling DOM/focus, retries transient status errors with backoff, cleans up timers, and adds preview Cerrar", async () => {
  const conflictsSource = uiText("conflicts.js");
  const panelSource = uiText("panel.js");
  const classificationSource = uiText("classification.js");
  const batchMapSource = uiText("batch-map.js");
  const loopsSource = uiText("loops.js");
  const selectorSource = uiText("selector.js");
  const processingSource = uiText("processing.js");
  const resolutionSource = uiText("resolution.js");
  const unblockSource = uiText("unblock.js");
  const reasonsSource = uiText("reasons.js");
  const repo = "owner/conflict-polling-test";

  const walk = (node: any): any[] => {
    const out: any[] = [];
    if (!node || typeof node !== "object") return out;
    out.push(node);
    for (const child of node.children ?? []) {
      if (child && typeof child === "object") out.push(...walk(child));
    }
    return out;
  };
  const textOf = (node: any): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    let out = node.textContent ?? "";
    for (const child of node.children ?? []) out += textOf(child);
    return out;
  };

  let docActiveElement: any = null;
  const makeElement = (id = "", tag = "div") => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<{ fn: () => void; once?: boolean }>>();
    let ownText = "";
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      get textContent() {
        return ownText;
      },
      set textContent(val: string) {
        ownText = String(val ?? "");
        this.children = [];
      },
      value: "",
      href: "",
      type: "",
      name: "",
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      scrollTop: 0,
      tabIndex: 0,
      dataset: {},
      style: {},
      options: [] as any[],
      selectedOptions: [{ text: "" }] as any[],
      children: [] as any[],
      parentNode: null as any,
      get parentElement() {
        return this.parentNode ?? { hidden: false };
      },
      get lastElementChild() {
        for (let i = this.children.length - 1; i >= 0; i--) {
          if (this.children[i] && typeof this.children[i] === "object") return this.children[i];
        }
        return { textContent: "" };
      },
      get isConnected() {
        let cur: any = this;
        while (cur) {
          if (cur.id === "detail" || cur.id === "detail-content") return true;
          cur = cur.parentNode;
        }
        return false;
      },
      classList: {
        toggle(cls: string, force?: boolean) {
          const set = new Set(String(node.className).split(/\s+/).filter(Boolean));
          if (force === true) set.add(cls);
          else if (force === false) set.delete(cls);
          else if (set.has(cls)) set.delete(cls);
          else set.add(cls);
          node.className = [...set].join(" ");
        },
        contains(cls: string) {
          return String(node.className).split(/\s+/).includes(cls);
        },
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n === null || n === undefined || n === false) continue;
          if (typeof n === "object") n.parentNode = this;
          this.children.push(n);
        }
      },
      replaceChildren(...nodes: any[]) {
        for (const c of this.children) {
          if (c && typeof c === "object") {
            if (docActiveElement && walk(c).includes(docActiveElement)) {
              docActiveElement = null;
            }
            c.parentNode = null;
          }
        }
        this.children = [];
        this.textContent = "";
        this.append(...nodes);
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((c: any) => c !== this);
          this.parentNode = null;
        }
      },
      contains(target: any) {
        return walk(this).includes(target);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      addEventListener(event: string, fn: () => void, opts?: { once?: boolean }) {
        const list = listeners.get(event) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(event, list);
      },
      dispatchEvent(event: string) {
        const list = listeners.get(event) ?? [];
        listeners.set(
          event,
          list.filter((entry) => !entry.once),
        );
        for (const entry of list) entry.fn();
      },
      showModal() {
        this.open = true;
      },
      close() {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent("close");
      },
      focus() {
        docActiveElement = this;
      },
      closest() {
        return null;
      },
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        const all = walk(this);
        if (sel === '[value="closed"]') {
          return [makeElement("", "option")];
        }
        if (sel === "button,input,select") {
          return all.filter(
            (n) => n.tagName === "BUTTON" || n.tagName === "INPUT" || n.tagName === "SELECT",
          );
        }
        if (sel === 'input[name="csrf"]') {
          return all.filter((n) => n.tagName === "INPUT" && n.name === "csrf");
        }
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return all.filter((n) => String(n.className).split(/\s+/).includes(cls));
        }
        return [];
      },
    };
    return node;
  };

  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "detail" || id === "modal" || id === "help" ? "dialog" : "div";
      elements.set(id, makeElement(id, tag));
    }
    return elements.get(id);
  };
  const detailDialog = getEl("detail");
  const detailContent = getEl("detail-content");
  detailDialog.append(detailContent);
  const noticeEl = getEl("notice");
  const dismissBtn = makeElement("", "button");
  dismissBtn.className = "dismiss";
  noticeEl.append(dismissBtn);
  makeElement("", "label").append(getEl("verdict"));
  makeElement("", "label").append(getEl("model"));

  const doc: any = {
    hidden: false,
    get activeElement() {
      return docActiveElement;
    },
    set activeElement(v: any) {
      docActiveElement = v;
    },
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeElement("", tag),
    createElementNS: (_ns: string, tag: string) => makeElement("", tag),
    addEventListener() {},
    querySelector: (sel: string) =>
      sel === "dialog[open]" && detailDialog.open ? detailDialog : null,
    querySelectorAll: () => [],
  };

  let nextTimerId = 1;
  const activeTimers = new Map<number, { fn: () => void; delay: number }>();
  const clearedTimers: number[] = [];
  const fakeSetTimeout = (fn: () => void, delay = 0) => {
    const id = nextTimerId++;
    activeTimers.set(id, { fn, delay });
    return id;
  };
  const fakeClearTimeout = (id: number) => {
    clearedTimers.push(id);
    activeTimers.delete(id);
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const runNextTimer = async () => {
    const entry = activeTimers.entries().next();
    expect(entry.done).toBeFalse();
    const [id, timer] = entry.value!;
    activeTimers.delete(id);
    timer.fn();
    await flushMicrotasks();
    return timer.delay;
  };

  const requests: Array<{ url: string; action: string | null }> = [];
  let fetchHandler: (url: string, init?: any) => Promise<Response> = async () =>
    Response.json({ result: "preparing", family: "opus" });

  const baseData = sampleSnapshot({ csrf: "csrf-poll", publish: [repo], batchRepos: [repo] });
  const env = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    `${classificationSource}
    ${batchMapSource}
    ${loopsSource}
    ${selectorSource}
    ${processingSource}
    ${resolutionSource}
    ${conflictsSource}
    ${unblockSource}
    ${reasonsSource}
    ${panelSource}
    refresh = async () => {};
    displayList = () => {};
    return { conflictDialog };`,
  )(
    structuredClone(baseData),
    doc,
    { onhashchange: null, scrollTo() {} },
    {
      hash: "#prs",
      search: "",
      pathname: "/dashboard",
      href: "https://stitch.example/dashboard#prs",
      replace() {},
      reload() {},
    },
    { replaceState() {} },
    async (url: string, init?: any) => {
      const body =
        init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(init?.body ?? "");
      requests.push({ url, action: body.get("action") });
      return fetchHandler(url, init);
    },
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
    { escape: (s: string) => s },
    fakeSetTimeout,
    fakeClearTimeout,
    () => 1,
  );

  // 1. In-place polling preserves Cerrar DOM node, enabled state, and document.activeElement
  const pollingPR = {
    repo,
    num: 41,
    title: "Polling conflict PR",
    sha: "a".repeat(40),
    base: "develop",
    conflictFix: {
      result: "preparing",
      models: [{ family: "opus", provider: "Anthropic", available: true }],
    },
  };
  let resolveInFlight!: (res: Response) => void;
  fetchHandler = async () => Response.json({ result: "preparing", family: "opus" });
  env.conflictDialog(pollingPR);
  await flushMicrotasks();

  const findButton = (label: string) =>
    walk(detailContent).find((n) => n.tagName === "BUTTON" && textOf(n) === label);
  const closeBtn = findButton("Cerrar");
  const headingLink = walk(detailContent).find((n) => n.tagName === "A");
  expect(closeBtn).toBeTruthy();
  expect(closeBtn.disabled).toBeFalse();
  closeBtn.focus();
  expect(doc.activeElement).toBe(closeBtn);
  expect(textOf(detailContent)).toContain("Preparando la propuesta con Opus…");
  expect(activeTimers.size).toBe(1);

  // Next poll while in flight must NOT disable Cerrar, and must keep the same DOM nodes & focus
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveInFlight = resolve;
    });
  const firstDelay = await runNextTimer();
  expect(firstDelay).toBe(1500);
  expect(closeBtn.disabled).toBeFalse();
  expect(doc.activeElement).toBe(closeBtn);
  resolveInFlight(Response.json({ result: "applying" }));
  await flushMicrotasks();

  expect(findButton("Cerrar")).toBe(closeBtn);
  expect(walk(detailContent).find((n) => n.tagName === "A")).toBe(headingLink);
  expect(doc.activeElement).toBe(closeBtn);
  expect(closeBtn.disabled).toBeFalse();
  expect(textOf(detailContent)).toContain("Actualizando la rama del PR…");

  // 2. Transient status poll failure retries with exponential backoff and recovers cleanly
  const statusEl = walk(detailContent).find((n) => n.getAttribute("role") === "status");
  fetchHandler = async () => {
    throw new Error("timeout");
  };
  await runNextTimer();
  expect(findButton("Cerrar")).toBe(closeBtn);
  expect(doc.activeElement).toBe(closeBtn);
  expect(closeBtn.disabled).toBeFalse();
  expect(textOf(statusEl)).toContain("Reintentando automáticamente (1/3)");
  expect([...activeTimers.values()][0]?.delay).toBe(1500);

  // Second consecutive failure schedules 3000ms backoff
  await runNextTimer();
  expect(textOf(statusEl)).toContain("Reintentando automáticamente (2/3)");
  expect([...activeTimers.values()][0]?.delay).toBe(3000);

  // Recovery clears inline retry notice and resets failure counter
  fetchHandler = async () => Response.json({ result: "preparing", family: "opus" });
  await runNextTimer();
  expect(findButton("Cerrar")).toBe(closeBtn);
  expect(doc.activeElement).toBe(closeBtn);
  expect(textOf(statusEl)).toBe("");
  expect([...activeTimers.values()][0]?.delay).toBe(1500);

  // 3. Exhausting 3 consecutive retries switches to recoverable error with Reintentar consulta
  fetchHandler = async () => {
    throw new Error("network down");
  };
  const retryDelays: number[] = [];
  for (let i = 0; i < 3; i++) {
    await runNextTimer();
    const scheduled = [...activeTimers.values()][0];
    expect(scheduled).toBeTruthy();
    retryDelays.push(scheduled!.delay);
  }
  expect(retryDelays).toEqual([1500, 3000, 6000]);

  // 4th failure (3rd retry fails) enters recoverable error state
  await runNextTimer();
  expect(activeTimers.size).toBe(0);
  const pollAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  expect(textOf(pollAlert)).toContain("No se pudo consultar el estado");
  const retryBtn = findButton("Reintentar consulta");
  const refreshBtn = findButton("Actualizar panel");
  const errorCloseBtn = findButton("Cerrar");
  expect(retryBtn).toBeTruthy();
  expect(retryBtn.disabled).toBeFalse();
  expect(refreshBtn).toBeTruthy();
  expect(refreshBtn.disabled).toBeFalse();
  expect(errorCloseBtn).toBeTruthy();
  expect(errorCloseBtn.disabled).toBeFalse();

  // Clicking Reintentar consulta restarts polling and recovers
  fetchHandler = async () => Response.json({ result: "preparing", family: "opus" });
  retryBtn.onclick();
  await flushMicrotasks();
  expect(textOf(detailContent)).toContain("Preparando la propuesta con Opus…");
  expect(activeTimers.size).toBe(1);

  // 4. Closing dialog clears active polling timer and prevents post-close scheduling
  const pendingTimerId = [...activeTimers.keys()][0]!;
  detailDialog.close();
  expect(clearedTimers).toContain(pendingTimerId);
  expect(activeTimers.size).toBe(0);

  // 5. Proposal preview footer renders Cerrar, Descartar propuesta (.btn.discard), and Aplicar al PR
  requests.length = 0;
  const previewPR = {
    repo,
    num: 42,
    title: "Preview conflict PR",
    sha: "b".repeat(40),
    base: "develop",
    conflictFix: {
      result: "proposed",
      models: [{ family: "opus", provider: "Anthropic", available: true }],
    },
  };
  fetchHandler = async () =>
    Response.json({
      result: "proposed",
      id: "prop-42",
      model: "Claude Opus",
      branch: "fix/conflicts",
      base: "c".repeat(40),
      blocks: [
        {
          id: "b1",
          path: "src/app.ts",
          pr: "const a = 1;",
          develop: "const a = 2;",
          text: "const a = 3;",
          before: "",
          after: "",
        },
      ],
    });
  env.conflictDialog(previewPR);
  await flushMicrotasks();

  const previewButtons = walk(detailContent).filter((n) => n.tagName === "BUTTON");
  expect(previewButtons.map((b) => textOf(b))).toEqual([
    "Cerrar",
    "Descartar propuesta",
    "Aplicar al PR",
  ]);
  const discardBtn = previewButtons[1]!;
  expect(discardBtn.classList.contains("discard")).toBeTrue();
  expect(discardBtn.className).toBe("btn discard");

  // Clicking Cerrar closes modal without sending action=discard
  const previewCloseBtn = previewButtons[0]!;
  previewCloseBtn.onclick();
  expect(detailDialog.open).toBeFalse();
  expect(requests.some((req) => req.action === "discard")).toBeFalse();

  // 6. Write mutation (apply) network failure still locks with recoverable: false and no retry timer
  env.conflictDialog(previewPR);
  await flushMicrotasks();
  const applyBtn = findButton("Aplicar al PR");
  expect(applyBtn).toBeTruthy();
  fetchHandler = async () => {
    throw new Error("connection reset");
  };
  await applyBtn.onclick();
  expect(activeTimers.size).toBe(0);
  const applyAlert = walk(detailContent).find((n) => n.getAttribute("role") === "alert");
  expect(textOf(applyAlert)).toContain("No se pudo confirmar el estado");
  expect(findButton("Reintentar consulta")).toBeUndefined();
  expect(findButton("Cerrar")).toBeTruthy();
  expect(findButton("Actualizar panel")).toBeTruthy();
});

test("processingInfo renders retry timestamps, switches timed active waits to clock icon, and omits merge on Astra error Loop PR detail", async () => {
  const futureUntil = Date.now() + 5 * 60_000;
  const pastUntil = Date.now() - 60_000;
  const expectedTime = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(futureUntil));
  const expectedDate = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(futureUntil));

  const astraErrorRow = {
    repo: "stitch-orchestrator",
    num: 601,
    title: "Astra error Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "a".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopFailed: true,
    loopBlock:
      "No se pudo confirmar la evaluación de Astra para este commit. Podés reintentarla manualmente.",
    eligibility: { status: "excluded", source: "worker", reasons: ["astra-error"] },
    processing: {
      status: "blocked",
      reason:
        "No se pudo confirmar la evaluación de Astra para este commit. Podés reintentarla manualmente.",
    },
    codexReview: "APPROVED",
    canMerge: false,
  };
  const ciFailedRow = {
    repo: "stitch-orchestrator",
    num: 606,
    title: "CI failed Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "f".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopFailed: true,
    loopRetryAt: futureUntil,
    loopBlock:
      "Falta un resultado válido y exitoso de ambos controles de CI. Se volverá a consultar GitHub.",
    processing: {
      status: "blocked",
      reason:
        "Falta un resultado válido y exitoso de ambos controles de CI. Se volverá a consultar GitHub.",
      until: futureUntil,
    },
    canMerge: false,
  };
  const backoffRow = {
    repo: "stitch-orchestrator",
    num: 602,
    title: "Backoff Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "b".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    loopRetryAt: futureUntil,
    loopBlock:
      "El proveedor limitó las consultas. El worker reintentará la evaluación automáticamente.",
    processing: {
      status: "active",
      reason:
        "El proveedor limitó las consultas. El worker reintentará la evaluación automáticamente.",
      until: futureUntil,
    },
    canMerge: false,
  };
  const runningRow = {
    repo: "stitch-orchestrator",
    num: 603,
    title: "Actively running Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "c".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    processing: {
      status: "active",
      reason: "Esperando la revisión de Codex para este commit.",
    },
    canMerge: false,
  };
  const embeddedArtRow = {
    repo,
    num: 604,
    title: "Embedded ART reason PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "d".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    processing: {
      status: "eligible",
      reason: `Espera otro PR compatible hasta las ${expectedTime} ART.`,
      until: futureUntil,
    },
    canMerge: false,
  };
  const expiredActiveRow = {
    repo: "stitch-orchestrator",
    num: 605,
    title: "Expired timer Loop PR",
    state: "OPEN",
    draft: false,
    base: "develop",
    sha: "e".repeat(40),
    updated: "2026-04-01T12:00:00Z",
    batchId: null,
    loopPR: true,
    processing: {
      status: "active",
      reason: "Se volverán a verificar la base y los dos controles de CI en GitHub.",
      until: pastUntil,
    },
    canMerge: false,
  };

  const rows = [
    astraErrorRow,
    ciFailedRow,
    backoffRow,
    runningRow,
    embeddedArtRow,
    expiredActiveRow,
  ];
  const snap = sampleSnapshot({
    repos: [repo],
    prRepos: [repo, "stitch-orchestrator"],
    batchRepos: [repo],
    batches: [],
    rows,
  });
  const h = createPanelHarness(snap, {
    hash: "#prs",
    fetchImpl: async (url: string) => {
      if (url.startsWith("/dashboard/prs?")) {
        return Response.json({
          items: rows,
          total: rows.length,
          page: 0,
          pageSize: 10,
          counts: { "": rows.length, eligible: 1, active: 3, blocked: 2, manual: 0, closed: 0 },
          otherCount: 0,
        });
      }
      if (url.startsWith("/dashboard/pr?")) {
        return Response.json({
          pr: astraErrorRow,
          scopeDecision: {
            verdict: "error",
            model: "Astra",
            base: "f".repeat(40),
            updated: Date.now(),
            reason: "Provider 500",
          },
        });
      }
      return Response.json(snap);
    },
  });
  for (const id of ["i-clock", "i-pulse", "i-reject", "i-check"]) {
    h.elements.set(id, { id });
  }
  h.elements.get("repo").onchange?.();
  await Promise.resolve();
  await Promise.resolve();

  const walk = (node: any, out: any[] = []): any[] => {
    if (!node || typeof node !== "object") return out;
    out.push(node);
    for (const child of node.children ?? []) walk(child, out);
    return out;
  };
  const textOf = (node: any): string =>
    typeof node === "string"
      ? node
      : (node?.textContent || "") + (node?.children ?? []).map(textOf).join(" ");
  const iconHrefs = (node: any): string[] =>
    walk(node)
      .filter((n) => n.tagName === "USE")
      .map((n) => n.getAttribute("href"));

  const prRows = walk(h.elements.get("list")).filter((n) =>
    String(n.className || "").includes("pr-row"),
  );
  const rowByPr = (num: number) => prRows.find((r) => textOf(r).includes("#" + num));

  // Persisted Astra error row: keeps reject icon and omits retry timestamp.
  const r601 = rowByPr(601);
  expect(
    walk(r601).find((n) => String(n.className || "").includes("processing-until")),
  ).toBeUndefined();
  expect(iconHrefs(r601)).toContain("#i-reject");

  // Timed blocked row (ci_failed): renders HH:MM ART with full date tooltip and keeps reject icon.
  const r606 = rowByPr(606);
  const until606 = walk(r606).find((n) => String(n.className || "").includes("processing-until"));
  expect(until606).toBeDefined();
  expect(textOf(until606)).toBe(`Reintenta ${expectedTime} ART`);
  expect(until606.title).toContain(expectedDate);
  expect(iconHrefs(r606)).toContain("#i-reject");

  // Timed active row (backoff): switches pulse icon to clock and renders retry time.
  const r602 = rowByPr(602);
  const until602 = walk(r602).find((n) => String(n.className || "").includes("processing-until"));
  expect(until602).toBeDefined();
  expect(textOf(until602)).toBe(`Reintenta ${expectedTime} ART`);
  expect(until602.title).toContain(expectedDate);
  expect(iconHrefs(r602)).toContain("#i-clock");
  expect(iconHrefs(r602)).not.toContain("#i-pulse");

  // Untimed active row: keeps pulse icon and omits retry timestamp.
  const r603 = rowByPr(603);
  expect(
    walk(r603).find((n) => String(n.className || "").includes("processing-until")),
  ).toBeUndefined();
  expect(iconHrefs(r603)).toContain("#i-pulse");

  // Row with ART already in reason: does not duplicate timestamp.
  const r604 = rowByPr(604);
  expect(
    walk(r604).find((n) => String(n.className || "").includes("processing-until")),
  ).toBeUndefined();

  // Expired active row: omits retry timestamp and keeps pulse icon.
  const r605 = rowByPr(605);
  expect(
    walk(r605).find((n) => String(n.className || "").includes("processing-until")),
  ).toBeUndefined();
  expect(iconHrefs(r605)).toContain("#i-pulse");

  // PR detail modal for Astra error Loop PR shows manual retry button without retry timer and omits manual merge button.
  const open601 = walk(r601).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === "pr:stitch-orchestrator#601",
  );
  expect(open601).toBeDefined();
  open601.onclick?.();
  await new Promise((r) => setTimeout(r, 0));
  const detailNode = h.elements.get("detail-content");
  const detailText = textOf(detailNode);
  expect(detailText).toContain("Reintentar evaluación de Astra");
  expect(detailText).not.toContain(`Reintenta ${expectedTime} ART`);
  const detailButtons = walk(detailNode)
    .filter((n) => n.tagName === "BUTTON")
    .map((n) => textOf(n));
  expect(detailButtons.some((t) => /merge|integrar/i.test(t))).toBe(false);
});

test("conflictDialog preview resets both #detail and .dialog-body scrollTop to 0 and keeps .dialog-actions inside .resolution-panel", async () => {
  type FakeNode = {
    tagName: string;
    className: string;
    textContent: string;
    type: string;
    value: string;
    checked: boolean;
    disabled: boolean;
    href: string;
    open?: boolean;
    scrollTop: number;
    isConnected: boolean;
    parentNode: FakeNode | null;
    children: (FakeNode | string)[];
    attrs: Map<string, string>;
    onclick?: () => void;
    onchange?: () => void;
    append: (...items: (FakeNode | string | null | undefined)[]) => void;
    replaceChildren: (...items: (FakeNode | string | null | undefined)[]) => void;
    setAttribute: (name: string, value: string) => void;
    getAttribute: (name: string) => string | null;
    querySelector: (selector: string) => FakeNode | null;
    querySelectorAll: (selector: string) => FakeNode[];
    closest: (selector: string) => FakeNode | null;
    addEventListener: () => void;
    close: () => void;
  };
  const walk = (root: FakeNode): FakeNode[] => {
    const out: FakeNode[] = [root];
    for (const child of root.children) {
      if (child && typeof child === "object") out.push(...walk(child));
    }
    return out;
  };
  const textOf = (node: FakeNode): string =>
    node.textContent +
    node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
  const matchesClass = (node: FakeNode, cls: string) => node.className.split(/\s+/).includes(cls);
  const makeNode = (tag: string, className = ""): FakeNode => {
    const node: FakeNode = {
      tagName: tag.toUpperCase(),
      className,
      textContent: "",
      type: "",
      value: "",
      checked: false,
      disabled: false,
      href: "",
      scrollTop: 0,
      isConnected: true,
      parentNode: null,
      children: [],
      attrs: new Map(),
      append(...items) {
        for (const item of items) {
          if (item === null || item === undefined) continue;
          if (typeof item === "object") item.parentNode = node;
          node.children.push(item);
        }
      },
      replaceChildren(...items) {
        for (const child of node.children) {
          if (child && typeof child === "object") child.parentNode = null;
        }
        node.children = [];
        node.append(...items);
      },
      setAttribute(name, value) {
        node.attrs.set(name, String(value));
      },
      getAttribute(name) {
        return node.attrs.get(name) ?? null;
      },
      querySelector(selector) {
        if (selector.startsWith(".")) {
          const cls = selector.slice(1);
          return walk(node).find((n) => n !== node && matchesClass(n, cls)) ?? null;
        }
        return null;
      },
      querySelectorAll(selector) {
        const tags = new Set(selector.split(",").map((s) => s.trim().toUpperCase()));
        return walk(node).filter((n) => n !== node && tags.has(n.tagName));
      },
      closest(selector) {
        if (!selector.startsWith(".")) return null;
        const cls = selector.slice(1);
        let cur: FakeNode | null = node;
        while (cur) {
          if (matchesClass(cur, cls)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      addEventListener() {},
      close() {
        node.open = false;
      },
    };
    return node;
  };
  const el = (tag: string, className = "", ...kids: (FakeNode | string)[]) => {
    const node = makeNode(tag, className);
    if (kids.length === 1 && typeof kids[0] === "string") node.textContent = kids[0];
    else node.append(...kids);
    return node;
  };
  const div = (className = "", ...kids: (FakeNode | string)[]) => el("div", className, ...kids);
  const span = (className = "", ...kids: (FakeNode | string)[]) => el("span", className, ...kids);
  const button = (
    className: string,
    title: string,
    onclick: () => void,
    ...kids: (FakeNode | string)[]
  ) => {
    const node = el("button", className, ...kids);
    node.setAttribute("title", title);
    node.onclick = onclick;
    return node;
  };

  const detail = makeNode("dialog");
  detail.open = true;
  const detailContent = makeNode("div");
  const dialogBody = makeNode("div", "dialog-body");
  detailContent.append(dialogBody);
  detail.append(detailContent);

  const { conflictDialog } = new Function(
    "$",
    "el",
    "div",
    "span",
    "button",
    "icon",
    "link",
    "fields",
    "reviewModels",
    "createModalMutation",
    "postForm",
    "displayList",
    "githubBase",
    "showDetail",
    "refresh",
    "wirePrDialogTrigger",
    `${uiText("conflicts.js")}
    return { conflictDialog };`,
  )(
    (id: string) => (id === "detail" ? detail : null),
    el,
    div,
    span,
    button,
    (name: string) => el("svg", `icon icon-${name}`),
    (repo: string, num: number, label: string) => el("a", "", `${repo}#${num} ${label}`),
    (...entries: [string, string][]) =>
      el("dl", "fields", ...entries.map(([k, v]) => el("dd", "", `${k}:${v}`))),
    { opus: "Claude Opus", gpt: "GPT-5.4" },
    () => ({
      feedback: div("modal-feedback"),
      setIdle() {},
      setSubmitting() {},
      setStale() {},
      setError() {},
    }),
    async () => ({
      reloaded: false,
      stale: false,
      data: {
        result: "proposed",
        id: "prop-1",
        model: "Claude Opus",
        branch: "feature/long-conflict",
        base: "bbbbbbb1234567890",
        blocks: Array.from({ length: 6 }, (_, i) => ({
          id: `H${i + 1}`,
          path: `src/file-${i + 1}.ts`,
          pr: `const prLine${i + 1} = true;`,
          develop: `const devLine${i + 1} = false;`,
          text: `const mergedLine${i + 1} = true;`,
          before: "// before\n",
          after: "\n// after",
        })),
      },
    }),
    () => {},
    (repo: string) => "https://github.com/franprince/" + repo,
    (_title: string, ...content: FakeNode[]) => {
      dialogBody.replaceChildren(...content);
      dialogBody.scrollTop = 0;
    },
    () => {},
    (btn: FakeNode) => btn,
  );

  const pr = {
    repo: "stitch-orchestrator",
    num: 42,
    title: "Long conflict proposal",
    sha: "a".repeat(40),
    base: "develop",
    conflictFix: {
      result: "ready",
      models: [{ family: "opus", provider: "Anthropic", available: true }],
    },
  };

  conflictDialog(pr);

  // Simulate user having scrolled down in .dialog-body and #detail (e.g. max-height: 560px whole-dialog scroll) before preview loads.
  dialogBody.scrollTop = 420;
  detail.scrollTop = 180;

  const checkbox = walk(dialogBody).find((n) => n.tagName === "INPUT" && n.type === "checkbox");
  const generateBtn = walk(dialogBody).find(
    (n) => n.tagName === "BUTTON" && n.textContent === "Generar propuesta",
  );
  expect(checkbox).toBeTruthy();
  expect(generateBtn).toBeTruthy();
  checkbox!.checked = true;
  checkbox!.onchange?.();
  await generateBtn!.onclick?.();

  expect(dialogBody.scrollTop).toBe(0);
  expect(detail.scrollTop).toBe(0);
  const actions = walk(dialogBody).find((n) => n.className.includes("dialog-actions"));
  expect(actions).toBeTruthy();
  expect(actions?.closest(".resolution-panel")).not.toBeNull();
  const actionButtons = walk(actions!)
    .filter((n) => n.tagName === "BUTTON")
    .map((n) => textOf(n));
  expect(actionButtons).toContain("Descartar propuesta");
  expect(actionButtons).toContain("Aplicar al PR");
});

test("openHelp, showDetail, and manual release #modal reset scrollTop on both <dialog> and .dialog-body", () => {
  const { api, document } = createPanelHarness(sampleSnapshot());

  const makeDialogBody = (owner: any) => {
    const body = {
      tagName: "DIV",
      className: "dialog-body",
      scrollTop: 0,
      children: [] as any[],
      append(...items: any[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: any[]) {
        this.children = [...items];
      },
    };
    owner.querySelector = (sel: string) => (sel === ".dialog-body" ? body : null);
    return body;
  };

  // 1. openHelp resets both #help and #help .dialog-body
  const helpDialog = document.getElementById("help");
  const helpBody = makeDialogBody(helpDialog);
  helpDialog.scrollTop = 240;
  helpBody.scrollTop = 360;
  api.openHelp();
  expect(helpDialog.open).toBeTrue();
  expect(helpDialog.scrollTop).toBe(0);
  expect(helpBody.scrollTop).toBe(0);

  // 2. showDetail resets both #detail and .dialog-body on initial open and when switching views while open
  const detailDialog = document.getElementById("detail");
  const detailContent = document.getElementById("detail-content");
  detailContent.querySelector = (sel: string) => {
    if (sel !== ".dialog-body") return null;
    const findBody = (node: any): any => {
      if (!node || typeof node !== "object") return null;
      if (typeof node.className === "string" && node.className.split(/\s+/).includes("dialog-body"))
        return node;
      for (const child of node.children ?? []) {
        const hit = findBody(child);
        if (hit) return hit;
      }
      return null;
    };
    for (const child of detailContent.children ?? []) {
      const hit = findBody(child);
      if (hit) return hit;
    }
    return null;
  };

  detailDialog.scrollTop = 190;
  api.showDetail("Primera vista", { tagName: "P", className: "", textContent: "Contenido 1" });
  expect(detailDialog.open).toBeTrue();
  expect(detailDialog.scrollTop).toBe(0);
  const firstBody = detailContent.querySelector(".dialog-body");
  expect(firstBody).toBeTruthy();
  expect(firstBody.scrollTop).toBe(0);

  // Simulate scrolling both #detail (short viewport) and a reused self-shelled .dialog-body before switching views
  detailDialog.scrollTop = 275;
  firstBody.scrollTop = 310;
  const selfShelledBody = {
    tagName: "DIV",
    className: "dialog-body",
    scrollTop: 415,
    children: [] as any[],
  };
  const selfShelledPanel = {
    tagName: "DIV",
    className: "selector-panel",
    children: [selfShelledBody],
  };
  api.showDetail("Selector de modelos", selfShelledPanel);
  expect(detailDialog.scrollTop).toBe(0);
  expect(selfShelledBody.scrollTop).toBe(0);

  // 3. Opening manual release #modal resets both #modal and #modal .dialog-body
  const modalDialog = document.getElementById("modal");
  const modalBody = makeDialogBody(modalDialog);
  modalDialog.scrollTop = 165;
  modalBody.scrollTop = 290;
  document.getElementById("new").onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalDialog.scrollTop).toBe(0);
  expect(modalBody.scrollTop).toBe(0);
});

test("showDetail with real .dialog-header keeps title and confirmation actions outside .dialog-body and updates title across views", () => {
  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("csrf-token"), "nonce-test");
  expect(html).toMatch(
    /<dialog id="detail" aria-labelledby="detail-title">\s*<div class="dialog-header">\s*<h2 id="detail-title" tabindex="-1"><\/h2>[\s\S]*?<button class="quiet dismiss"[\s\S]*?<\/div>\s*<div id="detail-content"><\/div>\s*<\/dialog>/,
  );

  const { api, document } = createPanelHarness(sampleSnapshot());
  const detailDialog = document.getElementById("detail");
  const detailHeader = document.createElement("div");
  detailHeader.className = "dialog-header";
  const detailTitle = document.getElementById("detail-title");
  detailTitle.tagName = "H2";
  detailTitle.tabIndex = -1;
  const dismissBtn = document.createElement("button");
  dismissBtn.className = "quiet dismiss";
  const detailContent = document.getElementById("detail-content");

  detailHeader.append(detailTitle, dismissBtn);
  detailTitle.parentNode = detailHeader;
  dismissBtn.parentNode = detailHeader;
  detailDialog.append(detailHeader, detailContent);
  detailHeader.parentNode = detailDialog;
  detailContent.parentNode = detailDialog;

  const hasClass = (node: any, cls: string) =>
    typeof node?.className === "string" && node.className.split(/\s+/).includes(cls);
  const findAll = (root: any, pred: (n: any) => boolean): any[] => {
    const out: any[] = [];
    const visit = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (pred(node)) out.push(node);
      for (const child of node.children ?? []) visit(child);
    };
    visit(root);
    return out;
  };
  const textOf = (node: any): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };

  const mergeRow = {
    repo: ownRepo,
    num: 12,
    sha: "a".repeat(40),
    title: "Test PR",
    base: "develop",
    codexReview: "CLEAN",
    canMerge: true,
  };
  api.confirmMerge(mergeRow);

  expect(detailDialog.open).toBeTrue();
  expect(detailTitle.parentNode).toBe(detailHeader);
  expect(detailTitle.textContent).toBe("Mergear en develop");
  expect(document.activeElement).toBe(detailTitle);
  expect(detailContent.contains(detailTitle)).toBeFalse();
  expect(detailContent.classList.contains("dialog-shell")).toBeFalse();
  expect(detailContent.children).toHaveLength(2);

  const [mergeBody, mergeFooter] = detailContent.children;
  expect(hasClass(mergeBody, "dialog-body")).toBeTrue();
  expect(hasClass(mergeFooter, "modal-footer")).toBeTrue();
  expect(findAll(mergeBody, (n) => n.id === "detail-title" || n.tagName === "H2")).toHaveLength(0);
  expect(findAll(mergeBody, (n) => hasClass(n, "modal-footer"))).toHaveLength(0);
  expect(findAll(mergeBody, (n) => hasClass(n, "dialog-actions"))).toHaveLength(0);
  expect(findAll(mergeBody, (n) => n.tagName === "BUTTON")).toHaveLength(0);
  expect(textOf(mergeBody)).toContain(`${ownRepo} #12`);
  expect(textOf(mergeBody)).toContain("integrará este PR en develop");

  const mergeActions = findAll(mergeFooter, (n) => hasClass(n, "dialog-actions"));
  expect(mergeActions).toHaveLength(1);
  const mergeButtons = findAll(mergeActions[0], (n) => n.tagName === "BUTTON").map((n) =>
    textOf(n),
  );
  expect(mergeButtons).toContain("Cancelar");
  expect(mergeButtons).toContain("Confirmar merge");

  const codexRow = {
    repo: ownRepo,
    num: 13,
    sha: "b".repeat(40),
    title: "Codex PR",
    base: "develop",
    state: "OPEN",
    reviewAction: { kind: "codex", status: "ready" },
  };
  api.confirmReview(codexRow);

  expect(detailTitle.parentNode).toBe(detailHeader);
  expect(detailTitle.textContent).toBe("Revisión de Codex sin merge");
  expect(document.activeElement).toBe(detailTitle);
  expect(detailContent.children).toHaveLength(2);

  const [reviewBody, reviewFooter] = detailContent.children;
  expect(hasClass(reviewBody, "dialog-body")).toBeTrue();
  expect(hasClass(reviewFooter, "modal-footer")).toBeTrue();
  expect(findAll(reviewBody, (n) => n.id === "detail-title" || n.tagName === "H2")).toHaveLength(0);
  expect(findAll(reviewBody, (n) => hasClass(n, "dialog-actions"))).toHaveLength(0);
  expect(textOf(reviewBody)).toContain(`${ownRepo} #13`);

  const reviewActions = findAll(reviewFooter, (n) => hasClass(n, "dialog-actions"));
  expect(reviewActions).toHaveLength(1);
  const reviewButtons = findAll(reviewActions[0], (n) => n.tagName === "BUTTON").map((n) =>
    textOf(n),
  );
  expect(reviewButtons).toContain("Cancelar");
  expect(reviewButtons).toContain("Pedir revisión");

  const selectorPanel = document.createElement("div");
  selectorPanel.className = "selector-panel";
  api.showDetail("Selector de modelos", selectorPanel);
  expect(detailTitle.parentNode).toBe(detailHeader);
  expect(detailTitle.textContent).toBe("Selector de modelos");
  expect(detailContent.classList.contains("dialog-shell")).toBeTrue();
  expect(detailContent.children).toEqual([selectorPanel]);
  expect(findAll(detailContent, (n) => n.id === "detail-title" || n.tagName === "H2")).toHaveLength(
    0,
  );

  api.confirmMerge(mergeRow);
  expect(detailContent.classList.contains("dialog-shell")).toBeFalse();
  expect(detailTitle.textContent).toBe("Mergear en develop");
});

test("only an authorized release project can change its own schedule at the current revision", async () => {
  const { send, login, panel } = setup();
  const settings = {
    repo,
    confirm: repo,
    revision: "0",
    mode: "manual",
    time: "10:00",
    days: "1,2,3",
    timeoutMinutes: "90",
    retries: "3",
    retryMinutes: "5",
  };
  const path = "/release-settings";
  const json = { accept: "application/json" };
  expect((await send(path, settings)).status).toBe(403);
  await login();
  const before = await (await send("/data")).json();
  expect(Object.keys(before.releaseSettings)).toEqual([repo]);
  expect(before.releaseSettings[repo].time).toBe("23:00");
  const input = { ...settings, csrf: before.csrf };
  expect((await send(path, input, "https://invalid.local", json)).status).toBe(403);
  expect((await send(path, { ...input, csrf: "fake" }, origin, json)).status).toBe(403);
  expect(
    (await send(path, { ...input, repo: "spoty-stats", confirm: "spoty-stats" }, origin, json))
      .status,
  ).toBe(400);
  expect((await send(path, { ...input, time: "25:00" }, origin, json)).status).toBe(400);
  const res = await send(path, input, origin, json);
  expect(res.status).toBe(200);
  expect((await res.json()).snapshot.releaseSettings[repo]).toMatchObject({
    revision: 1,
    scheduled: false,
    time: "10:00",
    nextAt: null,
    timeoutMinutes: 90,
    retries: 3,
    retryMinutes: 5,
  });
  expect((await send(path, input, origin, json)).status).toBe(409);
  expect(panel.releases.list()).toEqual([]);
  panel.releases.enqueue(repo, "v1");
  const x = panel.releases.list()[0];
  x.merge = "a".repeat(40);
  panel.releases.save(x, "failed");
  const retry = { repo, confirm: repo, csrf: before.csrf, retry: x.version };
  expect((await send("/release", { ...retry, retry: "bogus" }, origin, json)).status).toBe(409);
  expect((await send("/release", retry, origin, json)).status).toBe(200);
  expect(panel.releases.list()).toHaveLength(1);
  expect(panel.releases.list()[0]).toMatchObject({ state: "monitoring", merge: x.merge });
});

test("importApps recovers from HTTP 409 and fetch/save failures with retry focus and post-close loopNotice", async () => {
  const snapshot = { ...sampleSnapshot({ loopRepos: [repo] }), canImportLoops: true };
  let getMode: "409" | "500" | "ok" = "409";
  const deferred: {
    post: { resolve: (r: Response) => void; reject: (e: unknown) => void } | null;
  } = { post: null };
  let getCalls = 0;

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          return await new Promise<Response>((resolve, reject) => {
            deferred.post = { resolve, reject };
          });
        }
        getCalls++;
        if (getMode === "409") return new Response(null, { status: 409 });
        if (getMode === "500") return new Response(null, { status: 500 });
        return Response.json({
          apps: [
            { repo: "new-app", branch: "develop", key: "pick-1", status: "available" },
            { repo: "readonly-app", branch: "main", key: "pick-2", status: "available" },
            { repo, status: "added" },
            { repo: "paused-app", status: "paused" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({ active: 0, limit: 5, revision: 0, projects: [] });
      }
      return Response.json(snapshot);
    },
  });

  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");

  // 1. HTTP 409 paused state shows retry, relabels cancel to Cerrar, and focuses retry.
  await get("loop-import").onclick();
  expect(getCalls).toBe(1);
  expect(get("detail").open).toBeTrue();
  {
    const [status] = dialog().querySelectorAll("p");
    const [cancel, retry, submit] = dialog().querySelectorAll("button");
    expect(status.textContent).toBe("Reanudá el orquestador para consultar Stitch.");
    expect(submit.hidden).toBeTrue();
    expect(retry.hidden).toBeFalse();
    expect(cancel.textContent).toBe("Cerrar");
    expect(cancel.getAttribute("aria-label")).toBe("Cerrar");
    expect(h.document.activeElement).toBe(retry);

    // 2. Retrying from 409 when GET fails triggers failed() with Cerrar aria-label and retry focus.
    getMode = "500";
    await retry.onclick();
  }
  expect(getCalls).toBe(2);
  {
    const [cancel, retry, submit] = dialog().querySelectorAll("button");
    const [, feedback] = dialog().querySelectorAll("p");
    expect(feedback.textContent).toBe("No se pudieron consultar las apps de Stitch.");
    expect(submit.hidden).toBeTrue();
    expect(retry.hidden).toBeFalse();
    expect(cancel.textContent).toBe("Cerrar");
    expect(cancel.getAttribute("aria-label")).toBe("Cerrar");
    expect(h.document.activeElement).toBe(retry);

    // 3. Retrying after resume loads apps and uses wrapping <label> text without aria-label override.
    getMode = "ok";
    await retry.onclick();
  }
  expect(getCalls).toBe(3);
  const labels = dialog().querySelectorAll("label");
  const inputs = dialog().querySelectorAll("input");
  expect(labels).toHaveLength(2);
  expect(inputs).toHaveLength(2);
  for (const input of inputs) {
    expect(input.getAttribute("aria-label")).toBeNull();
  }
  const labelText = (node: any): string =>
    (node.children || [])
      .map((child: any) => (typeof child === "string" ? child : labelText(child)))
      .join(" ") ||
    node.textContent ||
    "";
  expect(labelText(labels[0])).toContain("new-app");
  expect(labelText(labels[0])).toContain("Rama develop");
  expect(labelText(labels[1])).toContain("readonly-app");
  expect(labelText(labels[1])).toContain("Rama main · Solo lectura");

  // 4. Closing the dialog during an in-flight POST emits loopNotice(..., true) on stale 409,
  //    and does not set dataset.sync so refresh() preserves the error banner.
  {
    const [, , submit] = dialog().querySelectorAll("button").slice(-3);
    inputs[0].checked = true;
    inputs[0].onchange();
    const pending = submit.onclick();
    get("detail").close();
    expect(get("detail").open).toBeFalse();
    deferred.post?.resolve(new Response(null, { status: 409 }));
    await pending;
    const noticeBox = get("notice");
    expect(noticeBox.hidden).toBeFalse();
    expect(noticeBox.firstElementChild.textContent).toBe(
      "Cambió el catálogo. Volvé a consultar las apps.",
    );
    expect(noticeBox.dataset.scope).toBe("loops");
    expect(noticeBox.dataset.sync).toBeUndefined();
    await h.api.refresh();
    expect(noticeBox.hidden).toBeFalse();
  }

  // 5. Closing the dialog during an in-flight POST emits loopNotice(..., true) on network error.
  await get("loop-import").onclick();
  {
    const [pick] = dialog().querySelectorAll("input");
    const [, , submit] = dialog().querySelectorAll("button").slice(-3);
    pick.checked = true;
    pick.onchange();
    const pending = submit.onclick();
    get("detail").close();
    deferred.post?.reject(new Error("network down"));
    await pending;
    const noticeBox = get("notice");
    expect(noticeBox.hidden).toBeFalse();
    expect(noticeBox.firstElementChild.textContent).toBe(
      "No se pudo confirmar la importación. Consultá el catálogo antes de reintentar.",
    );
    expect(noticeBox.dataset.scope).toBe("loops");
    expect(noticeBox.dataset.sync).toBeUndefined();
    await h.api.refresh();
    expect(noticeBox.hidden).toBeFalse();
  }

  // 6. Keeping the dialog open during a stale POST focuses retry and labels cancel Cerrar.
  await get("loop-import").onclick();
  {
    const [pick] = dialog().querySelectorAll("input");
    const [cancel, retry, submit] = dialog().querySelectorAll("button").slice(-3);
    pick.checked = true;
    pick.onchange();
    const pending = submit.onclick();
    deferred.post?.resolve(new Response(null, { status: 409 }));
    await pending;
    expect(get("detail").open).toBeTrue();
    expect(retry.hidden).toBeFalse();
    expect(cancel.textContent).toBe("Cerrar");
    expect(cancel.getAttribute("aria-label")).toBe("Cerrar");
    expect(h.document.activeElement).toBe(retry);
  }

  // 7. Shared submitCatalog remove flow also surfaces post-close errors and preserves them across refresh().
  await get("loop-import").onclick();
  {
    const removeBtn = dialog()
      .querySelectorAll("button")
      .find((b: any) => labelText(b) === "Quitar");
    expect(removeBtn).toBeDefined();
    removeBtn.onclick();
    const confirmBtn = dialog()
      .querySelectorAll("button")
      .find((b: any) => labelText(b) === "Confirmar");
    expect(confirmBtn).toBeDefined();
    const pending = confirmBtn.onclick();
    get("detail").close();
    deferred.post?.reject(new Error("remove network down"));
    await pending;
    const noticeBox = get("notice");
    expect(noticeBox.hidden).toBeFalse();
    expect(noticeBox.firstElementChild.textContent).toBe(
      "No se pudo quitar la app. Consultá el catálogo antes de reintentar.",
    );
    expect(noticeBox.dataset.scope).toBe("loops");
    expect(noticeBox.dataset.sync).toBeUndefined();
    await h.api.refresh();
    expect(noticeBox.hidden).toBeFalse();
  }
});

test("importApps sets dataset.sync on the Sincronizando notice and refresh() clears it automatically", async () => {
  const snapshot = { ...sampleSnapshot({ loopRepos: [repo] }), canImportLoops: true };
  let imported = false;
  const refreshGate: { resolve: ((r: Response) => void) | null } = { resolve: null };
  let holdNextDataRefresh = false;

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, options) => {
      if (url === "/dashboard/loops/apps") {
        if (options?.method === "POST") {
          imported = true;
          holdNextDataRefresh = true;
          return Response.json({ result: "imported", csrf: "next" });
        }
        return Response.json({
          apps: [
            { repo: "new-app", branch: "develop", key: "pick-1", status: "available" },
            { repo: "second-app", branch: "develop", key: "pick-2", status: "available" },
          ],
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({ active: 0, limit: 5, revision: 0, projects: [] });
      }
      if (url === "/dashboard/data" && holdNextDataRefresh) {
        holdNextDataRefresh = false;
        return await new Promise<Response>((resolve) => {
          refreshGate.resolve = resolve;
        });
      }
      return Response.json(
        imported
          ? {
              ...snapshot,
              csrf: "next",
              loopRepos: [repo, "new-app", "second-app"],
              prRepos: [...snapshot.prRepos, "new-app", "second-app"],
            }
          : snapshot,
      );
    },
  });

  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");

  await get("loop-import").onclick();
  const [first, second] = dialog().querySelectorAll("input");
  const [, , submit] = dialog().querySelectorAll("button");
  first.checked = true;
  first.onchange();
  second.checked = true;
  second.onchange();

  const submitPromise = submit.onclick();
  // Wait for POST /dashboard/loops/apps to finish and trigger refresh().
  for (let i = 0; i < 10 && !refreshGate.resolve; i++) await Promise.resolve();
  expect(refreshGate.resolve).not.toBeNull();

  // While post-import refresh() is in flight, #notice displays Sincronizando… with dataset.sync.
  const noticeBox = get("notice");
  expect(noticeBox.hidden).toBeFalse();
  expect(noticeBox.firstElementChild.textContent).toBe("Apps importadas. Sincronizando…");
  expect(noticeBox.dataset.scope).toBe("loops");
  expect(noticeBox.dataset.sync).toBe("loops");

  // Once refresh() resolves, #notice is automatically cleared.
  refreshGate.resolve?.(
    Response.json({
      ...snapshot,
      csrf: "next",
      loopRepos: [repo, "new-app", "second-app"],
      prRepos: [...snapshot.prRepos, "new-app", "second-app"],
    }),
  );
  await submitPromise;
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeBox.dataset.sync).toBeUndefined();
  expect(noticeBox.dataset.scope).toBeUndefined();
});

test("importApps ignores failed initial GET after modal is closed or reopened", async () => {
  const snapshot = { ...sampleSnapshot({ loopRepos: [repo] }), canImportLoops: true };
  const pendingGets: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url === "/dashboard/loops/apps") {
        return await new Promise<Response>((resolve, reject) => {
          pendingGets.push({ resolve, reject });
        });
      }
      if (url === "/dashboard/loops") {
        return Response.json({ active: 0, limit: 5, revision: 0, projects: [] });
      }
      return Response.json(snapshot);
    },
  });

  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const dialog = () => get("detail-content");
  const noticeBox = get("notice");
  noticeBox.hidden = true;

  // 1. Closing the modal while initial GET is in flight and having it fail must not show #notice.
  const firstOpen = get("loop-import").onclick();
  expect(get("detail").open).toBeTrue();
  expect(pendingGets).toHaveLength(1);
  get("detail").close();
  expect(get("detail").open).toBeFalse();
  pendingGets[0]?.reject(new Error("get timeout"));
  await firstOpen;
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeBox.firstElementChild.textContent).toBe("");

  // 2. Reopening the modal so a newer GET succeeds, then having an older GET fail (HTTP 500),
  //    must not show #notice or clobber the reopened modal.
  const staleOpen = get("loop-import").onclick();
  expect(pendingGets).toHaveLength(2);
  get("detail").close();
  const freshOpen = get("loop-import").onclick();
  expect(pendingGets).toHaveLength(3);
  pendingGets[2]?.resolve(
    Response.json({
      apps: [{ repo: "new-app", branch: "develop", key: "pick-1", status: "available" }],
    }),
  );
  await freshOpen;
  expect(get("detail").open).toBeTrue();
  expect(dialog().querySelectorAll("input")).toHaveLength(1);

  pendingGets[1]?.resolve(new Response(null, { status: 500 }));
  await staleOpen;
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeBox.firstElementChild.textContent).toBe("");
  expect(get("detail").open).toBeTrue();
  expect(dialog().querySelectorAll("input")).toHaveLength(1);
});

test("editReleasePolicy uses inline validation, hides time in manual mode, and preserves valid schedule payload", async () => {
  const { send, login } = setup();
  await login();
  const initialData = await (await send("/data")).json();
  const nextAt = Date.UTC(2026, 11, 24, 2, 0, 0);

  class PolicyFormData {
    entries: Array<[string, string]> = [];
    constructor(form: any) {
      const walkInputs = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (
          (node.tagName === "INPUT" || node.tagName === "SELECT" || node.tagName === "TEXTAREA") &&
          node.name &&
          !node.disabled
        ) {
          if (node.type === "checkbox" && !node.checked) return;
          this.entries.push([node.name, String(node.value ?? "")]);
        }
        for (const child of node.children ?? []) walkInputs(child);
      };
      walkInputs(form);
    }
    append(k: string, v: string) {
      this.entries.push([k, String(v)]);
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  let fetchCalls = 0;
  let lastSubmittedBody: Record<string, string> | null = null;
  const h = createPanelHarness(
    sampleSnapshot({
      csrf: initialData.csrf,
      publish: [repo],
      releaseSettings: {
        [repo]: {
          revision: 0,
          scheduled: true,
          days: [1, 2, 3, 4, 5],
          time: "23:00",
          timeoutMinutes: 60,
          retries: 2,
          retryMinutes: 5,
          nextAt,
        },
      },
    }),
    {
      manualTimers: true,
      formData: PolicyFormData,
      fetchImpl: async (url, init) => {
        fetchCalls++;
        const params = new URLSearchParams(init?.body ?? "");
        lastSubmittedBody = Object.fromEntries(params.entries());
        const path = String(url).replace("/dashboard", "");
        return send(path, lastSubmittedBody, origin, { accept: "application/json" });
      },
    },
  );

  const detailEl = h.document.getElementById("detail");
  const detailContent = h.document.getElementById("detail-content");
  detailEl.append(detailContent);

  const findAll = (root: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!root || typeof root !== "object") return out;
    if (pred(root)) out.push(root);
    for (const child of root.children ?? []) findAll(child, pred, out);
    return out;
  };
  const textOf = (node: any): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };

  h.api.editReleasePolicy(repo);
  const form = findAll(detailContent, (el) => el.tagName === "FORM")[0];
  expect(form).toBeDefined();
  expect(form.noValidate).toBeTrue();

  const mode = findAll(form, (el) => el.tagName === "SELECT" && el.name === "mode")[0];
  const timeInput = findAll(form, (el) => el.tagName === "INPUT" && el.name === "time")[0];
  const timeRow = findAll(
    form,
    (el) => el.tagName === "LABEL" && (el.children ?? []).includes(timeInput),
  )[0];
  const daysFieldset = findAll(form, (el) => el.tagName === "FIELDSET")[0];
  const checkboxes = findAll(
    daysFieldset,
    (el) => el.tagName === "INPUT" && el.type === "checkbox",
  );
  const daysError = findAll(form, (el) => el.id === "policy-days-error")[0];
  const hint = findAll(form, (el) => el.className === "footer-hint")[0];
  const timeoutInput = findAll(form, (el) => el.name === "timeoutMinutes")[0];
  const retriesInput = findAll(form, (el) => el.name === "retries")[0];
  const retryMinutesInput = findAll(form, (el) => el.name === "retryMinutes")[0];
  const modalAlert = findAll(form, (el) => el.className.includes("modal-alert"))[0];

  expect(checkboxes).toHaveLength(7);
  expect(daysError.hidden).toBeTrue();
  expect(hint.textContent).toContain("La ventana dura una hora.");

  // 1. Uncheck all weekdays and submit in scheduled mode -> inline error, no fetch, no native tooltip.
  for (const box of checkboxes) box.checked = false;
  daysFieldset.onchange?.({ type: "change" });
  form.onsubmit({ preventDefault() {} });
  expect(fetchCalls).toBe(0);
  expect(daysError.hidden).toBeFalse();
  expect(daysError.textContent).toBe("Elegí al menos un día.");
  expect(daysFieldset.getAttribute("aria-invalid")).toBe("true");
  expect(h.document.activeElement).toBe(checkboxes[0]);

  // 2. Selecting any weekday immediately clears the inline error.
  checkboxes[0].checked = true;
  daysFieldset.onchange?.({ type: "change" });
  expect(daysError.hidden).toBeTrue();
  expect(daysError.textContent).toBe("");
  expect(daysFieldset.getAttribute("aria-invalid")).toBeNull();

  // 3. Out-of-bounds numeric values are caught inline before submitMutation.
  timeoutInput.value = "5";
  form.onsubmit({ preventDefault() {} });
  expect(fetchCalls).toBe(0);
  expect(timeoutInput.getAttribute("aria-invalid")).toBe("true");
  expect(textOf(modalAlert)).toContain("15");
  expect(h.document.activeElement).toBe(timeoutInput);
  timeoutInput.value = "60";
  timeoutInput.oninput?.({ type: "input" });
  expect(timeoutInput.getAttribute("aria-invalid")).toBeNull();

  retriesInput.value = "11";
  form.onsubmit({ preventDefault() {} });
  expect(fetchCalls).toBe(0);
  expect(retriesInput.getAttribute("aria-invalid")).toBe("true");
  retriesInput.value = "2";
  retriesInput.oninput?.({ type: "input" });

  retryMinutesInput.value = "0";
  form.onsubmit({ preventDefault() {} });
  expect(fetchCalls).toBe(0);
  expect(retryMinutesInput.getAttribute("aria-invalid")).toBe("true");
  retryMinutesInput.value = "5";
  retryMinutesInput.oninput?.({ type: "input" });

  // 4. Submitting an invalid time shows an inline error, and switching to Solo manual
  //    clears the time error, hides Hora de Buenos Aires and Días de publicación, updates hint,
  //    preserves last valid time & days even if zero days were checked, and saves with HTTP 200.
  timeInput.value = "21:30";
  timeInput.oninput?.({ type: "input" });
  timeInput.value = "99:99";
  form.onsubmit({ preventDefault() {} });
  expect(fetchCalls).toBe(0);
  expect(timeInput.getAttribute("aria-invalid")).toBe("true");
  expect(textOf(modalAlert)).toBe("Elegí un horario válido en formato HH:MM.");
  expect(h.document.activeElement).toBe(timeInput);

  for (const box of checkboxes) box.checked = false;
  daysFieldset.onchange?.({ type: "change" });
  mode.value = "manual";
  mode.onchange?.({ type: "change" });
  expect(timeRow.hidden).toBeTrue();
  expect(timeInput.value).toBe("21:30");
  expect(timeInput.getAttribute("aria-invalid")).toBeNull();
  expect(textOf(modalAlert)).toBe("");
  expect(daysFieldset.hidden).toBeTrue();
  expect(daysError.hidden).toBeTrue();
  expect(hint.textContent).not.toContain("La ventana dura una hora.");
  expect(hint.textContent).toContain("manual");

  form.setAttribute("action", "/dashboard/release-settings");
  form.onsubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchCalls).toBe(1);
  expect(lastSubmittedBody).toMatchObject({
    repo,
    mode: "manual",
    time: "21:30",
    days: "1",
    timeoutMinutes: "60",
    retries: "2",
    retryMinutes: "5",
  });
});

test("showReleases attributes next scheduled project(s) and splits active retry footer from policy settings", () => {
  const nextEarly = Date.UTC(2026, 11, 24, 2, 0, 0);
  const nextLate = Date.UTC(2026, 11, 25, 2, 0, 0);
  const retryAt = Date.UTC(2026, 11, 23, 23, 30, 0);
  const secondRepo = "spoty-stats";
  const thirdRepo = "asaichi-coffee";

  const makeRelease = (r: string, extra: Record<string, unknown> = {}) => ({
    repo: r,
    version: "nightly-2026-12-23",
    state: "failed",
    start: Date.UTC(2026, 11, 23, 23, 0, 0),
    updated: Date.UTC(2026, 11, 23, 23, 5, 0),
    retryAt: null,
    ...extra,
  });

  const snap = sampleSnapshot({
    publish: [repo, secondRepo, thirdRepo],
    stopped: [],
    releases: [makeRelease(repo, { retryAt }), makeRelease(secondRepo, { state: "done" })],
    releaseSettings: {
      [repo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: nextEarly,
      },
      [secondRepo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: nextLate,
      },
      [thirdRepo]: {
        revision: 0,
        scheduled: false,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: null,
      },
    },
  });

  const h = createPanelHarness(snap, { manualTimers: true });
  const detailContent = h.document.getElementById("detail-content");
  const projectsEl = h.document.getElementById("projects");
  const nextRepoEl = h.document.getElementById("next-release-repo");

  const findAll = (root: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!root || typeof root !== "object") return out;
    if (pred(root)) out.push(root);
    for (const child of root.children ?? []) findAll(child, pred, out);
    return out;
  };
  const textOf = (node: any): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };
  const modalTitle = () => textOf(findAll(detailContent, (el) => el.id === "detail-title")[0]);

  // 1. Single earliest unpaused project is shown under Próxima ventana.
  h.api.showReleases([repo, secondRepo, thirdRepo]);
  expect(nextRepoEl.hidden).toBeFalse();
  expect(nextRepoEl.textContent).toBe(repo);
  const latest = findAll(h.elements.get("project-board"), (el) => el.className === "board-release");
  expect(textOf(latest[0])).toContain("Reintento · ");
  expect(textOf(latest[0])).not.toContain("Próxima · ");

  // 2. Active retryAt splits the footer: Reintento opens releaseDetail, settings icon opens editReleasePolicy.
  const cards = projectsEl.children;
  expect(cards).toHaveLength(3);
  const retryCard = cards[0];
  const retryFooter = findAll(retryCard, (el) => el.className.includes("policy-footer"))[0];
  expect(retryFooter).toBeDefined();
  const retryBtn = findAll(retryFooter, (el) => el.className.includes("policy-retry"))[0];
  const settingsBtn = findAll(retryFooter, (el) => el.className.includes("policy-settings"))[0];
  expect(textOf(retryBtn)).toContain("Reintento ·");
  expect(settingsBtn.getAttribute("aria-label")).toBe("Configurar releases de " + repo);

  retryBtn.onclick?.({ type: "click" });
  expect(modalTitle()).toBe(repo);
  expect(textOf(detailContent)).toContain("nightly-2026-12-23");
  expect(
    findAll(
      detailContent,
      (el) =>
        el.tagName === "FORM" && findAll(el, (c) => c.className === "release-policy").length > 0,
    ),
  ).toHaveLength(0);

  settingsBtn.onclick?.({ type: "click" });
  expect(modalTitle()).toBe("Releases · " + repo);
  expect(
    findAll(
      detailContent,
      (el) =>
        el.tagName === "FORM" && findAll(el, (c) => c.className === "release-policy").length > 0,
    ),
  ).toHaveLength(1);

  // 3. Non-retry card keeps single .policy-edit button with aria-haspopup="dialog".
  const normalCard = cards[1];
  expect(findAll(normalCard, (el) => el.className.includes("policy-footer"))).toHaveLength(0);
  const normalEditButtons = findAll(normalCard, (el) => el.className.includes("policy-edit"));
  expect(normalEditButtons).toHaveLength(1);
  expect(normalEditButtons[0].getAttribute("aria-haspopup")).toBe("dialog");

  // 4. Multiple projects sharing earliest nextAt render "<repo> y N más".
  h.api.getData().releaseSettings[secondRepo].nextAt = nextEarly;
  h.api.showReleases([repo, secondRepo, thirdRepo]);
  expect(nextRepoEl.hidden).toBeFalse();
  expect(nextRepoEl.textContent).toBe(repo + " y 1 más");

  // 5. No scheduled project hides #next-release-repo.
  h.api.showReleases([thirdRepo]);
  expect(nextRepoEl.hidden).toBeTrue();
  expect(nextRepoEl.textContent).toBe("");
});

test("showReleases and releaseDetail suppress retry and schedule countdowns when paused per project or globally", () => {
  const nextAt = Date.UTC(2026, 11, 24, 2, 0, 0);
  const retryAt = Date.UTC(2026, 11, 23, 23, 30, 0);
  const secondRepo = "spoty-stats";
  const thirdRepo = "asaichi-coffee";

  const makeRelease = (r: string, extra: Record<string, unknown> = {}) => ({
    repo: r,
    version: "nightly-2026-12-23",
    state: "failed",
    start: Date.UTC(2026, 11, 23, 23, 0, 0),
    updated: Date.UTC(2026, 11, 23, 23, 5, 0),
    retryAt: null,
    ...extra,
  });

  const retryRelease = makeRelease(repo, { retryAt });
  const snap = sampleSnapshot({
    publish: [repo, secondRepo, thirdRepo],
    stopped: [repo, thirdRepo],
    releases: [retryRelease, makeRelease(secondRepo, { state: "done" })],
    releaseSettings: {
      [repo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt,
      },
      [secondRepo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt,
      },
      [thirdRepo]: {
        revision: 0,
        scheduled: false,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: null,
      },
    },
  });

  const h = createPanelHarness(snap, { manualTimers: true });
  const detailContent = h.document.getElementById("detail-content");
  const projectsEl = h.document.getElementById("projects");

  const findAll = (root: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!root || typeof root !== "object") return out;
    if (pred(root)) out.push(root);
    for (const child of root.children ?? []) findAll(child, pred, out);
    return out;
  };
  const textOf = (node: any): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };
  const modalTitle = () => textOf(findAll(detailContent, (el) => el.id === "detail-title")[0]);
  const fieldValue = (label: string): string => {
    const terms = findAll(detailContent, (el) => el.tagName === "DT");
    const defs = findAll(detailContent, (el) => el.tagName === "DD");
    const idx = terms.findIndex((dt) => textOf(dt) === label);
    return idx >= 0 ? textOf(defs[idx]) : "";
  };

  // 1. Per-project pause: paused retry card and paused manual card hide countdowns and show "En pausa".
  h.api.showReleases([repo, secondRepo, thirdRepo]);
  const [pausedRetryCard, activeCard, pausedManualCard] = projectsEl.children;

  for (const card of [pausedRetryCard, pausedManualCard]) {
    expect(findAll(card, (el) => el.className.includes("policy-footer"))).toHaveLength(0);
    expect(findAll(card, (el) => el.className.includes("policy-retry"))).toHaveLength(0);
    const editBtn = findAll(card, (el) => el.className.includes("policy-edit"))[0];
    expect(editBtn).toBeDefined();
    expect(editBtn.disabled).toBeFalsy();
    expect(editBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(textOf(editBtn)).toBe("En pausa");
    expect(textOf(editBtn)).not.toContain("Reintento · ");
    expect(textOf(editBtn)).not.toContain("Próxima · ");
  }

  // Clicking .policy-edit on a paused card still opens editReleasePolicy.
  const pausedEditBtn = findAll(pausedRetryCard, (el) => el.className.includes("policy-edit"))[0];
  pausedEditBtn.onclick?.({ type: "click" });
  expect(modalTitle()).toBe("Releases · " + repo);
  expect(
    findAll(
      detailContent,
      (el) =>
        el.tagName === "FORM" && findAll(el, (c) => c.className === "release-policy").length > 0,
    ),
  ).toHaveLength(1);

  // Unpaused project card still shows its schedule countdown.
  const activeEditBtn = findAll(activeCard, (el) => el.className.includes("policy-edit"))[0];
  expect(textOf(activeEditBtn)).toContain("Próxima · ");
  expect(activeEditBtn.getAttribute("aria-haspopup")).toBe("dialog");

  // 2. releaseDetail shows "En pausa" for "Próximo intento" when paused per project.
  h.api.releaseDetail(retryRelease);
  expect(fieldValue("Próximo intento")).toBe("En pausa");
  expect(textOf(detailContent)).toContain(
    "El proyecto está en pausa. Reanudalo para reintentar la release.",
  );
  const pausedModalRetryBtn = findAll(
    detailContent,
    (el) => el.tagName === "BUTTON" && textOf(el).includes("Reintentar release"),
  )[0];
  expect(pausedModalRetryBtn.disabled).toBeTrue();

  // 3. Global pause ("*") suppresses countdowns on all project cards and in releaseDetail.
  h.api.getData().stopped = ["*"];
  h.api.showReleases([repo, secondRepo, thirdRepo]);
  for (const card of projectsEl.children) {
    expect(findAll(card, (el) => el.className.includes("policy-footer"))).toHaveLength(0);
    const editBtn = findAll(card, (el) => el.className.includes("policy-edit"))[0];
    expect(editBtn).toBeDefined();
    expect(editBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(textOf(editBtn)).toBe("En pausa");
    expect(textOf(editBtn)).not.toContain("Reintento · ");
    expect(textOf(editBtn)).not.toContain("Próxima · ");
  }
  h.api.releaseDetail(retryRelease);
  expect(fieldValue("Próximo intento")).toBe("En pausa");

  // 4. After resume, releaseDetail restores the retry timestamp and showReleases restores countdowns.
  h.api.getData().stopped = [];
  h.api.releaseDetail(retryRelease);
  expect(fieldValue("Próximo intento")).toContain(" ART");
  expect(fieldValue("Próximo intento")).not.toBe("En pausa");
  const resumedModalRetryBtn = findAll(
    detailContent,
    (el) => el.tagName === "BUTTON" && textOf(el).includes("Reintentar release"),
  )[0];
  expect(resumedModalRetryBtn.disabled).toBeFalse();

  h.api.showReleases([repo, secondRepo, thirdRepo]);
  expect(
    findAll(projectsEl.children[0], (el) => el.className.includes("policy-retry")),
  ).toHaveLength(1);
  expect(textOf(projectsEl.children[1])).toContain("Próxima · ");
});

test("dashboardPage includes #next-release-repo in the schedule card", () => {
  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("csrf-token"), "test-nonce");
  expect(html).toContain('id="next-release-repo"');
});

test("Loops surfaces blocked/error goals globally, separates calm info/healthy progress, localizes health labels, and marks collapsed blocked projects", async () => {
  const repoB = "asaichi-coffee";
  const snapshot = sampleSnapshot({ loopRepos: [repo, repoB] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    automation: {
      [repo]: { enabled: true, astra: true },
      [repoB]: { enabled: true, astra: true },
    },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        at: Date.now(),
        githubAt: Date.now(),
        githubStale: false,
        goals: [
          {
            id: "g-opt",
            title: "Accesibilidad",
            health: 3,
            progress: "Óptimo",
            progressTone: "healthy",
          },
          {
            id: "g-blk",
            title: "Práctica de lectura",
            health: 1,
            blocked: true,
            progress: "Stitch solicita información.",
            progressTone: "blocked",
          },
          {
            id: "g-info",
            title: "Rendimiento",
            health: -1,
            progress: "Stitch está analizando el objetivo.",
            progressTone: "info",
          },
          {
            id: "g-err",
            title: "Estabilidad",
            health: -3,
            progress: "Configuración de la rutina de Claude incompleta.",
            progressTone: "error",
          },
          {
            id: "g-stable",
            title: "Seguridad",
            health: 0,
          },
        ],
        solutions: [],
        tasks: [],
      },
      {
        repo: repoB,
        paused: false,
        ready: true,
        at: Date.now(),
        githubAt: Date.now(),
        githubStale: false,
        goals: [
          // Legacy snapshot missing progressTone: falls back using blocked and health === 3
          {
            id: "b-blk",
            title: "Menú móvil",
            health: -2,
            blocked: true,
          },
          {
            id: "b-legacy-great",
            title: "Checkout",
            health: 3,
            progress: "Great",
          },
        ],
        solutions: [],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  // 1. Default multi-project view ("Todos los loops") surfaces blocked & error goals globally,
  //    with repo + goal title + Ver en Stitch link, and hides routine info / healthy progress.
  const defaultAlerts = get("loop-alerts").children;
  expect(defaultAlerts).toHaveLength(3);
  expect(defaultAlerts[0].className).toContain("loop-alert-blocked");
  expect(text(defaultAlerts[0])).toContain(
    `${repo} · Práctica de lectura · Stitch solicita información.`,
  );
  const blockedLink = nodes(defaultAlerts[0]).find((n) => n.tagName === "A");
  expect(blockedLink?.href).toBe(`https://stitch.google.com/loop/franprince/${repo}/loops/g-blk`);

  expect(defaultAlerts[1].className).toContain("loop-alert-error");
  expect(text(defaultAlerts[1])).toContain(
    `${repo} · Estabilidad · Configuración de la rutina de Claude incompleta.`,
  );

  // Fallback for legacy snapshot missing progressTone and progress with blocked: true
  expect(defaultAlerts[2].className).toContain("loop-alert-blocked");
  expect(text(defaultAlerts[2])).toContain(`${repoB} · Menú móvil · Stitch solicita información.`);

  // Routine info and healthy progress must NOT appear in multi-project Todos los loops
  expect(text(get("loop-alerts"))).not.toContain("Stitch está analizando el objetivo.");
  expect(text(get("loop-alerts"))).not.toContain("Óptimo");
  expect(text(get("loop-alerts"))).not.toContain("Great");

  // 2. Sidebar & mobile #loop-select show localized es-AR health labels and Bloqueado markers,
  //    never raw -3..2 integers or English "Great".
  const sidebarText = text(get("loop-groups"));
  expect(sidebarText).toContain("Accesibilidad");
  expect(sidebarText).toContain("Óptimo");
  expect(sidebarText).toContain("Bien");
  expect(sidebarText).toContain("Estable");
  expect(sidebarText).toContain("En riesgo");
  expect(sidebarText).toContain("Crítico");
  expect(sidebarText).toContain("Bloqueado");
  expect(sidebarText).not.toContain("Great");
  expect(sidebarText).not.toContain("· -1");
  expect(sidebarText).not.toContain("· -2");
  expect(sidebarText).not.toContain("· -3");

  const selectOptions = get("loop-select").children.flatMap((c: any) =>
    c.tagName === "OPTGROUP" ? c.children.map((o: any) => o.text) : [c.text],
  );
  expect(selectOptions).toContain("Accesibilidad · Óptimo (0)");
  expect(selectOptions).toContain("Práctica de lectura · Bien · Bloqueado (0)");
  expect(selectOptions).toContain("Rendimiento · En riesgo (0)");
  expect(selectOptions).toContain("Estabilidad · Crítico (0)");
  expect(selectOptions).toContain("Seguridad · Estable (0)");
  expect(selectOptions).toContain("Menú móvil · En riesgo · Bloqueado (0)");
  expect(selectOptions).toContain("Checkout · Óptimo (0)");
  expect(selectOptions.join("\n")).not.toContain("Great");

  // Goal buttons include scale context tooltip on hover
  const optBtn = nodes(get("loop-groups")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === `loop-group:${repo}/g-opt`,
  );
  expect(optBtn?.title).toContain("Salud: Óptimo (3/3)");
  const blkBtn = nodes(get("loop-groups")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === `loop-group:${repo}/g-blk`,
  );
  expect(blkBtn?.title).toContain("Salud: Bien (1/3)");
  expect(blkBtn?.title).toContain("Bloqueado");

  // 3. Collapsed project headers include compact blocked count indicator
  const groups = get("loop-groups").children.filter((c: any) => c.tagName === "DETAILS");
  expect(groups).toHaveLength(2);
  expect(groups[0].open).toBeFalse();
  expect(groups[1].open).toBeFalse();
  expect(text(groups[0].children[0])).toContain("1 bloqueado");
  expect(text(groups[1].children[0])).toContain("1 bloqueado");

  // 4. Selecting a single routine-progress loop renders calm neutral .loop-alert-info
  const infoBtn = nodes(get("loop-groups")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === `loop-group:${repo}/g-info`,
  );
  infoBtn.click();
  const infoStrips = get("loop-alerts").children.filter((c: any) =>
    c.className.includes("loop-alert-info"),
  );
  expect(infoStrips).toHaveLength(1);
  expect(text(infoStrips[0])).toContain(
    `${repo} · Rendimiento · Stitch está analizando el objetivo.`,
  );

  // 5. Selecting a single healthy loop (including legacy "Great" without progressTone)
  //    renders positive .loop-alert-healthy with Spanish "Óptimo"
  const legacyHealthyBtn = nodes(get("loop-groups")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === `loop-group:${repoB}/b-legacy-great`,
  );
  legacyHealthyBtn.click();
  const healthyStrips = get("loop-alerts").children.filter((c: any) =>
    c.className.includes("loop-alert-healthy"),
  );
  expect(healthyStrips).toHaveLength(1);
  expect(text(healthyStrips[0])).toContain(`${repoB} · Checkout · Óptimo`);
  expect(text(healthyStrips[0])).not.toContain("Great");

  // 6. CSS keeps routine/healthy non-warning styles and hides .loop-group-blocked when expanded
  const css = await Bun.file(new URL("./ui/loops.css", import.meta.url)).text();
  expect(css).toMatch(/\.loop-group\[open\]\s+\.loop-group-blocked\s*\{[^}]*display:\s*none;/s);
  expect(css).toMatch(/#loop-alerts\s+\.loop-alert-info\s*\{[^}]*color:\s*var\(--muted\);/s);
  expect(css).toMatch(/#loop-alerts\s+\.loop-alert-healthy\s*\{[^}]*color:\s*var\(--green\);/s);
});

test("loops UI prioritizes blocked message over legacy Great progress when health is 3 without explicit tone", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    automation: {
      [repo]: { enabled: true, astra: true },
    },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        at: Date.now(),
        githubAt: Date.now(),
        githubStale: false,
        goals: [
          {
            id: "g-legacy-blk-great",
            title: "Calidad",
            health: 3,
            blocked: true,
            progress: "Great",
          },
          {
            id: "g-legacy-blk-great-status",
            title: "Latencia",
            health: 3,
            blocked: true,
            progress: "Great · Stitch está trabajando.",
          },
        ],
        solutions: [],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  const alerts = get("loop-alerts").children;
  expect(alerts).toHaveLength(2);

  expect(alerts[0].className).toContain("loop-alert-blocked");
  expect(text(alerts[0])).toContain(`${repo} · Calidad · Stitch solicita información.`);
  expect(text(alerts[0])).not.toContain("Óptimo");
  expect(text(alerts[0])).not.toContain("Great");
  const link0 = nodes(alerts[0]).find((n) => n.tagName === "A");
  expect(link0?.href).toBe(
    `https://stitch.google.com/loop/franprince/${repo}/loops/g-legacy-blk-great`,
  );

  expect(alerts[1].className).toContain("loop-alert-blocked");
  expect(text(alerts[1])).toContain(`${repo} · Latencia · Stitch solicita información.`);
  expect(text(alerts[1])).not.toContain("Óptimo");
  expect(text(alerts[1])).not.toContain("Great");
});

test("Resumen counts Loop reviews separately from ready PRs and supports older snapshots", () => {
  const base = sampleSnapshot();
  const summary = (turns: unknown[]) =>
    createPanelHarness(
      { ...base, quota: { ...base.quota, parallelBatches: 4, activeRepos: [] }, turns },
      { hash: "#resumen", manualTimers: true },
    ).elements.get("wait-summary").textContent;
  expect(summary([{ repo, status: "waiting", eligible: 1, loopWaiting: 1 }])).toBe(
    "PRs elegibles · 1 espera la revisión de Loop · 4 turnos libres",
  );
  expect(
    summary([
      { repo, status: "pending", eligible: 5, loopWaiting: 3 },
      { repo: "spoty-stats", status: "waiting", eligible: 2, loopWaiting: 2 },
      { repo: "asaichi-coffee", status: "pending", eligible: 1 },
    ]),
  ).toBe(
    "PRs elegibles · 5 esperan la revisión de Loop · 3 sin espera registrada · 4 turnos libres",
  );
});

test("Resumen #wait-summary and #batch-capacity surface PC backup CI count and explanation with zero or more eligible PRs", () => {
  const base = sampleSnapshot();
  const other = "spoty-stats";
  const third = "asaichi-coffee";

  // Solo PC backup CI wait with zero other eligible PRs.
  const solo = createPanelHarness(
    {
      ...base,
      quota: { ...base.quota, parallelBatches: 2, activeRepos: [], paused: false },
      turns: [
        { repo, status: "pc", batchId: "batch-1", eligible: 0 },
        { repo: other, status: "idle", eligible: 0 },
      ],
    },
    { hash: "#resumen", manualTimers: true },
  );
  expect(solo.elements.get("batch-capacity").hidden).toBeTrue();
  expect(solo.elements.get("wait-summary").hidden).toBeFalse();
  expect(solo.elements.get("wait-summary").textContent).toBe(
    "1 proyecto en CI de respaldo · Sin otros PRs elegibles · 2 turnos libres",
  );
  expect(solo.elements.get("turn-free").textContent).toBe(
    "2 turnos libres · 1 por proyecto · 1 en CI de respaldo",
  );
  expect(solo.elements.get("turn-explanation").textContent).toBe(
    "1 proyecto en CI de respaldo · Sin otros PRs elegibles",
  );
  expect(solo.elements.get("turn-explanation").textContent).not.toBe("Sin PRs elegibles");

  // Multiple PC backup CI waits while paused.
  const pluralPaused = createPanelHarness(
    {
      ...base,
      quota: { ...base.quota, parallelBatches: 2, activeRepos: [], paused: true },
      turns: [
        { repo, status: "pc", batchId: "batch-1", eligible: 0 },
        { repo: other, status: "pc", batchId: "batch-2", eligible: 0 },
      ],
    },
    { hash: "#resumen", manualTimers: true },
  );
  expect(pluralPaused.elements.get("wait-summary").hidden).toBeFalse();
  expect(pluralPaused.elements.get("wait-summary").textContent).toBe(
    "2 proyectos en CI de respaldo · Revisiones nuevas en pausa · 2 turnos libres",
  );
  expect(pluralPaused.elements.get("turn-free").textContent).toContain("2 en CI de respaldo");
  expect(pluralPaused.elements.get("turn-explanation").textContent).toBe(
    "2 proyectos en CI de respaldo · Revisiones nuevas en pausa",
  );

  // PC backup CI wait with eligible sibling PRs queued behind it.
  const withSiblings = createPanelHarness(
    {
      ...base,
      quota: { ...base.quota, parallelBatches: 2, activeRepos: [], paused: false },
      turns: [
        { repo, status: "pc", batchId: "batch-1", eligible: 2 },
        { repo: other, status: "idle", eligible: 0 },
      ],
    },
    { hash: "#resumen", manualTimers: true },
  );
  expect(withSiblings.elements.get("turn-free").textContent).toBe(
    "2 turnos libres · 1 por proyecto · 1 en CI de respaldo",
  );
  expect(withSiblings.elements.get("turn-explanation").textContent).toBe(
    "PRs elegibles · 2 esperan el CI en la PC",
  );
  expect(withSiblings.elements.get("wait-summary").hidden).toBeFalse();
  expect(withSiblings.elements.get("wait-summary").textContent).toBe(
    "PRs elegibles · 2 esperan el CI en la PC · 2 turnos libres · 1 en CI de respaldo",
  );

  // Over-capacity (free < 0) still surfaces the PC backup CI wait in #wait-summary and #turn-free.
  const overCapacity = createPanelHarness(
    {
      ...base,
      quota: { ...base.quota, parallelBatches: 1, activeRepos: [other, third], paused: false },
      turns: [{ repo, status: "pc", batchId: "batch-1", eligible: 0 }],
    },
    { hash: "#resumen", manualTimers: true },
  );
  expect(overCapacity.elements.get("wait-summary").hidden).toBeFalse();
  expect(overCapacity.elements.get("wait-summary").textContent).toBe(
    "1 proyecto en CI de respaldo · Sin otros PRs elegibles · Se espera que terminen los lotes en curso",
  );
  expect(overCapacity.elements.get("turn-free").textContent).toBe(
    "Se espera que terminen los lotes en curso · 1 en CI de respaldo",
  );

  // All projects idle hides #wait-summary cleanly.
  const allIdle = createPanelHarness(
    {
      ...base,
      quota: { ...base.quota, parallelBatches: 2, activeRepos: [], paused: false },
      turns: [
        { repo, status: "idle", eligible: 0 },
        { repo: other, status: "idle", eligible: 0 },
      ],
    },
    { hash: "#resumen", manualTimers: true },
  );
  expect(allIdle.elements.get("wait-summary").hidden).toBeTrue();
  expect(allIdle.elements.get("wait-summary").textContent).toBe("");
});

test("release retry handoff updates #modal .dialog-body intro and restores on close", () => {
  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("csrf-token"), "nonce-test");
  expect(html).toMatch(
    /<dialog id="modal" aria-labelledby="create-title">\s*<div class="dialog-header">\s*<h2 id="create-title" tabindex="-1">Crear release manual<\/h2>[\s\S]*?<\/div>\s*<form class="dialog-form" method="post" action="\/dashboard\/release">[\s\S]*?<div class="dialog-body">\s*<p>Si hay cambios, Stitch creará una rama desde develop\. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción\.<\/p>[\s\S]*?<\/div>\s*<div class="modal-footer">/,
  );

  const source = uiText("panel.js");
  const reasonsSource = uiText("reasons.js");
  const batchMapSource = uiText("batch-map.js");
  const loopsSource = uiText("loops.js");
  const processingSource = uiText("processing.js");
  const resolutionSource = uiText("resolution.js");
  const unblockSource = uiText("unblock.js");

  const repo = "franprince/demo-app";
  const defaultLead =
    "Si hay cambios, Stitch creará una rama desde develop. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción.";
  const elements = new Map<string, any>();

  function makeClassList(el: any) {
    return {
      add: (...c: string[]) => {
        const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
        for (const x of c) set.add(x);
        el.className = [...set].join(" ");
      },
      remove: (...c: string[]) => {
        const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
        for (const x of c) set.delete(x);
        el.className = [...set].join(" ");
      },
      toggle: (c: string, force?: boolean) => {
        const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
        const next = force ?? !set.has(c);
        if (next) set.add(c);
        else set.delete(c);
        el.className = [...set].join(" ");
        return next;
      },
      contains: (c: string) => (el.className || "").split(/\s+/).filter(Boolean).includes(c),
    };
  }

  function walk(node: any): any[] {
    if (!node || typeof node !== "object") return [];
    const out: any[] = [node];
    for (const child of node.children ?? []) out.push(...walk(child));
    return out;
  }

  function matchesSelector(node: any, sel: string): boolean {
    if (!node || typeof node !== "object") return false;
    if (sel.startsWith("#")) return node.id === sel.slice(1);
    if (sel.startsWith(".")) {
      return (node.className || "").split(/\s+/).filter(Boolean).includes(sel.slice(1));
    }
    return node.tagName === sel.toUpperCase();
  }

  function makeElement(id = "", tag = "div") {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, ((e?: any) => void)[]>();
    const el: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      open: false,
      scrollTop: 0,
      children: [] as any[],
      parentNode: null as any,
      style: {},
      dataset: {},
      options: [] as any[],
      add(opt: any) {
        this.options.push(opt);
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n && typeof n === "object") n.parentNode = this;
          this.children.push(n);
        }
      },
      replaceChildren(...nodes: any[]) {
        this.children = [];
        this.append(...nodes);
        this.textContent = nodes
          .map((n) => (typeof n === "string" ? n : n?.textContent || ""))
          .join("");
      },
      replaceWith(node: any) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) {
          if (node && typeof node === "object") node.parentNode = this.parentNode;
          this.parentNode.children.splice(idx, 1, node);
        }
        this.parentNode = null;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      contains(target: any) {
        return walk(this).includes(target);
      },
      querySelector(sel: string) {
        const descendants = walk(this).slice(1);
        return descendants.find((n) => matchesSelector(n, sel)) ?? null;
      },
      querySelectorAll(sel: string) {
        const descendants = walk(this).slice(1);
        return descendants.filter((n) => matchesSelector(n, sel));
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      addEventListener(type: string, fn: (e?: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatchEvent(type: string) {
        for (const fn of listeners.get(type) ?? []) fn({ target: this });
      },
      showModal() {
        this.open = true;
      },
      close() {
        const wasOpen = this.open;
        this.open = false;
        if (wasOpen) {
          this.onclose?.();
          this.dispatchEvent("close");
        }
      },
      focus() {},
      closest(sel: string) {
        let cur: any = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
    };
    el.classList = makeClassList(el);
    return el;
  }

  const document: any = {
    hidden: false,
    body: makeElement("", "body"),
    activeElement: null,
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    createElement(tag: string) {
      return makeElement("", tag);
    },
    createElementNS(_ns: string, tag: string) {
      return makeElement("", tag);
    },
    querySelector(sel: string) {
      if (sel === "dialog[open]") {
        return [elements.get("detail"), elements.get("modal")].find((d) => d?.open) ?? null;
      }
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === "dialog") {
        return [document.getElementById("detail"), document.getElementById("modal")];
      }
      return [];
    },
    addEventListener() {},
  };

  // Real #notice dismiss button required at panel.js init
  const noticeDismiss = makeElement("", "button");
  noticeDismiss.className = "dismiss";
  document.getElementById("notice").append(noticeDismiss);

  // Real #detail structure
  const detailDialog = document.getElementById("detail");
  detailDialog.tagName = "DIALOG";
  const detailTitle = document.getElementById("detail-title");
  detailTitle.tagName = "H2";
  const detailContent = document.getElementById("detail-content");
  detailDialog.append(detailTitle, detailContent);

  // Real #modal structure matching src/page.ts (intro <p> nested inside .dialog-body, NOT direct child of <form>)
  const modalDialog = document.getElementById("modal");
  modalDialog.tagName = "DIALOG";
  const modalHeader = makeElement("", "div");
  modalHeader.className = "dialog-header";
  const modalTitle = document.getElementById("create-title");
  modalTitle.tagName = "H2";
  modalTitle.textContent = "Crear release manual";
  modalHeader.append(modalTitle);

  const modalForm = makeElement("", "form");
  modalForm.className = "dialog-form";
  modalForm.method = "post";
  modalForm.action = "/dashboard/release";

  const modalCsrf = makeElement("", "input");
  modalCsrf.type = "hidden";
  modalCsrf.name = "csrf";
  modalCsrf.value = "csrf-1";

  const modalBody = makeElement("", "div");
  modalBody.className = "dialog-body";
  const modalLead = makeElement("", "p");
  modalLead.textContent = defaultLead;
  const modalLabel = makeElement("", "label");
  const modalTarget = document.getElementById("target");
  modalTarget.tagName = "SELECT";
  modalTarget.name = "repo";
  modalLabel.append(modalTarget);
  const modalConfirm = document.getElementById("confirmRepo");
  modalConfirm.tagName = "INPUT";
  modalConfirm.name = "confirm";
  const modalRoute = makeElement("", "div");
  modalRoute.className = "route flex";
  const modalWarning = document.getElementById("warning");
  modalWarning.tagName = "P";
  modalBody.append(modalLead, modalLabel, modalConfirm, modalRoute, modalWarning);

  const modalFooter = makeElement("", "div");
  modalFooter.className = "modal-footer";
  const modalFeedback = document.getElementById("release-feedback");
  modalFeedback.className = "modal-feedback";
  const modalActions = makeElement("", "div");
  modalActions.className = "dialog-actions flex";
  const modalCancel = document.getElementById("cancel");
  modalCancel.tagName = "BUTTON";
  modalCancel.type = "button";
  const modalSubmit = document.getElementById("submit");
  modalSubmit.tagName = "BUTTON";
  modalSubmit.type = "submit";
  modalSubmit.textContent = "Encolar release";
  modalActions.append(modalCancel, modalSubmit);
  modalFooter.append(modalFeedback, modalActions);

  modalForm.append(modalCsrf, modalBody, modalFooter);
  modalDialog.append(modalHeader, modalForm);

  // Sanity-check: intro <p> is NOT a direct child of <form>, matching the real page
  expect(modalForm.children.includes(modalLead)).toBeFalse();
  expect(modalBody.children.includes(modalLead)).toBeTrue();

  const baseData: Record<string, any> = sampleSnapshot();
  baseData.csrf = "csrf-1";
  baseData.batchRepos = [repo];
  baseData.publish = [repo];
  baseData.stopped = [];
  baseData.releases = [];

  const api = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "AbortSignal",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    `${classificationSource}
    ${reasonsSource}
    ${batchMapSource}
    ${loopsSource}
    ${processingSource}
    ${resolutionSource}
    ${unblockSource}
    ${source}
    return {
      releaseDetail,
      getData: () => data,
    };`,
  )(
    baseData,
    document,
    { addEventListener() {}, setTimeout: () => 1, clearTimeout() {} },
    { hash: "#releases", search: "", replace() {}, reload() {} },
    { replaceState() {} },
    async () => Response.json({ commits: [], files: [] }),
    FormData,
    AbortSignal,
    function Option(text: string, value: string) {
      return { text, value };
    },
    { escape: (s: string) => s },
    () => 1,
    () => {},
    () => 1,
  );

  const textOf = (node: any): string => {
    if (typeof node === "string") return node;
    if (!node || typeof node !== "object") return "";
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };

  // 1. Standard retry (neither merge nor onlyPR)
  const standardFailed = {
    repo,
    version: "v2.0.0",
    start: Date.now() - 60_000,
    state: "failed",
    message: "CI failed",
  };
  api.getData().releases = [standardFailed];
  api.releaseDetail(standardFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar release");
  expect(modalLead.textContent).toBe(
    "Reanuda la solicitud y verifica el PR y sus checks antes de publicar.",
  );
  expect(modalSubmit.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toBe("Reintentar v2.0.0 · Publicar en producción · " + repo);
  // Closing #modal restores manual release intro copy and labels
  modalDialog.close();
  expect(modalDialog.open).toBeFalse();
  expect(modalTitle.textContent).toBe("Crear release manual");
  expect(modalLead.textContent).toBe(defaultLead);
  expect(modalSubmit.textContent).toBe("Encolar release");
  expect(modalWarning.textContent).toBe("Publicar en producción · " + repo);

  // 2. Verify-without-publishing (onlyPR) retry
  const onlyPrFailed = {
    ...standardFailed,
    version: "v2.0.1-onlypr",
    onlyPR: true,
  };
  api.getData().releases = [onlyPrFailed];
  api.releaseDetail(onlyPrFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Reintentar release…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalTitle.textContent).toBe("Reintentar verificación");
  expect(modalLead.textContent).toBe("Actualiza el PR y comprueba el CI sin publicar.");
  expect(modalLead.textContent).not.toContain("creará una rama");
  expect(modalLead.textContent).not.toContain("hará merge en main");
  expect(modalSubmit.textContent).toBe("Reintentar release");
  expect(modalWarning.textContent).toBe("Verificar sin publicar · " + repo + " (v2.0.1-onlypr)");
  // Closing via #cancel restores manual release intro copy and labels
  modalCancel.onclick();
  expect(modalDialog.open).toBeFalse();
  expect(modalTitle.textContent).toBe("Crear release manual");
  expect(modalLead.textContent).toBe(defaultLead);
  expect(modalSubmit.textContent).toBe("Encolar release");
  expect(modalWarning.textContent).toBe("Publicar en producción · " + repo);

  // 3. Post-merge production verification (merge) retry
  const mergedFailed = {
    ...standardFailed,
    version: "v2.0.2-merged",
    merge: "c".repeat(40),
  };
  api.getData().releases = [mergedFailed];
  api.releaseDetail(mergedFailed);
  walk(detailContent)
    .find((n) => n.tagName === "BUTTON" && textOf(n) === "Verificar producción…")
    .onclick();
  expect(modalDialog.open).toBeTrue();
  expect(modalTitle.textContent).toBe("Verificar producción");
  expect(modalLead.textContent).toBe("Solo comprueba la publicación del commit integrado.");
  expect(modalLead.textContent).not.toContain("creará una rama");
  expect(modalLead.textContent).not.toContain("hará merge en main");
  expect(modalSubmit.textContent).toBe("Verificar producción");
  expect(modalWarning.textContent).toBe("Verificar producción · " + repo + " (v2.0.2-merged)");
  // Closing #modal restores manual release intro copy and labels
  modalDialog.close();
  expect(modalDialog.open).toBeFalse();
  expect(modalTitle.textContent).toBe("Crear release manual");
  expect(modalLead.textContent).toBe(defaultLead);
  expect(modalSubmit.textContent).toBe("Encolar release");
  expect(modalWarning.textContent).toBe("Publicar en producción · " + repo);
});

test("post-merge data is private, project scoped and part of conditional refresh", async () => {
  const { panel, login, send } = setup();
  let reads = 0;
  panel.postMerge.snapshot = (repos) => {
    reads++;
    expect(repos).toEqual(panel.scopes);
    return { [repo]: { at: reads, sha: "a".repeat(40), branch: "main", runs: [], original: [] } };
  };
  expect((await send("/data")).status).toBe(401);
  expect(reads).toBe(0);
  await login();
  const first = await send("/data");
  const next = await send("/data", undefined, origin, {
    "if-none-match": first.headers.get("etag")!,
  });
  expect(next.status).toBe(200);
  expect((await next.json()).postMerge[repo].at).toBeGreaterThan(
    (await first.json()).postMerge[repo].at,
  );
});

test("post-merge detail keeps failed first attempts separate from successful PC checks", () => {
  const run = {
    id: 135,
    attempt: 1,
    state: "success",
    name: "Checks",
    jobs: [{ name: "Smoke", state: "success", runner: "PC" }],
  };
  const entry = {
    at: Date.now(),
    sha: "a".repeat(40),
    branch: "main",
    runs: [run],
    original: [
      {
        ...run,
        id: 134,
        state: "failure",
        jobs: [{ name: "Smoke", state: "failure", runner: null }],
      },
    ],
  };
  const h = createPanelHarness({ ...sampleSnapshot(), postMerge: { [repo]: entry } });
  const button = collectNodes(
    h.elements.get("project-board"),
    (n) => n.className === "board-post-merge",
  )[0];
  expect(collectText(button)).toContain("PasóPC · main");
  button.click();
  const dialog = h.elements.get("detail-content");
  expect(collectText(dialog)).toContain("Intento original en GitHub");
  expect(collectText(dialog)).toContain("Sin ejecutar");
  expect(collectNodes(dialog, (n) => n.href?.includes("/actions/runs/135/attempts/1")).length).toBe(
    1,
  );
});

test("post-merge labels do not infer success or a runner from queued, absent or stale evidence", () => {
  const run = {
    id: 7,
    attempt: 1,
    name: "CI",
    state: "success",
    jobs: [{ name: "Verify", state: "success", runner: "GitHub" }],
  };
  for (const [runs, stale, label] of [
    [[], false, "Sin checks"],
    [[{ ...run, jobs: [] }], false, "Sin confirmar"],
    [[{ ...run, state: "pending", jobs: [] }], false, "En colaSin ejecutar"],
    [[{ ...run, state: "cancelled", jobs: [] }], false, "CanceladoSin ejecutar"],
    [
      [{ ...run, jobs: [...run.jobs, { name: "Test", state: "skipped", runner: null }] }],
      false,
      "ParcialGitHub",
    ],
    [[run], true, "Sin actualizar"],
  ] as const) {
    const entry = {
      at: Date.now(),
      sha: "a".repeat(40),
      branch: "main",
      runs,
      original: [],
      stale,
    };
    const h = createPanelHarness({ ...sampleSnapshot(), postMerge: { [repo]: entry } });
    const button = collectNodes(
      h.elements.get("project-board"),
      (n) => n.className === "board-post-merge",
    )[0];
    expect(collectText(button)).toContain(label);
    expect(collectText(button)).not.toContain("Pasó");
  }
});

test("Resumen hides #publication and #batch-capacity while rendering slim schedule and wait strips", () => {
  const nextEarly = Date.UTC(2026, 11, 25, 2, 0, 0); // 23:00 ART on jue, 24 dic
  const nextLate = Date.UTC(2026, 11, 26, 2, 0, 0);
  const secondRepo = "spoty-stats";
  const thirdRepo = "asaichi-coffee";
  const snapshot = sampleSnapshot({
    prRepos: [repo, secondRepo, thirdRepo],
    publish: [repo, secondRepo, thirdRepo],
    stopped: [thirdRepo],
    quota: {
      used: 2,
      limit: 10,
      remaining: 8,
      paused: false,
      parallelBatches: 4,
      activeRepos: [repo, secondRepo],
    },
    turns: [
      { repo, status: "active", eligible: 5, reason: "Lote en curso." },
      { repo: secondRepo, status: "pc", eligible: 3, reason: "CI en la PC." },
    ],
    releaseSettings: {
      [repo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: nextEarly,
      },
      [secondRepo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: nextEarly,
      },
      [thirdRepo]: {
        revision: 0,
        scheduled: true,
        days: [1, 2, 3, 4, 5],
        time: "22:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: nextLate,
      },
    },
  });

  for (const hash of ["", "#resumen"]) {
    const h = createPanelHarness(snapshot, { hash, manualTimers: true });
    expect(h.elements.get("overview").hidden).toBeFalse();
    expect(h.elements.get("workspace").hidden).toBeFalse();
    expect(h.elements.get("publication").hidden).toBeTrue();
    expect(h.elements.get("batch-capacity").hidden).toBeTrue();
    expect(h.elements.get("turns").hidden).toBeTrue();

    expect(h.elements.get("overview-schedule").hidden).toBeFalse();
    expect(h.elements.get("overview-next-release").textContent).toContain("23:00 ART");
    expect(h.elements.get("overview-next-release").textContent).toContain(repo + " y 1 más");

    expect(h.elements.get("wait-summary").hidden).toBeFalse();
    expect(h.elements.get("wait-summary").textContent).toContain(
      "PRs elegibles · 5 esperan que termine otro lote · 3 esperan el CI en la PC · 2 turnos libres",
    );
  }

  // Opening #releases shows #publication with full #next-release, #projects, and #history.
  const rel = createPanelHarness(snapshot, { hash: "#releases", manualTimers: true });
  expect(rel.elements.get("publication").hidden).toBeFalse();
  expect(rel.elements.get("overview").hidden).toBeTrue();
  expect(rel.elements.get("workspace").hidden).toBeTrue();
  expect(rel.elements.get("next-release").textContent).toBe("23:00 ART");
  expect(rel.elements.get("projects").children).toHaveLength(3);
  expect(rel.elements.get("history").hidden).toBeFalse();
});

test("Próxima ventana strip renders En pausa, Sin horario, and hides outside Resumen or with no projects", () => {
  const nextAt = Date.UTC(2026, 11, 25, 2, 0, 0);
  const secondRepo = "spoty-stats";
  const thirdRepo = "asaichi-coffee";
  const scheduledSetting = {
    revision: 0,
    scheduled: true,
    days: [1, 2, 3, 4, 5],
    time: "23:00",
    timeoutMinutes: 60,
    retries: 2,
    retryMinutes: 5,
    nextAt,
  };
  const manualSetting = {
    revision: 0,
    scheduled: false,
    days: [],
    time: "23:00",
    timeoutMinutes: 60,
    retries: 2,
    retryMinutes: 5,
  };

  // 1. All publishable projects paused -> "En pausa" (even when a non-publishable repo is active and paused repos have nextAt).
  const allPaused = sampleSnapshot({
    prRepos: [repo, secondRepo, thirdRepo],
    publish: [repo, secondRepo],
    stopped: [repo, secondRepo],
    releaseSettings: {
      [repo]: scheduledSetting,
      [secondRepo]: scheduledSetting,
    },
  });
  const pausedHarness = createPanelHarness(allPaused, { hash: "#resumen", manualTimers: true });
  expect(pausedHarness.elements.get("overview-schedule").hidden).toBeFalse();
  expect(pausedHarness.elements.get("overview-next-release").textContent).toBe("En pausa");

  // 2. No project has a scheduled window -> "Sin horario" (including partial pause and no-publishable-repos cases).
  for (const unscheduledSnapshot of [
    sampleSnapshot({
      prRepos: [repo, secondRepo],
      publish: [repo, secondRepo],
      stopped: [],
      releaseSettings: {
        [repo]: manualSetting,
        [secondRepo]: manualSetting,
      },
    }),
    sampleSnapshot({
      prRepos: [repo, secondRepo],
      publish: [repo, secondRepo],
      stopped: [repo],
      releaseSettings: {
        [repo]: scheduledSetting,
        [secondRepo]: manualSetting,
      },
    }),
    sampleSnapshot({
      prRepos: [repo],
      publish: [],
      stopped: [repo],
      releaseSettings: {},
    }),
  ]) {
    const h = createPanelHarness(unscheduledSnapshot, { hash: "#resumen", manualTimers: true });
    expect(h.elements.get("overview-schedule").hidden).toBeFalse();
    expect(h.elements.get("overview-next-release").textContent).toBe("Sin horario");
  }

  // 3. Hidden outside Resumen (#releases, #prs, #loops), both on direct load and after navigating away from #resumen.
  const scheduledSnapshot = sampleSnapshot({
    prRepos: [repo, secondRepo],
    publish: [repo],
    releaseSettings: { [repo]: scheduledSetting },
  });
  for (const hash of ["#releases", "#prs", "#loops"]) {
    const direct = createPanelHarness(scheduledSnapshot, { hash, manualTimers: true });
    expect(direct.elements.get("overview-schedule").hidden).toBeTrue();
  }
  const nav = createPanelHarness(scheduledSnapshot, { hash: "#resumen", manualTimers: true });
  expect(nav.elements.get("overview-schedule").hidden).toBeFalse();
  for (const hash of ["#releases", "#prs", "#loops"]) {
    nav.location.hash = hash;
    nav.window.onhashchange();
    expect(nav.elements.get("overview-schedule").hidden).toBeTrue();
  }

  // 4. Hidden on Resumen when no projects are visible.
  const emptyProjects = sampleSnapshot({
    prRepos: [],
    publish: [],
    loopRepos: [],
    releaseSettings: {},
  });
  const emptyHarness = createPanelHarness(emptyProjects, { hash: "#resumen", manualTimers: true });
  expect(emptyHarness.elements.get("overview-schedule").hidden).toBeTrue();
});

test("Slim wait summary hides cleanly when data.turns has no waiting entries and dashboardPage includes new strips", () => {
  const idleSnapshot = sampleSnapshot({
    turns: [{ repo, status: "idle", eligible: 0 }],
  });
  const idleHarness = createPanelHarness(idleSnapshot, { hash: "#resumen", manualTimers: true });
  expect(idleHarness.elements.get("wait-summary").hidden).toBeTrue();
  expect(idleHarness.elements.get("wait-summary").textContent).toBe("");

  const emptySnapshot = sampleSnapshot({ turns: [] });
  const emptyHarness = createPanelHarness(emptySnapshot, { hash: "#resumen", manualTimers: true });
  expect(emptyHarness.elements.get("wait-summary").hidden).toBeTrue();

  const { panel } = setup();
  const html = dashboardPage(panel.snapshot("csrf-token"), "test-nonce");
  expect(html).toContain('id="overview-schedule"');
  expect(html).toContain('id="overview-releases-link" href="#releases"');
  expect(html).toContain('id="wait-summary"');
});

test("Dokploy deployment cards appear only in Releases, Resumen shows status/mode/branch in Última publicación, and README stays in sync", async () => {
  const directRepo = "stitch-orchestrator";
  const deployedAt = Date.UTC(2026, 11, 24, 18, 30, 0); // 15:30 ART
  const snapshot = sampleSnapshot({
    prRepos: [repo, directRepo],
    publish: [repo],
    deployments: {
      [directRepo]: {
        status: "done",
        automatic: false,
        branch: "develop",
        at: deployedAt,
      },
    },
  });

  const resumen = createPanelHarness(snapshot, { hash: "#resumen", manualTimers: true });
  expect(resumen.elements.get("publication").hidden).toBeTrue();
  const boardText = collectText(resumen.elements.get("project-board"));
  expect(boardText).toContain("Última publicación");
  expect(boardText).toContain("Desplegado");
  expect(boardText).toContain("Manual · develop");
  expect(boardText).not.toContain("ART");

  const releases = createPanelHarness(snapshot, { hash: "#releases", manualTimers: true });
  expect(releases.elements.get("publication").hidden).toBeFalse();
  const projectsText = collectText(releases.elements.get("projects"));
  expect(projectsText).toContain(directRepo);
  expect(projectsText).toContain("Despliegue manual");
  expect(projectsText).toContain("develop");
  expect(projectsText).toContain("ART");

  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  expect(readme).not.toMatch(/En\s+\*\*Resumen\*\*\s+y\s+\*\*Releases\*\*[^\n]*tarjetas/i);
  const deploymentLine = readme
    .split("\n")
    .find((line) => line.includes("tools/deployments/README.md"));
  expect(deploymentLine).toBeDefined();
  expect(deploymentLine).not.toMatch(/\*\*Resumen\*\*[^.;\n]*tarjetas/i);
  expect(deploymentLine).toContain("**Última publicación**");
  expect(deploymentLine).toMatch(/\*\*Releases\*\*[^.\n]*tarjetas/i);
  expect(deploymentLine).toMatch(/\*\*Releases\*\*[^.\n]*hora de inicio/i);
});

test("open integration PRs render dedicated read-only detail metadata and link to originating batch", async () => {
  const sample = sampleSnapshot();
  const baseBatch = sample._allBatches[0];
  const batchId = "3021254abcdef0123456789abcdef012";
  const batch = {
    ...baseBatch,
    id: batchId,
    repo,
    pr: 257,
    state: "checking",
    verdict: "ok",
    review: { level: "complex", reasons: ["large-diff"] },
    items: [252, 253, 254, 255, 256].map((pr) => ({
      pr,
      sha: "a".repeat(40),
      branch: "stitch/pr-" + pr,
      title: "PR " + pr,
    })),
  };
  const integrationRow = {
    ...sample.rows[0],
    repo,
    num: 257,
    title: "Integrar mejoras de vocabulario y repaso",
    sha: "369de2a" + "0".repeat(33),
    base: "develop",
    state: "OPEN",
    draft: false,
    modified: false,
    reviewed: true,
    rejected: false,
    githubReviewed: false,
    conflict: false,
    integrated: false,
    batchId,
    originBatchId: batchId,
    batch: undefined,
    preliminary: undefined,
    eligibility: undefined,
    canMerge: false,
    integration: true,
    processing: {
      status: "active",
      reason: "El worker comprueba el CI y la integración del lote.",
    },
  };
  const modifiedRow = {
    ...integrationRow,
    num: 258,
    modified: true,
    reviewed: false,
    batchId: undefined,
    originBatchId: batchId,
    processing: {
      status: "manual",
      reason: "La integración ya no coincide con el lote registrado.",
    },
  };
  const snapshot = sampleSnapshot({ rows: [integrationRow, modifiedRow], batches: [batch] });
  let requestedBatchId = "";
  const h = createPanelHarness(snapshot, {
    hash: "#prs",
    search: "?state=integration",
    fetchImpl: async (url) => {
      if (url.startsWith("/dashboard/pr?")) {
        const params = new URLSearchParams(url.split("?")[1]);
        const num = Number(params.get("num"));
        const pr = num === 258 ? modifiedRow : integrationRow;
        return Response.json({ pr, batch, history: [] });
      }
      if (url.startsWith("/dashboard/batch?")) {
        const params = new URLSearchParams(url.split("?")[1]);
        requestedBatchId = params.get("id") ?? "";
        return Response.json({ batch, recoveryNext: {}, itemParents: {} });
      }
      return Response.json({
        items: [integrationRow, modifiedRow],
        batches: { [batchId]: batch },
        total: 2,
        unmergedTotal: 2,
        integratedTotal: 0,
        page: 0,
        pages: 1,
        pageSize: 10,
      });
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  // Open unmodified integration PR detail
  const moreBtns = collectNodes(
    h.elements.get("list"),
    (n) => n.tagName === "BUTTON" && n.className.includes("more"),
  );
  expect(moreBtns.length).toBe(2);
  moreBtns[0].click();
  await new Promise((r) => setTimeout(r, 0));

  const detailText = collectText(h.elements.get("detail-content"));
  expect(detailText).toContain("Integración del worker · Solo lectura");
  expect(detailText).toContain("Lote asociado");
  expect(detailText).toContain("Lote 3021254");
  expect(detailText).toContain("PRs incluidos");
  expect(detailText).toContain("5 PRs (#252, #253, #254, #255, #256)");
  expect(detailText).toContain("Criterio del lote");
  expect(detailText).toContain("Veredicto del lote");
  expect(detailText).toContain("Destino");
  expect(detailText).toContain("develop");
  expect(detailText).toContain("SHA actual");
  expect(detailText).toContain("369de2a");
  expect(detailText).toContain("Actualizado");
  expect(detailText).not.toContain("Sin clasificar");
  expect(detailText).not.toContain("Clasificación del PR");
  expect(detailText).not.toContain("Revisor principal");
  expect(detailText).not.toContain("Elegibilidad");
  expect(detailText).not.toContain("Revisión de GitHub");

  // Clicking the interactive Lote asociado link opens the originating batch modal
  const batchLinkBtn = collectNodes(
    h.elements.get("detail-content"),
    (n) => n.tagName === "BUTTON" && collectText(n).includes("Lote 3021254"),
  )[0];
  expect(batchLinkBtn).toBeDefined();
  batchLinkBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(requestedBatchId).toBe(batchId);

  // Open modified integration PR detail: shows Modificado and keeps Lote asociado + PRs incluidos
  moreBtns[1].click();
  await new Promise((r) => setTimeout(r, 0));
  const modifiedDetail = collectText(h.elements.get("detail-content"));
  expect(modifiedDetail).toContain("Integración del worker · Solo lectura");
  expect(modifiedDetail).toContain("Lote 3021254");
  expect(modifiedDetail).toContain("5 PRs (#252, #253, #254, #255, #256)");
  expect(modifiedDetail).toContain("Cambios");
  expect(modifiedDetail).toContain("Modificado");
  expect(modifiedDetail).not.toContain("Sin clasificar");
  expect(modifiedDetail).not.toContain("Revisor principal");
});

test("integration PRs are excluded from Resumen PRs abiertos, Sin lote, and Pull requests Abiertos KPI", async () => {
  const base = { ...sampleSnapshot().rows[0], batch: undefined, batchId: undefined };
  const sourceRows = Array.from({ length: 64 }, (_, i) => ({
    ...base,
    num: 100 + i,
    title: "Source PR " + (100 + i),
  }));
  const integrationRow: ClassifiedRow = {
    ...base,
    num: 257,
    title: "Integrar mejoras de vocabulario y repaso",
    modified: true,
    batchId: undefined,
    originBatchId: "3021254abcdef0123456789abcdef012",
    integration: true,
    processing: {
      status: "manual",
      reason: "La integración ya no coincide con el lote registrado.",
    },
  };
  const rows = [...sourceRows, integrationRow];
  const snapshot = sampleSnapshot({ rows, batches: [] });
  expect(snapshot.summary[""]).toMatchObject({
    open: 64,
    integrations: 1,
    unassigned: 64,
  });
  expect(snapshot.charts[""].open.total).toBe(64);

  // Verify Resumen pills and #loose-count
  const h = createPanelHarness(snapshot, { hash: "#resumen" });
  const openPill = h.elements.get("open-pr");
  expect(openPill.children[0].children).toEqual([64]);
  expect(openPill.children[1]).toBe(" PRs abiertos");
  const integrationPill = h.elements.get("integration-pr");
  expect(integrationPill.children[0].children).toEqual([1]);
  expect(integrationPill.children[1]).toBe(" integración abierta");
  expect(integrationPill.hidden).toBe(false);
  expect(String(h.elements.get("loose-count").textContent)).toBe("64");

  // Verify #prs Abiertos KPI card displays 64
  h.location.hash = "#prs";
  await h.window.onhashchange();
  await new Promise((r) => setTimeout(r, 0));
  const openCard = collectNodes(
    h.elements.get("metrics"),
    (n) => n.tagName === "BUTTON" && collectText(n).includes("Abiertos"),
  )[0];
  expect(openCard).toBeDefined();
  expect(openCard.getAttribute("aria-label")).toBe("Abiertos · 64");

  // Verify state=open, state=draft, loose=1, category=open exclude the integration PR while state=integration includes it
  expect(queryPRs(rows, [], new URLSearchParams("loose=1")).total).toBe(64);
  expect(queryPRs(rows, [], new URLSearchParams("state=open")).total).toBe(64);
  expect(queryPRs(rows, [], new URLSearchParams("state=draft")).total).toBe(0);
  expect(queryPRs(rows, [], new URLSearchParams("category=open")).total).toBe(64);
  const integrationList = queryPRs(rows, [], new URLSearchParams("state=integration"));
  expect(integrationList.total).toBe(1);
  expect(integrationList.items[0].num).toBe(257);

  // Verify dashboard help distinguishes source-only Abiertos counters from worker integrations
  const { panel } = setup();
  const helpHtml = dashboardPage(panel.snapshot("csrf-help"), "nonce-help");
  expect(helpHtml).toContain("Integraciones abiertas");
  expect(helpHtml).toContain("Estado del PR → Integraciones del worker");
  expect(helpHtml).toContain(
    "<dt>Abiertos</dt><dd>PRs de origen abiertos en GitHub y sin integrar, incluidos los borradores; excluye los PRs de integración del worker.</dd>",
  );
});

test("selecting state=integration from Abiertos category clears category=open and renders the integration PR", async () => {
  const base = { ...sampleSnapshot().rows[0], batch: undefined, batchId: undefined };
  const sourceRow: ClassifiedRow = {
    ...base,
    num: 101,
    title: "Source PR 101",
  };
  const integrationRow: ClassifiedRow = {
    ...base,
    num: 257,
    title: "Integrar mejoras de vocabulario y repaso",
    batchId: undefined,
    originBatchId: "3021254abcdef0123456789abcdef012",
    integration: true,
    processing: {
      status: "active",
      reason: "El worker comprueba el CI y la integración del lote.",
    },
  };
  const rows = [sourceRow, integrationRow];
  const snapshot = sampleSnapshot({ rows, batches: [] });
  const requestedUrls: string[] = [];

  const h = createPanelHarness(snapshot, {
    hash: "#prs",
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      const params = new URLSearchParams(url.split("?")[1] ?? "");
      return Response.json(queryPRs(rows, [], params));
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  // Activate the Abiertos category KPI card
  const openCard = collectNodes(
    h.elements.get("metrics"),
    (n) => n.tagName === "BUTTON" && n.dataset?.filter === "open",
  )[0];
  expect(openCard).toBeDefined();
  openCard.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(openCard.getAttribute("aria-pressed")).toBe("true");
  expect(collectText(h.elements.get("list"))).toContain("Source PR 101");
  expect(collectText(h.elements.get("list"))).not.toContain("#257");

  // Select "Integraciones del worker" (state=integration) while Abiertos is active
  requestedUrls.length = 0;
  const stateSelect = h.elements.get("state");
  stateSelect.value = "integration";
  stateSelect.onchange();
  await new Promise((r) => setTimeout(r, 0));

  expect(requestedUrls.length).toBeGreaterThan(0);
  const lastParams = new URLSearchParams(requestedUrls.at(-1)!.split("?")[1] ?? "");
  expect(lastParams.get("state")).toBe("integration");
  expect(lastParams.get("category")).toBeNull();
  expect(openCard.getAttribute("aria-pressed")).toBe("false");
  expect(collectText(h.elements.get("list"))).toContain("#257");
  expect(collectText(h.elements.get("list"))).toContain("Integrar mejoras de vocabulario y repaso");
});

test("hydrating from URL with category=open and state=integration drops category=open and renders the integration PR", async () => {
  const base = { ...sampleSnapshot().rows[0], batch: undefined, batchId: undefined };
  const sourceRow: ClassifiedRow = {
    ...base,
    num: 101,
    title: "Source PR 101",
  };
  const integrationRow: ClassifiedRow = {
    ...base,
    num: 257,
    title: "Integrar mejoras de vocabulario y repaso",
    batchId: undefined,
    originBatchId: "3021254abcdef0123456789abcdef012",
    integration: true,
    processing: {
      status: "active",
      reason: "El worker comprueba el CI y la integración del lote.",
    },
  };
  const rows = [sourceRow, integrationRow];
  const snapshot = sampleSnapshot({ rows, batches: [] });
  const requestedUrls: string[] = [];

  const h = createPanelHarness(snapshot, {
    hash: "#prs",
    search: "?category=open&state=integration",
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      const params = new URLSearchParams(url.split("?")[1] ?? "");
      return Response.json(queryPRs(rows, [], params));
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  expect(requestedUrls.length).toBeGreaterThan(0);
  const lastParams = new URLSearchParams(requestedUrls.at(-1)!.split("?")[1] ?? "");
  expect(lastParams.get("state")).toBe("integration");
  expect(lastParams.get("category")).toBeNull();

  const openCard = collectNodes(
    h.elements.get("metrics"),
    (n) => n.tagName === "BUTTON" && n.dataset?.filter === "open",
  )[0];
  expect(openCard?.getAttribute("aria-pressed")).toBe("false");
  expect(collectText(h.elements.get("list"))).toContain("#257");
  expect(collectText(h.elements.get("list"))).toContain("Integrar mejoras de vocabulario y repaso");
  const syncedParams = new URLSearchParams(h.location.search);
  expect(syncedParams.get("state")).toBe("integration");
  expect(syncedParams.get("category")).toBeNull();
});

test("computeProcessingCounts and default queryPRs exclude worker integration PRs while state=integration computes integration processingCounts", () => {
  const base = { ...sampleSnapshot().rows[0], batch: undefined, batchId: undefined };
  const activeRepo = "nihongo-renshuu";
  const emptyRepo = "spoty-stats";
  const activeSource: ClassifiedRow = {
    ...base,
    repo: activeRepo,
    num: 101,
    title: "Source PR 101",
    batchId: "batch-active-1",
    processing: { status: "active", reason: "El worker revisa el lote." },
  };
  const activeIntegration: ClassifiedRow = {
    ...base,
    repo: activeRepo,
    num: 201,
    title: "Integrar lote activo",
    batchId: "batch-active-1",
    originBatchId: "batch-active-1",
    integration: true,
    processing: {
      status: "active",
      reason: "El worker comprueba el CI y la integración del lote.",
    },
  };
  const driftedIntegration: ClassifiedRow = {
    ...base,
    repo: emptyRepo,
    num: 301,
    title: "Integración modificada",
    draft: true,
    modified: true,
    originBatchId: "batch-old-1",
    integration: true,
    processing: {
      status: "manual",
      reason: "La integración ya no coincide con el lote registrado.",
    },
  };
  const blockedIntegration: ClassifiedRow = {
    ...base,
    repo: emptyRepo,
    num: 302,
    title: "Integración pendiente",
    originBatchId: "batch-old-2",
    integration: true,
    processing: {
      status: "blocked",
      reason: "Falta confirmar que todos los PRs de origen llegaron a develop.",
    },
  };
  const closedIntegration: ClassifiedRow = {
    ...base,
    repo: emptyRepo,
    num: 303,
    state: "CLOSED",
    originBatchId: "batch-old-3",
    integration: true,
    processing: { status: "closed", reason: "Cerrado en GitHub." },
  };
  const rows = [
    activeSource,
    activeIntegration,
    driftedIntegration,
    blockedIntegration,
    closedIntegration,
  ];
  const snapshot = sampleSnapshot({ rows, batches: [] });

  expect(snapshot.summary[activeRepo]).toMatchObject({ open: 1, integrations: 1 });
  expect(snapshot.processingCounts[activeRepo]).toEqual({
    "": 1,
    eligible: 0,
    active: 1,
    blocked: 0,
    manual: 0,
    closed: 0,
  });

  expect(snapshot.summary[emptyRepo]).toMatchObject({ open: 0, integrations: 2 });
  expect(snapshot.processingCounts[emptyRepo]).toEqual({
    "": 0,
    eligible: 0,
    active: 0,
    blocked: 0,
    manual: 0,
    closed: 0,
  });

  const defaultResult = queryPRs(rows, [], new URLSearchParams("integrated=0&hideDiscarded=1"));
  expect(defaultResult.items.map((r) => r.num)).toEqual([101]);
  expect(defaultResult.unmergedTotal).toBe(1);
  expect(defaultResult.processingCounts).toEqual(snapshot.processingCounts[""]);

  expect(queryPRs(rows, [], new URLSearchParams("category=open")).items.map((r) => r.num)).toEqual([
    101,
  ]);
  expect(queryPRs(rows, [], new URLSearchParams("state=open")).items.map((r) => r.num)).toEqual([
    101,
  ]);
  expect(queryPRs(rows, [], new URLSearchParams("state=draft")).items).toEqual([]);
  expect(queryPRs(rows, [], new URLSearchParams("loose=1")).items).toEqual([]);

  const integrationResult = queryPRs(rows, [], new URLSearchParams("state=integration"));
  expect(integrationResult.items.map((r) => r.num)).toEqual([201, 301, 302]);
  expect(integrationResult.unmergedTotal).toBe(3);
  expect(integrationResult.processingCounts).toEqual({
    "": 3,
    eligible: 0,
    active: 1,
    blocked: 1,
    manual: 1,
    closed: 0,
  });

  const manualIntegrations = queryPRs(
    rows,
    [],
    new URLSearchParams("state=integration&processing=manual"),
  );
  expect(manualIntegrations.items.map((r) => r.num)).toEqual([301]);
  expect(manualIntegrations.processingCounts).toEqual(integrationResult.processingCounts);
});

test("Dashboard.snapshot exposes Dependabot active runs (including imported apps), deferredRepos, and recent outcomes while UI renders diagnostics and Mapa de lotes indicator", () => {
  const now = Date.now();
  const nonBatchRepo = "spoty-stats";
  const q = new Queue();
  q.db.run("CREATE TABLE IF NOT EXISTS loop_imports(repo TEXT)");
  q.db.run("INSERT INTO loop_imports VALUES ('imported-only')");
  q.db.run(`CREATE TABLE IF NOT EXISTS dependency_prs(
    repo TEXT,pr INTEGER,branch TEXT,base TEXT,head TEXT,status TEXT,started INTEGER,updated INTEGER,pc TEXT,PRIMARY KEY(repo,pr))`);
  q.db.run("INSERT INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
    repo,
    142,
    "dependabot/npm_and_yarn/vite-6.3.5",
    "1".repeat(40),
    "2".repeat(40),
    "review",
    now - 120_000,
    now - 60_000,
    null,
  ]);
  q.db.run("INSERT INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
    "imported-only",
    99,
    "dependabot/npm_and_yarn/eslint-9.0.0",
    "5".repeat(40),
    "6".repeat(40),
    "waiting",
    now - 60_000,
    now - 30_000,
    null,
  ]);
  q.db.run("INSERT INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
    ownRepo,
    7,
    "dependabot/github_actions/actions/checkout-4",
    "7".repeat(40),
    "8".repeat(40),
    "sync",
    now - 45_000,
    now - 15_000,
    null,
  ]);
  q.db.run("INSERT INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
    nonBatchRepo,
    55,
    "dependabot/npm_and_yarn/typescript-5.9.3",
    "9".repeat(40),
    "a".repeat(40),
    "review",
    now - 50_000,
    now - 20_000,
    null,
  ]);
  q.db.run("INSERT INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
    repo,
    281,
    "dependabot/docker/alpine-3.21",
    "3".repeat(40),
    "4".repeat(40),
    "blocked",
    now - 2_400_000,
    now - 2_100_000,
    null,
  ]);
  const worker = new Worker(q);
  const releases = new Releases(q.db);
  const panel = new Dashboard(
    worker,
    releases,
    [repo, nonBatchRepo],
    [repo],
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
    [repo],
  );
  const snap = panel.snapshot("csrf-dep");
  expect(snap.dependabot.active).toHaveLength(4);
  expect(snap.dependabot.active.map((r) => [r.repo, r.pr, r.status, r.busy])).toEqual([
    [ownRepo, 7, "sync", false],
    [nonBatchRepo, 55, "review", false],
    ["imported-only", 99, "waiting", false],
    [repo, 142, "review", true],
  ]);
  expect(snap.dependabot.deferredRepos).toEqual([repo]);
  expect(snap.dependabot.recent).toHaveLength(1);
  expect(snap.dependabot.recent[0]).toMatchObject({ repo, pr: 281, status: "blocked" });

  // Render UI with dependabot payload and verify Mapa de lotes chip + Estado del servicio modal.
  const h = createPanelHarness({
    ...sampleSnapshot(),
    quota: snap.quota,
    dependabot: snap.dependabot,
  });
  const chip = h.elements.get("dependabot-active");
  expect(chip.hidden).toBeFalse();

  // Clicking the chip opens Estado del servicio on the Estado tab with Mantenimiento de Dependabot expanded.
  chip.onclick();
  expect(h.elements.get("detail").open).toBeTrue();
  const detailText = collectText(h.elements.get("detail-content"));
  expect(detailText).toContain("Estado del servicio");
  expect(detailText).toContain("Mantenimiento de Dependabot");
  expect(detailText).toContain("4 activos · 1 lote diferido");
  expect(detailText).toContain(
    "Alcance: proyectos habilitados en el servidor, stitch-orchestrator y apps importadas en Loops.",
  );
  expect(detailText).toContain("Lotes diferidos temporalmente en: " + repo + ".");

  const rows = collectNodes(
    h.elements.get("detail-content"),
    (n) => n.className === "dependabot-row",
  );
  const rowText = (targetRepo: string, pr: number) => {
    const match = rows.find((r) => {
      const text = collectText(r);
      return text.includes(targetRepo) && text.includes("PR #" + pr);
    });
    expect(match).toBeDefined();
    return collectText(match);
  };
  expect(rowText(repo, 142)).toContain("En revisión");
  expect(rowText(repo, 142)).toContain("Difiere lotes");
  expect(rowText("imported-only", 99)).toContain("Esperando CI");
  expect(rowText("imported-only", 99)).not.toContain("Difiere lotes");
  expect(rowText(ownRepo, 7)).toContain("Sincronizando");
  expect(rowText(ownRepo, 7)).not.toContain("Difiere lotes");
  expect(rowText(nonBatchRepo, 55)).toContain("En revisión");
  expect(rowText(nonBatchRepo, 55)).not.toContain("Difiere lotes");
  expect(rowText(repo, 281)).toContain("Bloqueado");
  expect(rowText(repo, 281)).not.toContain("Difiere lotes");
});

test("README and Dependabot spec document panel labels and 3-minute hold expiry", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  const spec = await Bun.file(
    new URL("../specs/2026-12-23-dependabot-maintenance/spec.md", import.meta.url),
  ).text();
  const { panel } = setup();
  const panelScript = uiText("panel.js");
  const pageHtml = dashboardPage(panel.snapshot("csrf-doc"), "nonce-doc");

  expect(panelScript).toContain("Mantenimiento de Dependabot");
  expect(pageHtml).toContain("Dependabot activo");

  expect(readme).toContain("Mantenimiento de Dependabot");
  expect(readme).toContain("Dependabot activo");
  expect(readme).toMatch(/tres minutos/i);

  expect(spec).toContain("Mantenimiento de Dependabot");
  expect(spec).toContain("Dependabot activo");
  expect(spec).toMatch(/three minutes/i);
});

test("Loops groups multi-project stale sync notices below urgent alerts, preserves expansion across polling, and supports inline refresh", async () => {
  const now = Date.now();
  const sixRepos = [
    "nihongo-renshuu",
    "asaichi-coffee",
    "spoty-stats",
    "brave-video-downloader",
    "stitch-orchestrator",
    "bookmark-save",
  ];
  const snapshot = sampleSnapshot({ loopRepos: sixRepos });
  let board: any = {
    active: 2,
    limit: 5,
    revision: 1,
    automation: Object.fromEntries(sixRepos.map((r) => [r, { enabled: true, astra: true }])),
    projects: sixRepos.map((r, i) => ({
      repo: r,
      paused: false,
      ready: true,
      at: now - (8 - Math.min(i, 1)) * 60_000,
      githubAt: i === 1 ? now - 10 * 60_000 : now - 60_000,
      githubStale: i === 1,
      goals:
        i === 0
          ? [
              {
                id: "g-blk-0",
                title: "Práctica de lectura",
                health: 1,
                blocked: true,
                progress: "Stitch solicita información.",
                progressTone: "blocked",
              },
            ]
          : i === 1
            ? [
                {
                  id: "g-blk-1",
                  title: "Rendimiento",
                  health: 1,
                  blocked: true,
                  progress: "Stitch solicita información.",
                  progressTone: "blocked",
                },
              ]
            : [],
      solutions: [],
      tasks: [],
    })),
  };

  let resolveSync: ((res: Response) => void) | null = null;
  let syncCalls = 0;
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        syncCalls++;
        return new Promise<Response>((resolve) => {
          resolveSync = resolve;
        });
      }
      return url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const get = (id: string) => h.elements.get(id);
  const nodes = (el: any): any[] => [
    el,
    ...(el.children ?? []).filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children ?? [])
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  // 1. 6 stale projects + 2 blocked goals -> 2 urgent blocked rows first, then exactly 1 stale summary row.
  const rows = get("loop-alerts").children;
  expect(rows).toHaveLength(3);
  expect(rows[0].className).toContain("loop-alert-blocked");
  expect(text(rows[0])).toContain("nihongo-renshuu · Práctica de lectura");
  expect(rows[1].className).toContain("loop-alert-blocked");
  expect(text(rows[1])).toContain("asaichi-coffee · Rendimiento");
  expect(rows[2].className).toContain("loop-alert-stale");

  const staleRow = rows[2];
  const details = nodes(staleRow).find((n) => n.tagName === "DETAILS");
  expect(details).toBeTruthy();
  expect(details.open).toBeFalse();
  const summary = nodes(details).find((n) => n.tagName === "SUMMARY");
  expect(text(summary)).toContain("Sincronización desactualizada en 6 proyectos");
  expect(text(summary)).toContain("Stitch hace 8 min");
  expect(text(summary)).toContain("GitHub hace 10 min");
  expect(text(summary)).toContain("Ver detalle");

  // Breakdown lists all 6 stale projects and their sync ages.
  const listItems = nodes(details).filter((n) => n.tagName === "LI");
  expect(listItems).toHaveLength(6);
  expect(text(listItems[0])).toContain("nihongo-renshuu");
  expect(text(listItems[0])).toContain("Stitch hace 8 min");
  expect(text(listItems[1])).toContain("asaichi-coffee");
  expect(text(listItems[1])).toContain("GitHub hace 10 min");

  // 2. Expanding <details> persists across background polling refreshes.
  details.open = true;
  details.ontoggle();
  expect(text(summary)).toContain("Ocultar detalle");

  await h.api.refresh();
  const refreshedDetails = nodes(get("loop-alerts")).find((n) => n.tagName === "DETAILS");
  expect(refreshedDetails?.open).toBeTrue();

  // 3. Clicking inline Actualizar triggers manual sync and shows disabled/busy state while in flight.
  const refreshBtn = nodes(get("loop-alerts")).find(
    (n) => n.tagName === "BUTTON" && n.dataset?.focusKey === "loop-stale-refresh",
  );
  expect(refreshBtn).toBeTruthy();
  expect(refreshBtn.disabled).toBeFalse();
  refreshBtn.click();
  expect(syncCalls).toBe(1);
  expect(refreshBtn.disabled).toBeTrue();
  expect(refreshBtn.getAttribute("aria-busy")).toBe("true");

  // Resolve sync with fresh timestamps -> staleness summary row disappears.
  board = {
    ...board,
    revision: 2,
    projects: board.projects.map((p: any) => ({
      ...p,
      at: Date.now(),
      githubAt: Date.now(),
      githubStale: false,
    })),
  };
  resolveSync!(Response.json({ result: "syncing", board }));
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));

  const freshRows = get("loop-alerts").children;
  expect(freshRows).toHaveLength(2);
  expect(freshRows.every((r: any) => r.className.includes("loop-alert-blocked"))).toBeTrue();
  expect(text(get("loop-alerts"))).not.toContain("Sincronización desactualizada");

  // 4. Priority tiers: rate limit -> blocked goal -> hard project error -> single-project stale row.
  board = {
    ...board,
    revision: 3,
    stitchRetryAt: Date.now() + 10 * 60_000,
    projects: [
      {
        ...board.projects[0],
        error: "Token expirado",
        githubError: "HTTP 502",
      },
      {
        ...board.projects[1],
        at: Date.now() - 9 * 60_000,
        githubStale: false,
        goals: [],
      },
    ],
  };
  await h.api.refresh();
  const tiered = get("loop-alerts").children;
  expect(tiered).toHaveLength(5);
  expect(text(tiered[0])).toContain("Stitch limitó los pedidos");
  expect(tiered[1].className).toContain("loop-alert-blocked");
  expect(text(tiered[2])).toContain("nihongo-renshuu · Token expirado");
  expect(text(tiered[3])).toContain(
    "nihongo-renshuu · Error de sincronización de GitHub (HTTP 502)",
  );
  expect(tiered[4].className).toContain("loop-alert-stale-single");
  expect(nodes(tiered[4]).find((n) => n.tagName === "DETAILS")).toBeUndefined();
  expect(text(tiered[4])).toContain("asaichi-coffee · Stitch desactualizado (hace 9 min)");

  board = { ...board, revision: 4, claudeRetryAt: Date.now() + 120_000 };
  await h.api.refresh();
  expect(text(get("loop-alerts"))).toContain(
    "Cupo de Claude agotado. Las nuevas rutinas de Claude esperan hasta",
  );

  // 5. CSS uses muted neutral surface (--inset) and muted text (--muted).
  const css = await Bun.file(new URL("./ui/loops.css", import.meta.url)).text();
  expect(css).toMatch(
    /#loop-alerts\s+\.loop-alert-stale\s*\{[^}]*background:\s*var\(--inset\);[^}]*color:\s*var\(--muted\);/s,
  );
});

test("confirmRepo busy guard and paused releaseDetail preserve En pausa and consolidated retry copy", () => {
  const panel = uiText("panel.js");
  const nodes: {
    target: { value: string; options?: Array<{ value: string }> };
    confirmRepo: { value: string };
    warning: { textContent: string };
    submit: { disabled: boolean };
  } = {
    target: { value: repo },
    confirmRepo: { value: "" },
    warning: { textContent: "" },
    submit: { disabled: false },
  };
  const sliceData: { releases: Array<{ repo: string; state: string }> } = { releases: [] };
  const confirm = new Function(
    "$",
    "data",
    panel.slice(
      panel.indexOf("function restoreReleaseTarget("),
      panel.indexOf("const stopped = (repo)"),
    ) + "\nreturn confirmRepo;",
  )((key: keyof typeof nodes) => nodes[key], sliceData);

  for (const state of ["queued", "checking", "merging", "creating", "monitoring"]) {
    sliceData.releases = [{ repo, state }];
    confirm();
    expect(nodes.warning.textContent).toBe("Ya hay una release en curso para " + repo);
    expect(nodes.submit.disabled).toBeTrue();
  }
  for (const state of ["done", "failed", "blocked"]) {
    sliceData.releases = [{ repo, state }];
    confirm();
    expect(nodes.warning.textContent).toBe("Publicar en producción · " + repo);
    expect(nodes.submit.disabled).toBeFalse();
  }
  nodes.target.value = "";
  nodes.target.options = [{ value: repo }];
  confirm();
  expect(nodes.confirmRepo.value).toBe("");
  expect(nodes.warning.textContent).toBe("Elegí un proyecto habilitado para crear una release.");
  expect(nodes.submit.disabled).toBeTrue();
  nodes.target.options = [];
  confirm();
  expect(nodes.confirmRepo.value).toBe("");
  expect(nodes.warning.textContent).toBe("No hay proyectos habilitados para crear una release.");
  expect(nodes.submit.disabled).toBeTrue();

  const retryAt = Date.UTC(2026, 11, 23, 23, 30, 0);
  const mergedFailed = {
    repo,
    version: "v2.5.0",
    state: "failed",
    merge: "abc1234",
    start: Date.UTC(2026, 11, 23, 23, 0, 0),
    updated: Date.UTC(2026, 11, 23, 23, 5, 0),
    retryAt,
  };
  const h = createPanelHarness(
    sampleSnapshot({
      publish: [repo],
      stopped: [repo],
      releases: [mergedFailed],
    }),
    { manualTimers: true },
  );
  const detailContent = h.document.getElementById("detail-content");
  const findAll = (root: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!root || typeof root !== "object") return out;
    if (pred(root)) out.push(root);
    for (const child of root.children ?? []) findAll(child, pred, out);
    return out;
  };
  const textOf = (node: any): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    return (node.textContent || "") + (node.children ?? []).map(textOf).join("");
  };
  const fieldValue = (label: string): string => {
    const terms = findAll(detailContent, (el) => el.tagName === "DT");
    const defs = findAll(detailContent, (el) => el.tagName === "DD");
    const idx = terms.findIndex((dt) => textOf(dt) === label);
    return idx >= 0 ? textOf(defs[idx]) : "";
  };

  h.api.releaseDetail(mergedFailed);
  expect(fieldValue("Próximo intento")).toBe("En pausa");
  const pausedBtn = findAll(
    detailContent,
    (el) => el.tagName === "BUTTON" && textOf(el) === "Verificar producción…",
  )[0];
  expect(pausedBtn).toBeDefined();
  expect(pausedBtn.disabled).toBeTrue();
  expect(pausedBtn.title).toBe("Proyecto en pausa");
  expect(textOf(detailContent)).toContain(
    "El proyecto está en pausa. Reanudalo para reintentar la release.",
  );

  h.api.getData().stopped = [];
  h.api.releaseDetail(mergedFailed);
  expect(fieldValue("Próximo intento")).toContain(" ART");
  const resumedBtn = findAll(
    detailContent,
    (el) => el.tagName === "BUTTON" && textOf(el) === "Verificar producción…",
  )[0];
  expect(resumedBtn).toBeDefined();
  expect(resumedBtn.disabled).toBeFalse();
  expect(textOf(detailContent)).toContain("Solo comprueba");
});

test("dashboard snapshots strip internal release fields across page loads, polls, and actions while shrinking 4-repo and 8-repo payloads", async () => {
  const internalFields = [
    "dev",
    "resumeCreation",
    "ciStart",
    "ciAfter",
    "pc",
    "policy",
    "write",
    "notesFrom",
  ] as const;
  const fullRelease = (r: string, i: number, now: number) => ({
    repo: r,
    version: `v1.0.${i}`,
    state: i === 13 ? "blocked" : "done",
    start: now - (20 - i) * 60_000,
    main: "a".repeat(40),
    sha: "b".repeat(40),
    pr: 100 + i,
    merge: "c".repeat(40),
    message: "Production deployment blocked",
    ciUrl: `https://github.com/franprince/${r}/actions/runs/${1000 + i}`,
    reason: {
      code: "production_deployment",
      params: { state: "blocked", detail: "Checks pendientes", technicalDetail: "run 42" },
    },
    sourceVersion: `v1.0.${i}-rc1`,
    refreshed: 2,
    blocker: 77,
    onlyPR: 1,
    failures: 3,
    retryAt: now + 300_000,
    lastError: "502 Bad Gateway",
    // Unused internal worker/recovery fields that must never appear in dashboard snapshots:
    dev: "d".repeat(40),
    resumeCreation: "pull" as const,
    ciStart: now - 120_000,
    ciAfter: now - 60_000,
    pc: { run: 99, attempt: 2, checkIds: [11, 22, 33], requestedAt: now - 30_000 },
    policy: { timeoutMinutes: 60, retries: 3, retryMinutes: 10 },
    write: {
      op: "notes" as const,
      at: now - 10_000,
      target: "main",
      body: "Internal pending write body payload ".repeat(8),
      sync: true,
    },
    notesFrom: "e".repeat(40),
  });

  const { panel, send, login } = setup();
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  for (const r of [repo, "spoty-stats"]) {
    for (let i = 0; i < 14; i++) {
      const rel = fullRelease(r, i, now);
      panel.worker.q.db.run("INSERT INTO releases VALUES(?,?,?)", [
        r,
        rel.version,
        JSON.stringify(rel),
      ]);
    }
  }

  // Worker storage still retains all internal fields for recovery.
  const stored = panel.releases.listRecentPerRepo([repo], 1)[0];
  expect(stored.dev).toBe("d".repeat(40));
  expect(stored.resumeCreation).toBe("pull");
  expect(stored.policy).toEqual({ timeoutMinutes: 60, retries: 3, retryMinutes: 10 });
  expect(stored.write?.op).toBe("notes");
  expect(stored.notesFrom).toBe("e".repeat(40));

  const assertLeanReleases = (releases: any[], expectedPerRepo = 12) => {
    const byRepo = new Map<string, any[]>();
    for (const rel of releases) {
      for (const key of internalFields) {
        expect(Object.hasOwn(rel, key)).toBeFalse();
      }
      const list = byRepo.get(rel.repo) ?? [];
      list.push(rel);
      byRepo.set(rel.repo, list);
    }
    expect(byRepo.get(repo)?.length).toBe(expectedPerRepo);
    expect(byRepo.get("spoty-stats")?.length).toBe(expectedPerRepo);
    const sample = byRepo.get(repo)?.find((r) => r.version === "v1.0.13");
    expect(sample).toEqual({
      repo,
      version: "v1.0.13",
      state: "blocked",
      start: now - 7 * 60_000,
      main: "a".repeat(40),
      sha: "b".repeat(40),
      pr: 113,
      merge: "c".repeat(40),
      message: "Production deployment blocked",
      ciUrl: `https://github.com/franprince/${repo}/actions/runs/1013`,
      reason: {
        code: "production_deployment",
        params: { state: "blocked", detail: "Checks pendientes", technicalDetail: "run 42" },
      },
      sourceVersion: "v1.0.13-rc1",
      refreshed: 2,
      blocker: 77,
      onlyPR: 1,
      failures: 3,
      retryAt: now + 300_000,
      lastError: "502 Bad Gateway",
    });
  };

  await login();

  // 1. Page load: GET /dashboard embeds lean releases in JSON data block.
  const pageHtml = await (await send("")).text();
  const pageSnapshot = JSON.parse(extractDashboardData(pageHtml));
  assertLeanReleases(pageSnapshot.releases);

  // 2. Poll: GET /dashboard/data returns lean releases.
  const pollSnapshot = await (await send("/data")).json();
  assertLeanReleases(pollSnapshot.releases);

  // 3. Action: POST /dashboard/worker (JSON) returns lean releases.
  const workerRes = await send(
    "/worker",
    {
      csrf: pollSnapshot.csrf,
      action: "pause",
      revision: String(pollSnapshot.quota.revision),
    },
    origin,
    { accept: "application/json" },
  );
  expect(workerRes.status).toBe(200);
  const workerJson = await workerRes.json();
  assertLeanReleases(workerJson.snapshot.releases);

  // 4. Action: POST /dashboard/release (JSON) returns lean releases (including newly queued release without policy).
  const releaseRes = await send(
    "/release",
    { csrf: workerJson.snapshot.csrf, repo, confirm: repo },
    origin,
    { accept: "application/json" },
  );
  expect(releaseRes.status).toBe(200);
  const releaseJson = await releaseRes.json();
  expect(releaseJson.snapshot.releases.some((r: any) => r.state === "queued")).toBeTrue();
  for (const rel of releaseJson.snapshot.releases) {
    for (const key of internalFields) {
      expect(Object.hasOwn(rel, key)).toBeFalse();
    }
  }

  // 5. Measure payload size reduction at 4-repo and 8-repo configurations.
  for (const repoCount of [4, 8]) {
    const repoList = Array.from({ length: repoCount }, (_, idx) => `repo-${idx + 1}`);
    const q = new Queue();
    const dash = new Dashboard(
      new Worker(q),
      new Releases(q.db),
      repoList,
      repoList,
      new GitHubLogin({ client: "test", key: "test", owner: "42" }),
    );
    for (const r of repoList) {
      for (let i = 0; i < 12; i++) {
        const rel = fullRelease(r, i, now);
        q.db.run("INSERT INTO releases VALUES(?,?,?)", [r, rel.version, JSON.stringify(rel)]);
      }
    }
    const leanSnapshot = dash.snapshot("csrf");
    expect(leanSnapshot.releases).toHaveLength(repoCount * 12);
    const fullRecords = dash.releases
      .listRecentPerRepo(repoList, 12)
      .sort((a, b) => b.start - a.start);
    const leanBytes = Buffer.byteLength(JSON.stringify(leanSnapshot));
    const fullBytes = Buffer.byteLength(JSON.stringify({ ...leanSnapshot, releases: fullRecords }));
    expect(leanBytes).toBeLessThan(fullBytes);
    expect(fullBytes - leanBytes).toBeGreaterThan(repoCount * 12 * 200);
  }
});

test("overview renders skip hidden #deploys rebuilds and opening #releases renders all 12 releases immediately with zero fetches", async () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  const makeReleases = (r: string, tagPrefix = "v1") =>
    Array.from({ length: 12 }, (_, idx) => ({
      repo: r,
      version: `${tagPrefix}.0.${12 - idx}`,
      state: "done",
      start: now - idx * 3600_000,
      pr: 200 + idx,
      main: "a".repeat(40),
      sha: "b".repeat(40),
      message: idx === 0 ? "Production deployment done" : "",
    }));

  const initialReleases = [...makeReleases(repo, "v1"), ...makeReleases("spoty-stats", "v2")].sort(
    (a, b) => b.start - a.start,
  );

  let currentSnapshot = sampleSnapshot({
    prRepos: [repo, "spoty-stats"],
    repos: [repo, "spoty-stats"],
    publish: [repo, "spoty-stats"],
    releases: initialReleases,
  });

  const fetchedUrls: string[] = [];
  const h = createPanelHarness(currentSnapshot, {
    hash: "#resumen",
    manualTimers: true,
    fetchImpl: async (url) => {
      fetchedUrls.push(String(url));
      if (String(url).startsWith("/dashboard/data")) return Response.json(currentSnapshot);
      return Response.json({ items: [], total: 0, batches: {} });
    },
  });

  const publication = h.document.getElementById("publication");
  expect(publication.hidden).toBeTrue();
  // Initial overview render must not even touch or populate #deploys.
  expect(h.elements.has("deploys")).toBeFalse();
  const deploys = h.document.getElementById("deploys");
  const history = h.document.getElementById("history");
  expect(deploys.children).toHaveLength(0);

  let deploysRebuildCount = 0;
  const originalReplace = deploys.replaceChildren.bind(deploys);
  deploys.replaceChildren = (...nodes: any[]) => {
    deploysRebuildCount++;
    return originalReplace(...nodes);
  };

  // Subsequent overview refreshes must perform zero #deploys rebuilds.
  await h.api.refresh();
  await h.api.refresh();
  expect(deploysRebuildCount).toBe(0);
  expect(deploys.children).toHaveLength(0);

  // Even a direct showReleases() call while not on #releases must skip rebuilding #deploys.
  h.api.showReleases([repo, "spoty-stats"]);
  expect(history.hidden).toBeTrue();
  expect(deploysRebuildCount).toBe(0);

  // Opening #releases renders all embedded releases immediately with zero additional server fetches.
  const fetchesBeforeOpen = fetchedUrls.length;
  h.location.hash = "#releases";
  h.window.onhashchange();
  expect(fetchedUrls.length).toBe(fetchesBeforeOpen);
  expect(publication.hidden).toBeFalse();
  expect(history.hidden).toBeFalse();
  expect(deploysRebuildCount).toBe(1);
  expect(deploys.children).toHaveLength(24);

  // Filtering to a single repo renders all 12 releases for that repo immediately without fetching.
  h.elements.get("repo").value = repo;
  h.elements.get("repo").onchange();
  expect(fetchedUrls.length).toBe(fetchesBeforeOpen);
  expect(deploysRebuildCount).toBe(2);
  expect(deploys.children).toHaveLength(12);
  expect(deploys.children[0].getAttribute("aria-label")).toContain(`${repo} v1.0.12`);
  expect(deploys.children[11].getAttribute("aria-label")).toContain(`${repo} v1.0.1`);

  // While #releases stays open, subsequent refreshes update visible history rows with current display fields.
  currentSnapshot = sampleSnapshot({
    prRepos: [repo, "spoty-stats"],
    repos: [repo, "spoty-stats"],
    publish: [repo, "spoty-stats"],
    releases: initialReleases.map((r) =>
      r.repo === repo && r.version === "v1.0.12" ? { ...r, state: "failed" } : r,
    ),
  });
  await h.api.refresh();
  expect(deploysRebuildCount).toBe(3);
  expect(deploys.children).toHaveLength(12);
  expect(deploys.children[0].getAttribute("aria-label")).toContain("Falló");
});

test("dashboard links use the snapshot owner and repository aliases", () => {
  const { panel } = setup();
  const data = {
    ...panel.snapshot("test"),
    githubOwner: "demo-owner",
    repoSlugs: { "old-name": "new-name" },
  };
  expect(dashboardPage(data, "nonce")).toContain("<strong>demo-owner</strong>");
  const script = uiText("panel.js");
  const links = new Function(
    "data",
    script.slice(script.indexOf("const githubRepo ="), script.indexOf("function externalLink")) +
      "; return { githubBase, githubPath };",
  )(data);
  expect(links.githubBase("old-name")).toBe("https://github.com/demo-owner/new-name");
  expect(links.githubPath("another")).toBe("demo-owner/another");
  expect(() => dashboardPage({ ...data, githubOwner: "<unsafe>" }, "nonce")).toThrow();
});

test("classic scripts read only declared dashboard snapshot fields", () => {
  const { panel } = setup();
  const snapshot: DashboardSnapshot = {
    ...panel.snapshot("test"),
    canImportLoops: true,
    batches: [],
    batchesTotal: 0,
  };
  const keys = new Set<string>();
  function visit(node: ts.Node) {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "data"
    )
      keys.add(node.name.text);
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "data" &&
      ts.isStringLiteral(node.argumentExpression)
    )
      keys.add(node.argumentExpression.text);
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "data" &&
      ts.isObjectBindingPattern(node.name)
    )
      for (const field of node.name.elements)
        keys.add((field.propertyName ?? field.name).getText());
    ts.forEachChild(node, visit);
  }
  for (const file of new Bun.Glob("*.js").scanSync({ cwd: import.meta.dir + "/ui" }))
    visit(
      ts.createSourceFile(
        file,
        readFileSync(import.meta.dir + "/ui/" + file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
      ),
    );
  expect(keys.has("csrf")).toBeTrue();
  expect([...keys].filter((key) => !Object.hasOwn(snapshot, key))).toEqual([]);
});

test("project settings validate scope and revision, preserve global settings and never expose routine credentials", async () => {
  const { panel, login, send } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_project",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "private-token",
  });
  await login();
  const snapshot = panel.snapshot("test");
  expect(snapshot.projectSettings[0]).toMatchObject({
    repo,
    ci: "auto",
    routine: { reviewer: "claude" },
    workflows: [{ file: "ci.yml", jobs: ["Verify"] }],
  });
  expect(JSON.stringify(snapshot.projectSettings)).not.toMatch(/trig_project|private-token/);
  const params = {
    action: "project",
    repo,
    revision: String(snapshot.quota.revision),
    ci: "github",
    reviewer: "codex",
    opinion: "claude",
    selection: "codex",
    claudeLimit: "5",
    batchLimit: "2",
  };
  const invalid: Record<string, string>[] = [
    { repo: "other" },
    { repo: "spoty-stats" },
    { ci: "skip" },
    { reviewer: "other" },
    { selection: "keep" },
    { opinion: "other" },
    { batchLimit: "-1" },
    { claudeLimit: "1.5" },
    { limit: "0" },
  ];
  for (const bad of invalid) {
    expect(panel.changeWorker(new URLSearchParams({ ...params, ...bad }))).toBe("invalid");
  }
  const duplicate = new URLSearchParams(params);
  duplicate.append("repo", "spoty-stats");
  expect(panel.changeWorker(duplicate)).toBe("invalid");
  const csrf = (await (await send("/data")).json()).csrf;
  const res = await send("/worker", { ...params, csrf }, origin, { accept: "application/json" });
  expect(res.status).toBe(200);
  const updated = (await res.json()).snapshot;
  expect(updated.projectSettings[0]).toMatchObject({
    repo,
    ci: "github",
    routine: { reviewer: "codex", selection: "codex", opinion: "claude", limit: 5 },
  });
  expect(updated.projectSettings[1]).toEqual(
    JSON.parse(JSON.stringify(snapshot.projectSettings[1])),
  );
  expect(updated.quota.limit).toBe(snapshot.quota.limit);
  expect(updated.quota.caps).toEqual({ [repo]: 2 });
  expect(panel.changeWorker(new URLSearchParams(params))).toBe("stale");
  panel.batchRepos = [];
  expect(
    panel.changeWorker(
      new URLSearchParams({ ...params, revision: String(updated.quota.revision) }),
    ),
  ).toBe("invalid");
});

test("Configurar opens the selected project with its own CI, reviewer, usage and allowance", () => {
  const { panel } = setup("42", {
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_ID: "trig_sample",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_TOKEN: "private-token",
  });
  const settings = panel.snapshot("test");
  const h = createPanelHarness(
    sampleSnapshot({
      quota: settings.quota,
      projectSettings: settings.projectSettings,
    }),
  );
  const get = (id: string) => h.elements.get(id);
  expect(get("loop-settings").hidden).toBeFalse();
  const jump = collectNodes(
    get("project-board"),
    (n) => n.dataset?.focusKey === "board:settings:spoty-stats",
  )[0];
  jump.click();
  const content = get("detail-content");
  const project = collectNodes(content, (n) => n.id === "service-panel-projects")[0];
  expect(project.hidden).toBeFalse();
  const input = (name: string) => collectNodes(project, (n) => n.name === name)[0];
  expect(input("repo").value).toBe("spoty-stats");
  expect(input("reviewer").value).toBe("claude");
  expect(input("selection").value).toBe("claude");
  expect(input("opinion").value).toBe("claude");
  expect(input("ci").value).toBe("auto");
  expect(collectText(project)).toContain("deployment-persistence.yml");
  expect(collectText(project)).toContain("en 10 min");
  expect(input("batchLimit").value).toBe("");
  input("repo").value = repo;
  input("repo").onchange();
  expect(input("reviewer")).toBeUndefined();
  expect(collectText(project)).toContain("ci.yml");
  expect(get("repo").value).toBe("");
});

test("all Loop reviewers change together, preserving policy and rejecting stale membership", () => {
  const { panel } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_one",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "test",
    BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_two",
    BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "test",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_ID: "trig_three",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_TOKEN: "test",
  });
  const stopped = () => false;
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo, "bookmark-save", ownRepo],
    new StitchLoops("test", () => "", stopped),
    stopped,
    panel.metrics,
  );
  panel.loops.wake = () => {};
  const controls = panel.worker.controls;
  expect(
    panel.changeWorker(
      new URLSearchParams({
        action: "project",
        revision: "0",
        repo,
        ci: "github",
        reviewer: "claude",
        batchLimit: "2",
        claudeLimit: "5",
      }),
    ),
  ).toBe("project");
  const before = controls.read();
  const save = (revision: string, reviewer = "codex", targets = "bookmark-save," + repo) =>
    panel.changeWorker(
      new URLSearchParams({ action: "reviewers", revision, repo: "*", reviewer, targets }),
    );
  expect(save("1", "codex", repo)).toBe("stale");
  expect(save("1", "codex", "bookmark-save," + repo + ",spoty-stats")).toBe("stale");
  expect(save("1", "api")).toBe("invalid");
  expect(controls.read()).toEqual(before);
  expect(save("1")).toBe("reviewers");
  expect(controls.read()).toEqual({
    ...before,
    revision: 2,
    projects: {
      [repo]: { reviewer: "codex", ci: "github", claudeLimit: 5 },
      "bookmark-save": { reviewer: "codex", ci: "auto" },
    },
  });
  expect(save("1", "claude")).toBe("stale");
  const snapshot = panel.snapshot("test");
  const h = createPanelHarness(
    sampleSnapshot({
      quota: snapshot.quota,
      projectSettings: snapshot.projectSettings,
      loopRepos: snapshot.loopRepos,
    }),
  );
  h.elements.get("loop-settings").click();
  const form = collectNodes(
    h.elements.get("detail-content"),
    (n) => n.id === "service-panel-projects",
  )[0];
  expect(collectNodes(form, (n) => n.name === "repo")[0].value).toBe("*");
  expect(collectNodes(form, (n) => n.name === "targets")[0].value).toBe("bookmark-save," + repo);
  expect(collectText(form)).toContain("Sin rutina · se omite");
  expect(collectNodes(form, (n) => n.name === "ci")).toHaveLength(0);
  const shortcut = (label: string) =>
    collectNodes(form, (n) => n.tagName === "BUTTON" && collectText(n) === label)[0].click();
  for (const [label, value] of [
    ["Todo con Codex", "codex"],
    ["Todo con Claude", "claude"],
  ]) {
    shortcut(label);
    for (const role of ["selection", "reviewer", "opinion"])
      expect(collectNodes(form, (n) => n.name === role)[0].value).toBe(value);
  }
  const fields = new URLSearchParams({
    action: "reviewers",
    revision: "2",
    repo: "*",
    reviewer: "keep",
    targets: "bookmark-save," + repo,
    selection: "codex",
    opinion: "codex",
  });
  fields.append("opinion", "claude");
  expect(panel.changeWorker(fields)).toBe("invalid");
  fields.set("opinion", "codex");
  expect(panel.changeWorker(fields)).toBe("reviewers");
  expect(controls.read().projects?.[repo]).toEqual({
    reviewer: "codex",
    opinion: "codex",
    selection: "codex",
    ci: "github",
    claudeLimit: 5,
  });
  expect(save("3", "claude")).toBe("reviewers");
  expect(controls.read().projects?.["bookmark-save"].selection).toBe("codex");
  expect(controls.read().projects?.["bookmark-save"].reviewer).toBe("claude");
});

test("#loop-settings passes active loop repo on #loops and falls back on all-loops, off-tab, unlisted, and empty projectSettings", async () => {
  const { panel } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_one",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "test",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_ID: "trig_three",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_TOKEN: "test",
  });
  const settings = panel.snapshot("test");
  const snapshot = sampleSnapshot({
    quota: settings.quota,
    projectSettings: settings.projectSettings,
    loopRepos: [repo, "spoty-stats"],
  });
  const makeProject = (name: string, goalId: string, title: string) => ({
    repo: name,
    at: Date.now() - 10_000,
    goals: [{ id: goalId, title }],
    solutions: [],
    waiting: [],
    dismissed: [],
    tasks: [],
  });
  const board = {
    active: 0,
    limit: 5,
    revision: 1,
    syncCycle: 1,
    githubSyncing: false,
    projects: [
      makeProject(repo, "g-repo", "Loop principal"),
      makeProject("spoty-stats", "g-spoty", "Loop Spoty"),
      makeProject("unlisted-app", "g-unlisted", "Loop sin config"),
    ],
  };
  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();
  const get = (id: string) => h.elements.get(id);
  const openSettingsRepo = () => {
    get("detail").open = false;
    get("loop-settings").click();
    const projectPanel = collectNodes(
      get("detail-content"),
      (n) => n.id === "service-panel-projects",
    )[0];
    expect(projectPanel.hidden).toBeFalse();
    return collectNodes(projectPanel, (n) => n.name === "repo")[0].value;
  };

  expect(get("repo").value).toBe("");

  // 1. Desktop sidebar loop selection scopes Configuración -> Proyectos to that project.
  const spotyBtn = collectNodes(
    get("loop-groups"),
    (n) => n.dataset?.focusKey === "loop-group:spoty-stats/g-spoty",
  )[0];
  expect(spotyBtn).toBeDefined();
  spotyBtn.click();
  expect(openSettingsRepo()).toBe("spoty-stats");

  // 2. Mobile #loop-select selection updates the active loop project passed to Configuración.
  get("loop-select").onchange({ target: { value: repo + "/g-repo" } });
  expect(openSettingsRepo()).toBe(repo);

  // 3. Selecting "Todos los loops" falls back to "*" when #repo is empty.
  const allBtn = collectNodes(
    get("loop-groups"),
    (n) => n.dataset?.focusKey === "loop-group:all",
  )[0];
  expect(allBtn).toBeDefined();
  allBtn.click();
  expect(openSettingsRepo()).toBe("*");

  // 4. Outside #loops, stale loop selection does not override #repo.
  collectNodes(
    get("loop-groups"),
    (n) => n.dataset?.focusKey === "loop-group:spoty-stats/g-spoty",
  )[0].click();
  h.location.hash = "#resumen";
  expect(openSettingsRepo()).toBe("*");
  get("repo").value = repo;
  expect(openSettingsRepo()).toBe(repo);

  // 5. Unlisted active loop repo falls back safely to "*" in projectControls.
  h.location.hash = "#loops";
  get("repo").value = "";
  get("loop-select").onchange({ target: { value: "unlisted-app/g-unlisted" } });
  expect(openSettingsRepo()).toBe("*");

  // 6. When projectSettings is empty, #loop-settings still routes to Límites.
  const noProjectsSnap = sampleSnapshot({
    quota: settings.quota,
    projectSettings: [],
    loopRepos: [repo, "spoty-stats"],
  });
  const hNoProjects = createPanelHarness(noProjectsSnap, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(noProjectsSnap),
  });
  await hNoProjects.api.refresh();
  hNoProjects.elements.get("loop-select").onchange({ target: { value: "spoty-stats/g-spoty" } });
  hNoProjects.elements.get("loop-settings").click();
  const limitsTab = collectNodes(
    hNoProjects.elements.get("detail-content"),
    (n) => n.id === "service-tab-limits",
  )[0];
  expect(limitsTab.getAttribute("aria-selected")).toBe("true");
});

test("projectControls derives dirtiness from form values, clears stale confirm on revert, and uses mode-aware copy", () => {
  const { panel } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_one",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "test",
    BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_two",
    BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "test",
  });
  const stopped = () => false;
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo, "bookmark-save", ownRepo],
    new StitchLoops("test", () => "", stopped),
    stopped,
    panel.metrics,
  );
  panel.loops.wake = () => {};
  expect(
    panel.changeWorker(
      new URLSearchParams({
        action: "project",
        revision: "0",
        repo,
        ci: "github",
        reviewer: "claude",
        batchLimit: "2",
        claudeLimit: "5",
      }),
    ),
  ).toBe("project");

  const snapshot = panel.snapshot("test");
  const openModal = (overrides: Record<string, any> = {}) => {
    const h = createPanelHarness(
      sampleSnapshot({
        quota: snapshot.quota,
        projectSettings: snapshot.projectSettings,
        loopRepos: snapshot.loopRepos,
        ...overrides,
      }),
    );
    h.elements.get("loop-settings").click();
    const content = h.elements.get("detail-content");
    const form = collectNodes(content, (n) => n.id === "service-panel-projects")[0];
    const editor = collectNodes(
      form,
      (n) => typeof n.className === "string" && n.className.includes("project-editor"),
    )[0];
    const confirm = collectNodes(form, (n) => n.getAttribute?.("role") === "alert")[0];
    const statusTab = collectNodes(content, (n) => n.id === "service-tab-status")[0];
    const projectsTab = collectNodes(content, (n) => n.id === "service-tab-projects")[0];
    const save = collectNodes(form, (n) => n.tagName === "BUTTON" && n.type === "submit")[0];
    const field = (name: string) => collectNodes(form, (n) => n.name === name)[0];
    const btn = (label: string) =>
      collectNodes(form, (n) => n.tagName === "BUTTON" && collectText(n) === label)[0];
    return { h, form, editor, confirm, statusTab, projectsTab, save, field, btn };
  };

  // 1. Bulk no-op shortcut ("Todo con Claude" when all eligible projects already use Claude)
  // disables submit as "Sin cambios" and allows tab switch, repo switch, and modal close.
  {
    const { h, confirm, statusTab, projectsTab, save, field, btn } = openModal();
    expect(field("repo").value).toBe("*");
    btn("Todo con Claude").click();
    expect(save.disabled).toBeTrue();
    expect(save.textContent).toBe("Sin cambios");
    expect(confirm.hidden).toBeTrue();

    // Tab switch succeeds immediately without showing confirm
    statusTab.click();
    expect(confirm.hidden).toBeTrue();
    expect(statusTab.getAttribute("aria-selected")).toBe("true");
    projectsTab.click();
    expect(projectsTab.getAttribute("aria-selected")).toBe("true");

    // Modal close guard allows immediate close
    btn("Todo con Claude").click();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(true);
    expect(confirm.hidden).toBeTrue();

    // Repo switch succeeds immediately without showing confirm
    field("repo").value = repo;
    field("repo").onchange();
    expect(field("repo").value).toBe(repo);
    expect(confirm.hidden).toBeTrue();
  }

  // 2. Bulk real change shows plural warning copy and clears it when reverted.
  {
    const { h, confirm, statusTab, save, field, btn } = openModal();
    btn("Todo con Codex").click();
    expect(save.disabled).toBeFalse();
    expect(save.textContent).toBe("Aplicar a 2 proyectos");

    // Tab switch blocked with plural copy
    statusTab.click();
    expect(confirm.hidden).toBeFalse();
    expect(collectText(confirm)).toContain("Hay cambios sin guardar en los proyectos de Loops.");
    expect(statusTab.getAttribute("aria-selected")).toBe("false");

    // Reverting via "Todo con Claude" (no-op) clears stale confirm banner
    btn("Todo con Claude").click();
    expect(save.disabled).toBeTrue();
    expect(save.textContent).toBe("Sin cambios");
    expect(confirm.hidden).toBeTrue();

    // Changing a single role select blocks modal close with plural copy; reverting to "keep" clears it
    field("reviewer").value = "codex";
    field("reviewer").onchange();
    expect(save.disabled).toBeFalse();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(false);
    expect(confirm.hidden).toBeFalse();
    expect(collectText(confirm)).toContain("Hay cambios sin guardar en los proyectos de Loops.");

    field("reviewer").value = "keep";
    field("reviewer").onchange();
    expect(save.disabled).toBeTrue();
    expect(confirm.hidden).toBeTrue();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(true);
  }

  // 3. Bulk mode with zero eligible projects never reports dirty.
  {
    const noEligible = snapshot.projectSettings.map((p: any) => ({ ...p, routine: null }));
    const { h, confirm, statusTab, save, field } = openModal({ projectSettings: noEligible });
    expect(field("repo").value).toBe("*");
    expect(save.disabled).toBeTrue();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(true);
    statusTab.click();
    expect(confirm.hidden).toBeTrue();
    expect(statusTab.getAttribute("aria-selected")).toBe("true");
  }

  // 4. Single-project mode shows singular copy on edits, normalizes numeric limits, and clears on revert.
  {
    const { h, editor, confirm, statusTab, save, field, btn } = openModal();
    field("repo").value = repo;
    field("repo").onchange();
    expect(field("repo").value).toBe(repo);
    expect(confirm.hidden).toBeTrue();

    // No-op shortcut in single-project mode does not dirty the form
    btn("Todo con Claude").click();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(true);
    expect(confirm.hidden).toBeTrue();

    // Provider shortcut edit triggers singular warning and clears when reverted
    btn("Todo con Codex").click();
    statusTab.click();
    expect(confirm.hidden).toBeFalse();
    expect(collectText(confirm)).toContain("Hay cambios sin guardar en este proyecto.");
    btn("Todo con Claude").click();
    expect(confirm.hidden).toBeTrue();

    // CI policy edit triggers singular warning on repo switch and clears when reverted
    field("ci").value = "auto";
    field("ci").onchange();
    field("repo").value = "*";
    field("repo").onchange();
    expect(field("repo").value).toBe(repo);
    expect(confirm.hidden).toBeFalse();
    expect(collectText(confirm)).toContain("Hay cambios sin guardar en este proyecto.");
    field("ci").value = "github";
    field("ci").onchange();
    expect(confirm.hidden).toBeTrue();

    // Numeric limits (claudeLimit and batchLimit) compare trimmed strings and clear on revert
    field("claudeLimit").value = "12";
    editor.oninput();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(false);
    expect(confirm.hidden).toBeFalse();
    expect(collectText(confirm)).toContain("Hay cambios sin guardar en este proyecto.");
    field("claudeLimit").value = " 5 ";
    editor.oninput();
    expect(confirm.hidden).toBeTrue();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(true);

    field("batchLimit").value = "";
    editor.oninput();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(false);
    expect(confirm.hidden).toBeFalse();
    field("batchLimit").value = "2";
    editor.onchange();
    expect(confirm.hidden).toBeTrue();

    // Confirming "Descartar cambios" on modal close closes #detail
    field("batchLimit").value = "9";
    editor.oninput();
    expect(h.api.getDetailBeforeClose()?.({ reason: "dismiss", origin: save })).toBe(false);
    expect(h.elements.get("detail").open).toBeTrue();
    btn("Descartar cambios").click();
    expect(h.elements.get("detail").open).toBeFalse();
  }
});

test("retryConsultation reloads unconditionally on stale 409/400, resets ETag, scopes notices to loops, and preserves refresh icon", async () => {
  const snap = sampleSnapshot({ loopRepos: [repo], csrf: "csrf-retry-1" });
  const makeBoard = (
    revision: number,
    {
      reason = "Se agotó el tiempo de consulta.",
      automatic = "Error al consultar el modelo automático.",
      retryConsultation = true,
    } = {},
  ) => ({
    active: 0,
    limit: 5,
    revision,
    syncCycle: 1,
    githubSyncing: false,
    projects: [
      {
        repo,
        at: Date.now() - 10_000,
        ready: true,
        paused: false,
        tasks: [],
        goals: [{ id: "g1", title: "Foco" }],
        solutions: [
          {
            id: "s1",
            key: "k1",
            title: "Proposal 1",
            problem: "Problema de prueba",
            summary: "Summary",
            goals: ["g1"],
            insights: ["i1"],
            rank: 1,
            risk: "LOW",
            size: "SMALL",
            updated: Date.now(),
            automatic,
            retryConsultation,
            advice: { verdict: "review", reason },
          },
        ],
      },
    ],
  });

  let etag = 'W/"loops-r1"';
  let currentBoard = makeBoard(1);
  const loopGets: Array<string | null> = [];
  const postBodies: URLSearchParams[] = [];
  let postMode: "stale409" | "stale400" | "ok" | "reject" = "stale409";
  const deferredPost: { reject: ((err: Error) => void) | null } = { reject: null };

  const h = createPanelHarness(snap, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const inm = headers.get("if-none-match");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/dashboard/loops" && method === "POST") {
        postBodies.push(new URLSearchParams(String(init?.body ?? "")));
        if (postMode === "reject") {
          return await new Promise<Response>((_resolve, reject) => {
            deferredPost.reject = reject;
          });
        }
        if (postMode === "stale409") {
          currentBoard = makeBoard(2, { reason: "Revisión actualizada en el servidor." });
          etag = 'W/"loops-r2"';
          return new Response(null, { status: 409 });
        }
        if (postMode === "stale400") {
          currentBoard = makeBoard(3, { reason: "Revisión 3 en el servidor." });
          etag = 'W/"loops-r3"';
          return new Response(null, { status: 400 });
        }
        currentBoard = makeBoard(currentBoard.revision + 1, {
          reason: "Reencolada correctamente.",
          automatic: "Consulta automática en cola.",
          retryConsultation: false,
        });
        etag = 'W/"loops-ok"';
        return Response.json({
          result: "retried",
          board: structuredClone(currentBoard),
          csrf: "csrf-retry-2",
        });
      }
      if (url === "/dashboard/loops") {
        loopGets.push(inm);
        if (inm && inm === etag) {
          return new Response(null, {
            status: 304,
            headers: { ETag: etag, "Cache-Control": "private, no-cache" },
          });
        }
        return Response.json(structuredClone(currentBoard), {
          headers: { ETag: etag, "Cache-Control": "private, no-cache" },
        });
      }
      return Response.json(snap);
    },
  });
  // Ensure icon("refresh") resolves to #i-refresh in the fake DOM.
  h.elements.set("i-refresh", h.document.createElement("symbol"));

  const get = (id: string) => h.elements.get(id);
  const findRetryBtn = () =>
    collectNodes(
      get("loop-list"),
      (n) => typeof n.className === "string" && n.className.includes("loop-consult-retry"),
    )[0];
  const expectRefreshIcon = (btn: any) => {
    const svgNode = collectNodes(btn, (n) => n.tagName === "SVG")[0];
    expect(svgNode).toBeDefined();
    const useNode = collectNodes(svgNode, (n) => n.tagName === "USE")[0];
    expect(useNode?.getAttribute("href")).toBe("#i-refresh");
  };

  // Initial load caches W/"loops-r1" at revision 1.
  await h.api.refresh();
  expect(loopGets).toEqual([null]);
  const initialBtn = findRetryBtn();
  expect(initialBtn).toBeDefined();
  expectRefreshIcon(initialBtn);
  expect(collectText(initialBtn)).toBe("Reintentar consulta");

  // 1. Stale 409 clears saving and boardEtag before calling refresh(), triggering an unconditional GET
  //    and updating the board to revision 2 while keeping a loops-scoped conflict notice.
  postMode = "stale409";
  await initialBtn.onclick();
  expect(postBodies[0]?.get("revision")).toBe("1");
  expect(loopGets).toEqual([null, null]);
  expect(collectText(get("loop-list"))).toContain("Revisión actualizada en el servidor.");
  const noticeBox = get("notice");
  expect(noticeBox.hidden).toBeFalse();
  expect(noticeBox.firstElementChild.textContent).toBe(
    "Cambió el estado del panel. Actualizá los loops antes de volver a intentar.",
  );
  expect(noticeBox.dataset.scope).toBe("loops");

  // Switching away from #loops clears the stale conflict notice automatically.
  h.location.hash = "#prs";
  h.window.onhashchange();
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeBox.dataset.scope).toBeUndefined();

  // Return to #loops for the remaining checks.
  h.location.hash = "#loops";
  h.window.onhashchange();
  await h.api.refresh();

  // 2. Stale 400 when refresh() does not replace the button (document.hidden = true) restores
  //    the button with icon("refresh") and "Reintentar consulta".
  const btnBefore400 = findRetryBtn();
  expect(btnBefore400).toBeDefined();
  h.document.hidden = true;
  postMode = "stale400";
  await btnBefore400.onclick();
  expect(postBodies[1]?.get("revision")).toBe("2");
  expect(btnBefore400.isConnected).toBeTrue();
  expect(btnBefore400.disabled).toBeFalse();
  expectRefreshIcon(btnBefore400);
  expect(collectText(btnBefore400)).toBe("Reintentar consulta");
  expect(noticeBox.dataset.scope).toBe("loops");
  h.document.hidden = false;
  await h.api.refresh();

  // 3. Rejected postForm keeps icon("refresh") while disabled, restores icon("refresh") + label
  //    on error, and scopes the error notice to loops so hash change clears it.
  const btnBeforeErr = findRetryBtn();
  expect(btnBeforeErr).toBeDefined();
  postMode = "reject";
  const pendingReject = btnBeforeErr.onclick();
  expect(btnBeforeErr.disabled).toBeTrue();
  expectRefreshIcon(btnBeforeErr);
  expect(collectText(btnBeforeErr)).toBe("Reintentando…");
  deferredPost.reject?.(new Error("network down"));
  await pendingReject;
  expect(btnBeforeErr.disabled).toBeFalse();
  expectRefreshIcon(btnBeforeErr);
  expect(collectText(btnBeforeErr)).toBe("Reintentar consulta");
  expect(noticeBox.hidden).toBeFalse();
  expect(noticeBox.firstElementChild.textContent).toBe(
    "Sin confirmación. Actualizá el panel para comprobar el resultado antes de volver a intentar.",
  );
  expect(noticeBox.dataset.scope).toBe("loops");
  h.location.hash = "#prs";
  h.window.onhashchange();
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeBox.dataset.scope).toBeUndefined();

  // 4. Successful retry resets boardEtag (so next load sends no If-None-Match), updates board,
  //    and scopes the success notice to loops so hash change clears it.
  h.location.hash = "#loops";
  h.window.onhashchange();
  await h.api.refresh();
  const btnBeforeOk = findRetryBtn();
  expect(btnBeforeOk).toBeDefined();
  postMode = "ok";
  await btnBeforeOk.onclick();
  expect(postBodies[3]?.get("revision")).toBe("3");
  expect(noticeBox.hidden).toBeFalse();
  expect(noticeBox.firstElementChild.textContent).toBe(
    "Consulta reencolada para " + repo + ". El worker volverá a evaluarla.",
  );
  expect(noticeBox.dataset.scope).toBe("loops");

  const getsBeforeNextLoad = loopGets.length;
  await h.api.loopPanel.load();
  expect(loopGets.length).toBe(getsBeforeNextLoad + 1);
  expect(loopGets[loopGets.length - 1]).toBeNull();

  h.location.hash = "#prs";
  h.window.onhashchange();
  expect(noticeBox.hidden).toBeTrue();
  expect(noticeBox.dataset.scope).toBeUndefined();
});

test("leading-zero integers normalize cleanly on /dashboard/worker while bounds and negatives remain rejected", async () => {
  const { panel, send, login } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_zero",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "private-token",
  });
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo],
    new StitchLoops(
      "test",
      () => "",
      () => false,
    ),
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: panel.batchRepos },
  );
  panel.loops.wake = () => {};
  await login();
  const { csrf, quota, loopCapacity } = await (await send("/data")).json();

  // Leading-zero values in claudeLimit and batchLimit save as normalized integers.
  const projectRes = await send(
    "/worker",
    {
      action: "project",
      repo,
      revision: String(quota.revision),
      ci: "auto",
      reviewer: "claude",
      selection: "claude",
      opinion: "claude",
      claudeLimit: "05",
      batchLimit: "05",
      csrf,
    },
    origin,
    { accept: "application/json" },
  );
  expect(projectRes.status).toBe(200);
  const afterProject = (await projectRes.json()).snapshot;
  expect(afterProject.projectSettings.find((p: any) => p.repo === repo)?.routine?.limit).toBe(5);
  expect(afterProject.quota.caps[repo]).toBe(5);

  // Leading-zero values in global limit, cap.*, busySeconds, idleSeconds, singleMinutes, loopLimit, and loopCredit save cleanly.
  const saveRes = await send(
    "/worker",
    {
      action: "save",
      revision: String(afterProject.quota.revision),
      limit: "05",
      ["cap." + repo]: "00",
      busySeconds: "030",
      idleSeconds: "060",
      singleMinutes: "00",
      loopRevision: String(loopCapacity.revision),
      loopLimit: "07",
      loopCredit: "0048",
      csrf,
    },
    origin,
    { accept: "application/json" },
  );
  expect(saveRes.status).toBe(200);
  const afterSave = (await saveRes.json()).snapshot;
  expect(afterSave.quota).toMatchObject({
    limit: 5,
    busySeconds: 30,
    idleSeconds: 60,
    singleMinutes: 0,
    caps: { [repo]: 0 },
  });
  expect(afterSave.loopCapacity).toMatchObject({
    limit: 7,
    credit: { limit: 48 },
  });
  expect(panel.loops.settings().limit).toBe(7);
  expect(panel.loops.budget.limit).toBe(48);

  // Boundary leading-zero values for loopLimit ([1, 20]) and loopCredit ([0, 9999]) normalize and persist.
  const minLoopRes = await send(
    "/worker",
    {
      action: "save",
      revision: String(afterSave.quota.revision),
      limit: "5",
      loopRevision: String(afterSave.loopCapacity.revision),
      loopLimit: "01",
      loopCredit: "00",
      csrf,
    },
    origin,
    { accept: "application/json" },
  );
  expect(minLoopRes.status).toBe(200);
  const afterMinLoop = (await minLoopRes.json()).snapshot;
  expect(afterMinLoop.loopCapacity).toMatchObject({
    limit: 1,
    credit: { limit: 0 },
  });

  const maxLoopRes = await send(
    "/worker",
    {
      action: "save",
      revision: String(afterMinLoop.quota.revision),
      limit: "5",
      loopRevision: String(afterMinLoop.loopCapacity.revision),
      loopLimit: "020",
      loopCredit: "09999",
      csrf,
    },
    origin,
    { accept: "application/json" },
  );
  expect(maxLoopRes.status).toBe(200);
  const afterMaxLoop = (await maxLoopRes.json()).snapshot;
  expect(afterMaxLoop.loopCapacity).toMatchObject({
    limit: 20,
    credit: { limit: 9999 },
  });
  expect(panel.loops.settings().limit).toBe(20);
  expect(panel.loops.budget.limit).toBe(9999);

  // Out-of-range and negative values still return HTTP 400 Límites inválidos.
  const invalidCases: Record<string, string>[] = [
    { limit: "-1" },
    { limit: "10000" },
    { limit: "010000" },
    { ["cap." + repo]: "-1" },
    { ["cap." + repo]: "10000" },
    { busySeconds: "014" },
    { loopLimit: "0" },
    { loopLimit: "00" },
    { loopLimit: "21" },
    { loopLimit: "021" },
    { loopLimit: "-1" },
    { loopLimit: "1.5" },
    { loopLimit: "" },
    { loopCredit: "-1" },
    { loopCredit: "10000" },
    { loopCredit: "010000" },
    { loopCredit: "1.5" },
    { loopCredit: "" },
  ];
  for (const bad of invalidCases) {
    const res = await send(
      "/worker",
      {
        action: "save",
        revision: String(afterMaxLoop.quota.revision),
        limit: "5",
        loopRevision: String(afterMaxLoop.loopCapacity.revision),
        loopLimit: "20",
        loopCredit: "9999",
        csrf,
        ...bad,
      },
      origin,
      { accept: "application/json" },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ result: "invalid", error: "Límites inválidos" });
  }
  expect(panel.worker.controls.read().limit).toBe(5);
  expect(panel.loops.settings().limit).toBe(20);
  expect(panel.loops.budget.limit).toBe(9999);
});

test("HTTP 400 validation errors keep settings forms recoverable and HTTP 409 does not block Proyectos navigation", async () => {
  const { panel } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_nav",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "private-token",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_ID: "trig_nav2",
    SPOTY_STATS_LOOP_REVIEW_ROUTINE_TOKEN: "private-token",
  });
  const settings = panel.snapshot("csrf-initial");
  const snap = sampleSnapshot({
    csrf: "csrf-initial",
    quota: settings.quota,
    projectSettings: settings.projectSettings,
    selectors: settings.selectors,
  });

  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    Response.json(
      { result: "invalid", error: "Límites inválidos", snapshot: snap },
      { status: 400 },
    );
  const postedBodies: URLSearchParams[] = [];

  const h = createPanelHarness(snap, {
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (init?.body instanceof URLSearchParams) postedBodies.push(init.body);
      return fetchHandler(url, init);
    },
  });

  const detail = h.document.getElementById("detail");
  const detailContent = h.document.getElementById("detail-content");
  detail.contains = (node: any) => {
    let cur = node;
    while (cur) {
      if (cur === detail || cur === detailContent) return true;
      cur = cur._parent;
    }
    return false;
  };
  detailContent.querySelector = (sel: string) =>
    sel === '.service-tab[aria-selected="true"]'
      ? (collectNodes(
          detailContent,
          (n) =>
            String(n.className).includes("service-tab") &&
            n.getAttribute("aria-selected") === "true",
        )[0] ?? null)
      : null;

  const wireFormTree = (form: any) => {
    form.setAttribute("action", "/dashboard/worker");
    form.isConnected = true;
    form.querySelectorAll = (sel: string) => {
      if (sel.includes('type="number"'))
        return collectNodes(form, (n) => n.tagName === "INPUT" && n.type === "number");
      if (sel.includes('name="csrf"'))
        return collectNodes(form, (n) => n.tagName === "INPUT" && n.name === "csrf");
      if (sel.includes('type="submit"'))
        return collectNodes(
          form,
          (n) => n.tagName === "BUTTON" && (!n.type || n.type === "submit"),
        );
      return [];
    };
  };

  // 1. Proyectos: HTTP 400 keeps submit visible & enabled, does not lock, and allows edit + resubmit with 05 normalization.
  h.api.healthDetail({ tab: "projects", repo });
  const projectPanel = collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const projectForm = collectNodes(projectPanel, (n) => n.tagName === "FORM")[0];
  wireFormTree(projectForm);
  const projectSubmit = collectNodes(
    projectForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const projectAlert = collectNodes(projectForm, (n) =>
    String(n.className).includes("modal-alert"),
  )[0];
  const claudeInput = collectNodes(projectForm, (n) => n.name === "claudeLimit")[0];
  const batchInput = collectNodes(projectForm, (n) => n.name === "batchLimit")[0];

  claudeInput.value = "-1";
  await h.api.submitMutation(projectForm, projectSubmit, "worker");
  expect(collectText(projectAlert)).toContain("Límites inválidos");
  expect(projectForm._modalMutation.isLocked()).toBeFalse();
  expect(projectSubmit.hidden).toBeFalse();
  expect(projectSubmit.disabled).toBeFalse();

  // Client normalizes "05" on blur and before submit, and retry succeeds without closing modal.
  claudeInput.value = "05";
  claudeInput.onblur();
  expect(claudeInput.value).toBe("5");
  batchInput.value = "05";
  fetchHandler = async () =>
    Response.json({
      result: "project",
      snapshot: { ...snap, csrf: "csrf-2" },
    });
  await h.api.submitMutation(projectForm, projectSubmit, "worker");
  expect(batchInput.value).toBe("5");
  expect(postedBodies[postedBodies.length - 1]?.get("claudeLimit")).toBe("5");
  expect(postedBodies[postedBodies.length - 1]?.get("batchLimit")).toBe("5");

  // 2. Límites globales: HTTP 400 keeps Guardar cambios visible & enabled and allows immediate resubmit.
  h.api.healthDetail({ tab: "limits" });
  const limitsPanel = collectNodes(detailContent, (n) => n.id === "service-panel-limits")[0];
  const limitsForm = collectNodes(limitsPanel, (n) => n.tagName === "FORM")[0];
  wireFormTree(limitsForm);
  const limitsSubmit = collectNodes(
    limitsForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const limitsAlert = collectNodes(limitsForm, (n) => n.getAttribute("role") === "alert")[0];
  const limitInput = collectNodes(limitsForm, (n) => n.name === "limit")[0];

  fetchHandler = async () =>
    Response.json(
      { result: "invalid", error: "Límites inválidos", snapshot: snap },
      { status: 400 },
    );
  limitInput.value = "-1";
  await h.api.submitMutation(limitsForm, limitsSubmit, "worker");
  expect(collectText(limitsAlert)).toContain("Límites inválidos");
  expect(limitsForm._modalMutation.isLocked()).toBeFalse();
  expect(limitsSubmit.hidden).toBeFalse();
  expect(limitsSubmit.disabled).toBeFalse();

  limitInput.value = "05";
  fetchHandler = async () =>
    Response.json({ result: "save", snapshot: { ...snap, csrf: "csrf-3" } });
  await h.api.submitMutation(limitsForm, limitsSubmit, "worker");
  expect(limitInput.value).toBe("5");
  expect(postedBodies[postedBodies.length - 1]?.get("limit")).toBe("5");

  // 3. Pausa: HTTP 400 keeps pause action buttons enabled and form unlocked.
  h.api.healthDetail({ tab: "pause" });
  const pausePanel = collectNodes(detailContent, (n) => n.id === "service-panel-pause")[0];
  const pauseForm = collectNodes(pausePanel, (n) => n.tagName === "FORM")[0];
  wireFormTree(pauseForm);
  const pauseSubmit = collectNodes(
    pauseForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const pauseAlert = collectNodes(pauseForm, (n) => n.getAttribute("role") === "alert")[0];
  fetchHandler = async () =>
    Response.json(
      { result: "invalid", error: "Límites inválidos", snapshot: snap },
      { status: 400 },
    );
  await h.api.submitMutation(pauseForm, pauseSubmit, "worker");
  expect(collectText(pauseAlert)).toContain("Límites inválidos");
  expect(pauseForm._modalMutation.isLocked()).toBeFalse();
  expect(pauseSubmit.disabled).toBeFalse();

  // 4. Proyectos: HTTP 409 locks submit with Actualizar panel, but tabs, project selector, and Selector de modelos stay clickable and reset locked state.
  h.api.healthDetail({ tab: "projects", repo });
  const pPanel409 = collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const pForm409 = collectNodes(pPanel409, (n) => n.tagName === "FORM")[0];
  wireFormTree(pForm409);
  const pSubmit409 = collectNodes(
    pForm409,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const repoSelect = collectNodes(pForm409, (n) => n.name === "repo")[0];
  const tabBtn = (id: string) =>
    collectNodes(detailContent, (n) => n.id === "service-tab-" + id)[0];

  // Trigger HTTP 409 stale lock.
  fetchHandler = async () =>
    Response.json({ result: "stale", snapshot: { ...snap, csrf: "csrf-409" } }, { status: 409 });
  await h.api.submitMutation(pForm409, pSubmit409, "worker");
  expect(pForm409._modalMutation.isLocked()).toBeTrue();
  expect(pSubmit409.hidden).toBeTrue();
  expect(pSubmit409.disabled).toBeTrue();

  // While busy, navigation must remain blocked.
  pForm409.dataset.busy = "1";
  tabBtn("status").click();
  expect(pPanel409.hidden).toBeFalse();
  delete pForm409.dataset.busy;

  // Switching to Estado tab works while locked and resets Proyectos locked state.
  tabBtn("status").click();
  expect(collectNodes(detailContent, (n) => n.id === "service-panel-status")[0].hidden).toBeFalse();
  expect(pForm409._modalMutation.isLocked()).toBeFalse();
  expect(pSubmit409.hidden).toBeFalse();
  expect(pSubmit409.disabled).toBeFalse();

  // Return to Proyectos, lock again with 409, then switch projects via repoSelect.onchange.
  tabBtn("projects").click();
  await h.api.submitMutation(pForm409, pSubmit409, "worker");
  expect(pForm409._modalMutation.isLocked()).toBeTrue();
  repoSelect.value = "spoty-stats";
  repoSelect.onchange();
  expect(repoSelect.value).toBe("spoty-stats");
  expect(pForm409._modalMutation.isLocked()).toBeFalse();
  expect(pSubmit409.hidden).toBeFalse();
  expect(pSubmit409.disabled).toBeFalse();

  // Switch back to repo (which has a selector), lock with 409, and click Selector de modelos.
  repoSelect.value = repo;
  repoSelect.onchange();
  await h.api.submitMutation(pForm409, pSubmit409, "worker");
  expect(pForm409._modalMutation.isLocked()).toBeTrue();
  const modelsBtn = collectNodes(
    pForm409,
    (n) => n.tagName === "BUTTON" && collectText(n).includes("Selector de modelos"),
  )[0];
  expect(modelsBtn).toBeDefined();
  modelsBtn.click();
  expect(pForm409._modalMutation.isLocked()).toBeFalse();
  expect(
    collectNodes(detailContent, (n) => String(n.className).includes("selector-panel")),
  ).toHaveLength(1);

  // 5. Proyectos: after HTTP 409 with unsaved edits, navigation prompts for confirmation;
  // cancelling preserves the edits and stale lock, and confirming releases the lock and navigates.
  h.api.healthDetail({ tab: "projects", repo });
  const pPanelDirty = collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const pFormDirty = collectNodes(pPanelDirty, (n) => n.tagName === "FORM")[0];
  wireFormTree(pFormDirty);
  const pSubmitDirty = collectNodes(
    pFormDirty,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const pEditorDirty = collectNodes(pFormDirty, (n) =>
    String(n.className).includes("project-editor"),
  )[0];
  const pRepoSelectDirty = collectNodes(pFormDirty, (n) => n.name === "repo")[0];
  const pConfirmDirty = collectNodes(pFormDirty, (n) =>
    String(n.className).includes("pause-confirm"),
  )[0];
  const cancelConfirmBtn = () =>
    collectNodes(
      pConfirmDirty,
      (n) => n.tagName === "BUTTON" && collectText(n) === "Seguir editando",
    )[0];
  const proceedConfirmBtn = () =>
    collectNodes(
      pConfirmDirty,
      (n) => n.tagName === "BUTTON" && collectText(n) === "Descartar cambios",
    )[0];

  const markDirtyAndLock409 = async (value: string) => {
    wireFormTree(pFormDirty);
    const input = collectNodes(pFormDirty, (n) => n.name === "claudeLimit")[0];
    input.value = value;
    pEditorDirty.oninput();
    fetchHandler = async () =>
      Response.json({ result: "stale", snapshot: { ...snap, csrf: "csrf-409" } }, { status: 409 });
    await h.api.submitMutation(pFormDirty, pSubmitDirty, "worker");
    expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
    return input;
  };

  // 5a. Tab switch after 409 with unsaved edits
  const dirtyClaude1 = await markDirtyAndLock409("12");
  tabBtn("status").click();
  expect(pConfirmDirty.hidden).toBeFalse();
  expect(pPanelDirty.hidden).toBeFalse();
  expect(collectNodes(detailContent, (n) => n.id === "service-panel-status")[0].hidden).toBeTrue();
  expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
  expect(dirtyClaude1.value).toBe("12");

  // Cancel keeps edits, stays on Proyectos, and keeps the 409 lock intact.
  cancelConfirmBtn().onclick();
  expect(pConfirmDirty.hidden).toBeTrue();
  expect(pPanelDirty.hidden).toBeFalse();
  expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
  expect(pSubmitDirty.hidden).toBeTrue();
  expect(dirtyClaude1.value).toBe("12");

  // Confirm discards edits, releases the lock, and switches to Estado.
  tabBtn("status").click();
  expect(pConfirmDirty.hidden).toBeFalse();
  proceedConfirmBtn().onclick();
  expect(pConfirmDirty.hidden).toBeTrue();
  expect(collectNodes(detailContent, (n) => n.id === "service-panel-status")[0].hidden).toBeFalse();
  expect(pFormDirty._modalMutation.isLocked()).toBeFalse();
  expect(pSubmitDirty.hidden).toBeFalse();
  expect(pSubmitDirty.disabled).toBeFalse();

  // 5b. Project selector switch after 409 with unsaved edits
  tabBtn("projects").click();
  const dirtyClaude2 = await markDirtyAndLock409("34");
  pRepoSelectDirty.value = "spoty-stats";
  pRepoSelectDirty.onchange();
  expect(pConfirmDirty.hidden).toBeFalse();
  expect(pRepoSelectDirty.value).toBe(repo);
  expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
  expect(dirtyClaude2.value).toBe("34");

  cancelConfirmBtn().onclick();
  expect(pConfirmDirty.hidden).toBeTrue();
  expect(pRepoSelectDirty.value).toBe(repo);
  expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
  expect(dirtyClaude2.value).toBe("34");

  pRepoSelectDirty.value = "spoty-stats";
  pRepoSelectDirty.onchange();
  proceedConfirmBtn().onclick();
  expect(pRepoSelectDirty.value).toBe("spoty-stats");
  expect(pFormDirty._modalMutation.isLocked()).toBeFalse();
  expect(pSubmitDirty.hidden).toBeFalse();
  expect(pSubmitDirty.disabled).toBeFalse();

  // 5c. Selector de modelos link after 409 with unsaved edits
  pRepoSelectDirty.value = repo;
  pRepoSelectDirty.onchange();
  const dirtyClaude3 = await markDirtyAndLock409("56");
  const dirtyModelsBtn = collectNodes(
    pFormDirty,
    (n) => n.tagName === "BUTTON" && collectText(n).includes("Selector de modelos"),
  )[0];
  expect(dirtyModelsBtn).toBeDefined();
  dirtyModelsBtn.click();
  expect(pConfirmDirty.hidden).toBeFalse();
  expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
  expect(dirtyClaude3.value).toBe("56");
  expect(
    collectNodes(detailContent, (n) => String(n.className).includes("selector-panel")),
  ).toHaveLength(0);

  cancelConfirmBtn().onclick();
  expect(pConfirmDirty.hidden).toBeTrue();
  expect(pFormDirty._modalMutation.isLocked()).toBeTrue();
  expect(dirtyClaude3.value).toBe("56");
  expect(
    collectNodes(detailContent, (n) => String(n.className).includes("selector-panel")),
  ).toHaveLength(0);

  dirtyModelsBtn.click();
  proceedConfirmBtn().onclick();
  expect(pFormDirty._modalMutation.isLocked()).toBeFalse();
  expect(
    collectNodes(detailContent, (n) => String(n.className).includes("selector-panel")),
  ).toHaveLength(1);

  // 6. Proyectos: resetting a stale 409 form rebuilds hidden revision and displayed project settings
  // from the returned snapshot so subsequent saves send the new revision and succeed.
  h.api.healthDetail({ tab: "projects", repo });
  const pPanelRebuild = collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const pFormRebuild = collectNodes(pPanelRebuild, (n) => n.tagName === "FORM")[0];
  const pSubmitRebuild = collectNodes(
    pFormRebuild,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const pEditorRebuild = collectNodes(pFormRebuild, (n) =>
    String(n.className).includes("project-editor"),
  )[0];
  const pConfirmRebuild = collectNodes(pFormRebuild, (n) =>
    String(n.className).includes("pause-confirm"),
  )[0];
  const pTabRebuild = (id: string) =>
    collectNodes(detailContent, (n) => n.id === "service-tab-" + id)[0];

  const baseRev = settings.quota.revision ?? 0;
  const freshRev1 = baseRev + 1;
  const freshProjectSettings1 = settings.projectSettings.map((entry) =>
    entry.repo === repo
      ? {
          ...entry,
          ci: "github" as const,
          routine: entry.routine ? { ...entry.routine, limit: 19 } : entry.routine,
        }
      : entry.repo === "spoty-stats"
        ? { ...entry, ci: "github" as const }
        : entry,
  );
  const freshSnap1 = sampleSnapshot({
    csrf: "csrf-rebuild-1",
    quota: {
      ...settings.quota,
      revision: freshRev1,
      caps: { ...settings.quota.caps, [repo]: 8 },
    },
    projectSettings: freshProjectSettings1,
    selectors: settings.selectors,
  });

  // Dirty the form, submit, and receive HTTP 409 with freshSnap1.
  wireFormTree(pFormRebuild);
  const rebuildClaudeBefore = collectNodes(pFormRebuild, (n) => n.name === "claudeLimit")[0];
  rebuildClaudeBefore.value = "77";
  pEditorRebuild.oninput();
  fetchHandler = async () =>
    Response.json({ result: "stale", snapshot: freshSnap1 }, { status: 409 });
  await h.api.submitMutation(pFormRebuild, pSubmitRebuild, "worker");
  expect(pFormRebuild._modalMutation.isLocked()).toBeTrue();

  // Switch tab to Estado, confirm discarding edits, and return to Proyectos.
  pTabRebuild("status").click();
  expect(pConfirmRebuild.hidden).toBeFalse();
  collectNodes(
    pConfirmRebuild,
    (n) => n.tagName === "BUTTON" && collectText(n) === "Descartar cambios",
  )[0].onclick();
  pTabRebuild("projects").click();

  // Controls must now reflect freshSnap1's revision and settings.
  const revInputAfterTab = collectNodes(pFormRebuild, (n) => n.name === "revision")[0];
  expect(String(revInputAfterTab.value)).toBe(String(freshRev1));
  const rebuildClaudeAfter = collectNodes(pFormRebuild, (n) => n.name === "claudeLimit")[0];
  const rebuildBatchAfter = collectNodes(pFormRebuild, (n) => n.name === "batchLimit")[0];
  const rebuildCiAfter = collectNodes(pFormRebuild, (n) => n.name === "ci")[0];
  expect(String(rebuildClaudeAfter.value)).toBe("19");
  expect(String(rebuildBatchAfter.value)).toBe("8");
  expect(rebuildCiAfter.value).toBe("github");
  expect(pSubmitRebuild.disabled).toBeFalse();

  // Submitting now sends freshRev1 and succeeds with HTTP 200.
  let submittedRev1 = "";
  fetchHandler = async (_url, init) => {
    submittedRev1 = new URLSearchParams(String(init?.body ?? "")).get("revision") ?? "";
    return Response.json({ result: "project", snapshot: freshSnap1 }, { status: 200 });
  };
  wireFormTree(pFormRebuild);
  await h.api.submitMutation(pFormRebuild, pSubmitRebuild, "worker");
  expect(submittedRev1).toBe(String(freshRev1));

  // Trigger another HTTP 409 with freshRev2 and switch to spoty-stats via repoSelect.
  const pPanelRebuild2 = collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const pFormRebuild2 = collectNodes(pPanelRebuild2, (n) => n.tagName === "FORM")[0];
  const pSubmitRebuild2 = collectNodes(
    pFormRebuild2,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  const pRepoSelectRebuild2 = collectNodes(pFormRebuild2, (n) => n.name === "repo")[0];
  const freshRev2 = baseRev + 2;
  const freshSnap2 = sampleSnapshot({
    csrf: "csrf-rebuild-2",
    quota: {
      ...settings.quota,
      revision: freshRev2,
      caps: { ...settings.quota.caps, [repo]: 8 },
    },
    projectSettings: freshProjectSettings1.map((entry) =>
      entry.repo === "spoty-stats" ? { ...entry, ci: "auto" as const } : entry,
    ),
    selectors: settings.selectors,
  });
  fetchHandler = async () =>
    Response.json({ result: "stale", snapshot: freshSnap2 }, { status: 409 });
  wireFormTree(pFormRebuild2);
  await h.api.submitMutation(pFormRebuild2, pSubmitRebuild2, "worker");
  expect(pFormRebuild2._modalMutation.isLocked()).toBeTrue();

  pRepoSelectRebuild2.value = "spoty-stats";
  pRepoSelectRebuild2.onchange();
  expect(pFormRebuild2._modalMutation.isLocked()).toBeFalse();
  const revInputAfterSwitch = collectNodes(pFormRebuild2, (n) => n.name === "revision")[0];
  const spotyCiAfterSwitch = collectNodes(pFormRebuild2, (n) => n.name === "ci")[0];
  expect(String(revInputAfterSwitch.value)).toBe(String(freshRev2));
  expect(spotyCiAfterSwitch.value).toBe("auto");

  let submittedRev2 = "";
  fetchHandler = async (_url, init) => {
    submittedRev2 = new URLSearchParams(String(init?.body ?? "")).get("revision") ?? "";
    return Response.json({ result: "project", snapshot: freshSnap2 }, { status: 200 });
  };
  wireFormTree(pFormRebuild2);
  await h.api.submitMutation(pFormRebuild2, pSubmitRebuild2, "worker");
  expect(submittedRev2).toBe(String(freshRev2));
});

test("HTTP 400 remains a stale conflict for non-Configuración mutations (recover, release, release-settings)", async () => {
  const snap = sampleSnapshot({
    csrf: "csrf-non-settings",
    repos: [repo],
    publish: [repo],
    stopped: [],
    releases: [
      {
        repo,
        version: "nightly-2026-12-27",
        state: "failed",
        start: Date.now() - 120_000,
        updated: Date.now() - 60_000,
        retryAt: null,
      },
    ],
    releaseSettings: {
      [repo]: {
        revision: 1,
        scheduled: false,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: null,
      },
    },
  });

  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    Response.json({ ok: false, error: "Error" }, { status: 400 });

  const h = createPanelHarness(snap, {
    fetchImpl: async (url: string, init?: RequestInit) => fetchHandler(url, init),
  });

  const detail = h.document.getElementById("detail");
  const detailContent = h.document.getElementById("detail-content");
  detail.contains = (node: any) => {
    let cur = node;
    while (cur) {
      if (cur === detail || cur === detailContent) return true;
      cur = cur._parent;
    }
    return false;
  };

  const wireForm = (form: any, action: string) => {
    form.setAttribute("action", action);
    form.isConnected = true;
    form.querySelectorAll = (sel: string) => {
      if (sel.includes('type="number"'))
        return collectNodes(form, (n) => n.tagName === "INPUT" && n.type === "number");
      if (sel.includes('name="csrf"'))
        return collectNodes(form, (n) => n.tagName === "INPUT" && n.name === "csrf");
      if (sel.includes('type="submit"'))
        return collectNodes(
          form,
          (n) => n.tagName === "BUTTON" && (!n.type || n.type === "submit"),
        );
      return [];
    };
  };

  const assertStale400 = (form: any, submitBtn: any, expectedMessage: string) => {
    const alert = collectNodes(form, (n) => String(n.className).includes("modal-alert"))[0];
    const refreshBtn = collectNodes(
      form,
      (n) => n.tagName === "BUTTON" && collectText(n).includes("Actualizar panel"),
    )[0];
    expect(collectText(alert)).toContain(expectedMessage);
    expect(form._modalMutation.isLocked()).toBeTrue();
    expect(submitBtn.hidden).toBeTrue();
    expect(submitBtn.disabled).toBeTrue();
    expect(refreshBtn).toBeDefined();
    expect(String(refreshBtn.className)).toContain("primary");
  };

  // 1. Batch recovery (kind === "recover"): HTTP 400 locks modal as stale conflict.
  const recoverForm = h.api.modalRetryForm({
    kind: "recover",
    fields: [["id", "held-400"]],
    label: "Reintentar lote",
    hint: "Verifica el lote antes de encolar.",
  });
  h.api.showDetail("Lote held-40", recoverForm);
  wireForm(recoverForm, "/dashboard/batch-recover");
  const recoverSubmit = collectNodes(
    recoverForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  fetchHandler = async () =>
    Response.json(
      { ok: false, result: "invalid-path", reason: "Ruta inválida", error: "Ruta inválida" },
      { status: 400 },
    );
  await h.api.submitMutation(recoverForm, recoverSubmit, "recover");
  assertStale400(recoverForm, recoverSubmit, "Ruta inválida");

  // 2. Release retry in detail modal (kind === "release"): HTTP 400 locks modal as stale conflict.
  const releaseRetryForm = h.api.modalRetryForm({
    kind: "release",
    fields: [
      ["repo", repo],
      ["confirm", repo],
      ["retry", "nightly-2026-12-27"],
    ],
    label: "Reintentar release",
    hint: "Reintenta la release fallida.",
  });
  h.api.showDetail("Release · " + repo, releaseRetryForm);
  wireForm(releaseRetryForm, "/dashboard/release");
  const releaseRetrySubmit = collectNodes(
    releaseRetryForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  fetchHandler = async () =>
    Response.json({ result: "invalid", error: "Proyecto no habilitado" }, { status: 400 });
  await h.api.submitMutation(releaseRetryForm, releaseRetrySubmit, "release");
  assertStale400(releaseRetryForm, releaseRetrySubmit, "Proyecto no habilitado");

  // 3. Release policy settings (kind === "release-settings"): HTTP 400 locks modal as stale conflict.
  h.api.editReleasePolicy(repo);
  const rsForm = collectNodes(detailContent, (n) => n.tagName === "FORM")[0];
  wireForm(rsForm, "/dashboard/release-settings");
  const rsSubmit = collectNodes(rsForm, (n) => n.tagName === "BUTTON" && n.type === "submit")[0];
  fetchHandler = async () =>
    Response.json(
      { result: "invalid", error: "Revisá los días, el horario y los límites." },
      { status: 400 },
    );
  await h.api.submitMutation(rsForm, rsSubmit, "release-settings");
  assertStale400(rsForm, rsSubmit, "Revisá los días, el horario y los límites.");

  // 4. Manual release modal (#modal, kind === "release"): HTTP 400 locks modal as stale conflict.
  const manualRelease = createReleaseModal409Harness(snap, async () =>
    Response.json({ result: "invalid", error: "Proyecto no habilitado" }, { status: 400 }),
  );
  manualRelease.getEl("new").onclick();
  await manualRelease.env.submitMutation(
    manualRelease.modalForm,
    manualRelease.modalSubmit,
    "release",
  );
  const manualAlert = manualRelease
    .walk(manualRelease.modalForm)
    .find((n) => n.getAttribute?.("role") === "alert");
  const manualRefresh = manualRelease
    .walk(manualRelease.modalForm)
    .find((n) => n.tagName === "BUTTON" && manualRelease.textOf(n).includes("Actualizar panel"));
  expect(manualRelease.textOf(manualAlert)).toContain("Proyecto no habilitado");
  expect(manualRelease.modalForm._modalMutation.isLocked()).toBeTrue();
  expect(manualRelease.modalSubmit.hidden).toBeTrue();
  expect(manualRelease.modalSubmit.disabled).toBeTrue();
  expect(manualRefresh).toBeDefined();
});

test("submitMutation limits pre-submit numeric normalization to Configuración (worker) forms and preserves original values for other operations", async () => {
  const { panel } = setup("42");
  const settings = panel.snapshot("csrf-norm-scope");
  const targetRepo = settings.projectSettings[0]?.repo ?? repo;
  const snap = sampleSnapshot({
    csrf: "csrf-norm-scope",
    repos: [targetRepo],
    publish: [targetRepo],
    quota: settings.quota,
    projectSettings: settings.projectSettings,
    selectors: settings.selectors,
    running: null,
    waiting: [],
    held: [
      {
        id: "held-norm",
        repo: targetRepo,
        prs: [1],
        items: [{ pr: 1, title: "Held PR", head: "sha-norm", state: "open" }],
        state: "hold",
        reason: "manual",
        started: Date.now() - 60_000,
        updated: Date.now() - 30_000,
      },
    ],
    stopped: [],
    releases: [
      {
        repo: targetRepo,
        version: "nightly-2026-12-27",
        state: "failed",
        start: Date.now() - 120_000,
        updated: Date.now() - 60_000,
        retryAt: null,
      },
    ],
    releaseSettings: {
      [targetRepo]: {
        revision: 1,
        scheduled: false,
        days: [1, 2, 3, 4, 5],
        time: "23:00",
        timeoutMinutes: 60,
        retries: 2,
        retryMinutes: 5,
        nextAt: null,
      },
    },
  });

  const sentBodies: { url: string; params: URLSearchParams }[] = [];
  const h = createPanelHarness(snap, {
    fetchImpl: async (url: string, init?: RequestInit) => {
      sentBodies.push({ url, params: new URLSearchParams(String(init?.body ?? "")) });
      return Response.json({ ok: true, data: snap }, { status: 200 });
    },
  });

  const detail = h.document.getElementById("detail");
  const detailContent = h.document.getElementById("detail-content");
  detail.contains = (node: any) => {
    let cur = node;
    while (cur) {
      if (cur === detail || cur === detailContent) return true;
      cur = cur._parent;
    }
    return false;
  };

  const wireForm = (form: any, action: string) => {
    form.setAttribute("action", action);
    form.isConnected = true;
    form.querySelectorAll = (sel: string) => {
      if (sel.includes('type="number"'))
        return collectNodes(form, (n) => n.tagName === "INPUT" && n.type === "number");
      if (sel.includes('name="csrf"'))
        return collectNodes(form, (n) => n.tagName === "INPUT" && n.name === "csrf");
      if (sel.includes('type="submit"'))
        return collectNodes(
          form,
          (n) => n.tagName === "BUTTON" && (!n.type || n.type === "submit"),
        );
      return [];
    };
  };

  // 1. Release settings (kind === "release-settings"): original values are preserved.
  h.api.editReleasePolicy(targetRepo);
  const rsForm = collectNodes(detailContent, (n) => n.tagName === "FORM")[0];
  wireForm(rsForm, "/dashboard/release-settings");
  const timeoutInput = collectNodes(
    rsForm,
    (n) => n.tagName === "INPUT" && n.name === "timeoutMinutes",
  )[0];
  const retriesInput = collectNodes(
    rsForm,
    (n) => n.tagName === "INPUT" && n.name === "retries",
  )[0];
  const retryMinutesInput = collectNodes(
    rsForm,
    (n) => n.tagName === "INPUT" && n.name === "retryMinutes",
  )[0];
  timeoutInput.value = "060";
  retriesInput.value = "02";
  retryMinutesInput.value = "05";
  const rsSubmit = collectNodes(rsForm, (n) => n.tagName === "BUTTON" && n.type === "submit")[0];
  await h.api.submitMutation(rsForm, rsSubmit, "release-settings");
  expect(timeoutInput.value).toBe("060");
  expect(retriesInput.value).toBe("02");
  expect(retryMinutesInput.value).toBe("05");
  expect(sentBodies[0]?.params.get("timeoutMinutes")).toBe("060");
  expect(sentBodies[0]?.params.get("retries")).toBe("02");
  expect(sentBodies[0]?.params.get("retryMinutes")).toBe("05");

  // 2. Batch recovery (kind === "recover"): original values are preserved.
  const recoverForm = h.api.modalRetryForm({
    kind: "recover",
    fields: [["id", "held-norm"]],
    label: "Reintentar lote",
    hint: "Verifica el lote antes de encolar.",
  });
  const recoverNumber = Object.assign(h.document.createElement("input"), {
    type: "number",
    name: "attempt",
    value: "03",
  });
  recoverForm.append(recoverNumber);
  h.api.showDetail("Lote held-norm", recoverForm);
  wireForm(recoverForm, "/dashboard/batch-recover");
  const recoverSubmit = collectNodes(
    recoverForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  await h.api.submitMutation(recoverForm, recoverSubmit, "recover");
  expect(recoverNumber.value).toBe("03");
  expect(sentBodies[1]?.params.get("attempt")).toBe("03");

  // 3. Release retry (kind === "release"): original values are preserved.
  const releaseForm = h.api.modalRetryForm({
    kind: "release",
    fields: [
      ["repo", targetRepo],
      ["confirm", targetRepo],
      ["retry", "nightly-2026-12-27"],
    ],
    label: "Reintentar release",
    hint: "Reintenta la release fallida.",
  });
  const releaseNumber = Object.assign(h.document.createElement("input"), {
    type: "number",
    name: "window",
    value: "04",
  });
  releaseForm.append(releaseNumber);
  h.api.showDetail("Release · " + targetRepo, releaseForm);
  wireForm(releaseForm, "/dashboard/release");
  const releaseSubmit = collectNodes(
    releaseForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  await h.api.submitMutation(releaseForm, releaseSubmit, "release");
  expect(releaseNumber.value).toBe("04");
  expect(sentBodies[2]?.params.get("window")).toBe("04");

  // 4. Configuración (kind === "worker"): leading-zero numeric inputs are normalized before submit.
  h.api.healthDetail({ tab: "projects", repo: targetRepo });
  const projectPanel = collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const workerForm = collectNodes(projectPanel, (n) => n.tagName === "FORM")[0];
  wireForm(workerForm, "/dashboard/worker");
  const workerLimit = collectNodes(
    workerForm,
    (n) => n.tagName === "INPUT" && n.type === "number" && n.name === "batchLimit",
  )[0];
  workerLimit.value = "05";
  const workerSubmit = collectNodes(
    workerForm,
    (n) => n.tagName === "BUTTON" && n.type === "submit",
  )[0];
  await h.api.submitMutation(workerForm, workerSubmit, "worker");
  expect(workerLimit.value).toBe("5");
  expect(sentBodies[3]?.params.get("batchLimit")).toBe("5");
});

test("Loops taskDetail renders Stitch outcome callout for FAILED and PR-less COMPLETED tasks, omits empty outcomes, and keeps plain-text safety", async () => {
  const now = Date.now();
  const failedOutcome =
    "Build failed on step 3:\n<script>alert('xss')</script> & <b>details</b> " + "x".repeat(940);
  const completedOutcome =
    "Se revisó el repositorio y el cambio ya estaba cubierto.\nNo hizo falta abrir un pull request.";
  const board = {
    configured: true,
    synced: now,
    error: null,
    limit: 5,
    used: 0,
    left: 5,
    csrf: "csrf-outcome-1",
    projects: [
      {
        repo,
        workspace: "workspaces/w1",
        goals: [{ id: "g1", title: "Calidad", health: 2 }],
        solutions: [],
        tasks: [
          {
            id: "t-failed-outcome",
            state: "FAILED",
            title: "Fallida con motivo",
            problem: "Error al ejecutar tests",
            goals: ["g1"],
            insights: ["i-failed"],
            updated: now - 1000,
            archiveKey: "arch-failed",
            archived: false,
            outcome: failedOutcome,
          },
          {
            id: "t-completed-no-pr",
            state: "COMPLETED",
            title: "Completada sin PR",
            problem: "Auditoría sin cambios",
            goals: ["g1"],
            insights: ["i-completed"],
            updated: now - 2000,
            archiveKey: "arch-completed",
            archived: false,
            outcome: completedOutcome,
          },
          {
            id: "t-no-outcome",
            state: "FAILED",
            title: "Fallida sin resumen",
            problem: "Fallo silencioso",
            goals: ["g1"],
            insights: ["i-empty"],
            updated: now - 3000,
            archiveKey: "arch-empty",
            archived: false,
          },
          {
            id: "t-blank-outcome",
            state: "REFUSED",
            title: "Rechazada con espacios",
            problem: "Pedido rechazado",
            goals: ["g1"],
            insights: ["i-blank"],
            updated: now - 4000,
            outcome: "   \n\t  ",
          },
        ],
        dismissals: [],
        counts: { pending: 0, active: 0, review: 0, history: 4 },
      },
    ],
  };
  const h = createPanelHarness(sampleSnapshot({ loopRepos: [repo] }), {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) => {
      if (url === "/dashboard/loops") return Response.json(board);
      return Response.json(sampleSnapshot({ loopRepos: [repo] }));
    },
  });
  await h.api.refresh();

  // Switch to Historial tab (index 3) and inspect all 4 tasks.
  h.elements.get("loop-tabs").children[3].click();
  const rows = h.elements.get("loop-list").children;
  expect(rows).toHaveLength(4);

  const openRow = (index: number) => {
    const titleBtn = collectNodes(rows[index], (n) => n.className === "loop-name")[0];
    expect(titleBtn).toBeDefined();
    titleBtn.onclick();
    return h.elements.get("detail-content");
  };

  // 1. FAILED task with outcome: error tone, "Motivo del fallo", literal plain text (no HTML parsing),
  //    placed below metadata <dl> and above archive + Stitch link.
  const failedDetail = openRow(0);
  const failedBody = failedDetail.children[0];
  const failedOutcomeSection = collectNodes(failedDetail, (n) =>
    n.className?.includes("loop-task-outcome"),
  )[0];
  expect(failedOutcomeSection).toBeDefined();
  expect(failedOutcomeSection.tagName).toBe("SECTION");
  expect(failedOutcomeSection.className).toContain("loop-task-outcome-error");
  const failedTitle = collectNodes(failedOutcomeSection, (n) =>
    n.className?.includes("loop-task-outcome-title"),
  )[0];
  const failedText = collectNodes(failedOutcomeSection, (n) =>
    n.className?.includes("loop-task-outcome-text"),
  )[0];
  expect(collectText(failedTitle)).toBe("Motivo del fallo");
  expect(failedText.children).toEqual([failedOutcome]);
  expect(collectNodes(failedText, (n) => n.tagName === "SCRIPT" || n.tagName === "B")).toHaveLength(
    0,
  );
  const dlIdx = failedBody.children.findIndex((c: any) => c.tagName === "DL");
  const outcomeIdx = failedBody.children.indexOf(failedOutcomeSection);
  const archiveIdx = failedBody.children.findIndex(
    (c: any) => c.tagName === "BUTTON" && collectText(c) === "Archivar tarea",
  );
  const stitchIdx = failedBody.children.findIndex(
    (c: any) => c.tagName === "A" && collectText(c).includes("Ver sugerencia en Stitch"),
  );
  expect(dlIdx).toBeGreaterThanOrEqual(0);
  expect(outcomeIdx).toBeGreaterThan(dlIdx);
  expect(archiveIdx).toBeGreaterThan(outcomeIdx);
  expect(stitchIdx).toBeGreaterThan(archiveIdx);

  // 2. COMPLETED task without PR and with outcome: neutral tone, "Resumen de Stitch", exact text.
  const completedDetail = openRow(1);
  expect(collectText(completedDetail)).toContain("Sin PR asociado");
  const completedOutcomeSection = collectNodes(completedDetail, (n) =>
    n.className?.includes("loop-task-outcome"),
  )[0];
  expect(completedOutcomeSection).toBeDefined();
  expect(completedOutcomeSection.className).toBe("loop-task-outcome");
  expect(
    collectText(
      collectNodes(completedOutcomeSection, (n) =>
        n.className?.includes("loop-task-outcome-title"),
      )[0],
    ),
  ).toBe("Resumen de Stitch");
  expect(
    collectNodes(completedOutcomeSection, (n) => n.className?.includes("loop-task-outcome-text"))[0]
      .children,
  ).toEqual([completedOutcome]);

  // 3. FAILED task without outcome: omits empty outcome container, preserves archive & Stitch link.
  const emptyDetail = openRow(2);
  expect(collectNodes(emptyDetail, (n) => n.className?.includes("loop-task-outcome"))).toHaveLength(
    0,
  );
  expect(collectText(emptyDetail)).toContain("Archivar tarea");
  expect(collectText(emptyDetail)).toContain("Ver sugerencia en Stitch");

  // 4. REFUSED task with whitespace-only outcome: omits outcome container and preserves static note.
  const blankDetail = openRow(3);
  expect(collectNodes(blankDetail, (n) => n.className?.includes("loop-task-outcome"))).toHaveLength(
    0,
  );
  expect(collectText(blankDetail)).toContain(
    "Stitch rechazó el pedido. Revisá el acceso y el cupo en Stitch.",
  );
});

test("loops UI renders two-row grid sidebar headers with single-line truncated repo names", async () => {
  const repoB = "asaichi-coffee";
  const snapshot = sampleSnapshot({ loopRepos: [repo, repoB] });
  const board = {
    active: 0,
    limit: 5,
    revision: 0,
    automation: {
      [repo]: { enabled: true, astra: true },
      [repoB]: { enabled: true, astra: true },
    },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        at: Date.now(),
        githubAt: Date.now(),
        githubStale: false,
        goals: [
          {
            id: "g-blk",
            title: "Lectura",
            health: 1,
            blocked: true,
          },
        ],
        solutions: [],
        tasks: [],
      },
      {
        repo: repoB,
        paused: false,
        ready: true,
        at: Date.now(),
        githubAt: Date.now(),
        githubStale: false,
        goals: [
          {
            id: "g-ok",
            title: "Checkout",
            health: 3,
          },
        ],
        solutions: [],
        tasks: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url) =>
      url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot),
  });
  await h.api.refresh();

  const groups = h.elements
    .get("loop-groups")
    .children.filter((c: { tagName?: string }) => c.tagName === "DETAILS");
  expect(groups).toHaveLength(2);

  // Project with blocked goal: summary drops "flex" class, sets .loop-group-name + title, preserves child order
  const blockedSummary = groups[0].children[0];
  expect(blockedSummary.tagName).toBe("SUMMARY");
  expect(blockedSummary.className).not.toContain("flex");
  expect(blockedSummary.children).toHaveLength(5);
  expect(blockedSummary.children[0].className).toContain("project-icon");
  expect(blockedSummary.children[1].className).toBe("loop-group-name");
  expect(blockedSummary.children[1].title).toBe(repo);
  expect(blockedSummary.children[1].children).toEqual([repo]);
  expect(blockedSummary.children[2].className).toBe("loop-group-blocked");
  expect(blockedSummary.children[3].className).toBe("loop-group-count");
  expect(blockedSummary.children[4].getAttribute("class")).toContain("icon");

  // Project without blocked goals: 4 children in exact order
  const cleanSummary = groups[1].children[0];
  expect(cleanSummary.className).not.toContain("flex");
  expect(cleanSummary.children).toHaveLength(4);
  expect(cleanSummary.children[0].className).toContain("project-icon");
  expect(cleanSummary.children[1].className).toBe("loop-group-name");
  expect(cleanSummary.children[1].title).toBe(repoB);
  expect(cleanSummary.children[1].children).toEqual([repoB]);
  expect(cleanSummary.children[2].className).toBe("loop-group-count");
  expect(cleanSummary.children[3].getAttribute("class")).toContain("icon");

  // CSS rules enforce two-row grid, single-line ellipsis on .loop-group-name, and hide blocked badge when open
  const css = await Bun.file(new URL("./ui/loops.css", import.meta.url)).text();
  const summaryRule = css.match(/\.loop-group summary\s*\{([^}]*)\}/s)?.[1] ?? "";
  expect(summaryRule).toContain("display: grid;");
  expect(summaryRule).toContain("grid-template-columns: auto minmax(0, 1fr) auto auto;");
  expect(summaryRule).toContain("column-gap: 8px;");
  expect(summaryRule).toContain("row-gap: 4px;");
  expect(summaryRule).not.toContain("overflow-wrap: anywhere");

  const nameRule = css.match(/\.loop-group-name\s*\{([^}]*)\}/s)?.[1] ?? "";
  expect(nameRule).toContain("min-width: 0;");
  expect(nameRule).toContain("white-space: nowrap;");
  expect(nameRule).toContain("overflow: hidden;");
  expect(nameRule).toContain("text-overflow: ellipsis;");

  const blockedRule = css.match(/\}\n\.loop-group-blocked\s*\{([^}]*)\}/s)?.[1] ?? "";
  expect(blockedRule).toContain("grid-column: 2 / -1;");
  expect(blockedRule).toContain("grid-row: 2;");
  expect(blockedRule).toContain("justify-self: start;");
  expect(blockedRule).not.toContain("margin-left: auto");

  expect(css).toMatch(/\.loop-group\[open\]\s+\.loop-group-blocked\s*\{[^}]*display:\s*none;/s);
});

test("configuration modal syncs #detail-title across tabs, shows affected count on bulk submit, and spaces Claude limit field", async () => {
  const { panel } = setup("42", {
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_one",
    NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "test",
    BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_two",
    BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "test",
  });
  const stopped = () => false;
  panel.loops = new Loops(
    panel.worker.q.db,
    [repo, "bookmark-save", ownRepo],
    new StitchLoops("test", () => "", stopped),
    stopped,
    panel.metrics,
  );
  panel.loops.wake = () => {};
  // Set repo reviewer to codex while bookmark-save keeps default claude so partial vs full bulk counts differ.
  expect(
    panel.changeWorker(
      new URLSearchParams({
        action: "project",
        revision: "0",
        repo,
        ci: "auto",
        reviewer: "codex",
        batchLimit: "",
        claudeLimit: "",
      }),
    ),
  ).toBe("project");

  const snapshot = panel.snapshot("test");
  const h = createPanelHarness(
    sampleSnapshot({
      quota: snapshot.quota,
      projectSettings: snapshot.projectSettings,
      loopRepos: snapshot.loopRepos,
    }),
  );

  // Mount real .dialog-header with #detail-title outside #detail-content.
  const detailDialog = h.document.getElementById("detail");
  const detailHeader = h.document.createElement("div");
  detailHeader.className = "dialog-header";
  const detailTitle = h.document.getElementById("detail-title");
  detailTitle.tagName = "H2";
  detailTitle.tabIndex = -1;
  const detailContent = h.document.getElementById("detail-content");
  detailHeader.append(detailTitle);
  detailTitle.parentNode = detailHeader;
  detailDialog.append(detailHeader, detailContent);
  detailHeader.parentNode = detailDialog;
  detailContent.parentNode = detailDialog;

  // Open configuration modal on Proyectos tab.
  h.elements.get("loop-settings").click();
  expect(detailTitle.textContent).toBe("Configuración");

  const tabButton = (id: string) =>
    collectNodes(detailContent, (n) => n.id === `service-tab-${id}`)[0];
  const projectPanel = () =>
    collectNodes(detailContent, (n) => n.id === "service-panel-projects")[0];
  const saveButton = () =>
    collectNodes(
      projectPanel(),
      (n) => n.tagName === "BUTTON" && n.type === "submit" && n.name === "action",
    )[0];
  const picker = (name: string) => collectNodes(projectPanel(), (n) => n.name === name)[0];
  const shortcut = (label: string) =>
    collectNodes(projectPanel(), (n) => n.tagName === "BUTTON" && collectText(n) === label)[0];

  // 1. #detail-title updates across Proyectos, Estado, Límites globales, and Pausa tabs.
  tabButton("status").click();
  expect(detailTitle.textContent).toBe("Estado del servicio");
  tabButton("limits").click();
  expect(detailTitle.textContent).toBe("Estado del servicio");
  tabButton("pause").click();
  expect(detailTitle.textContent).toBe("Estado del servicio");
  tabButton("projects").click();
  expect(detailTitle.textContent).toBe("Configuración");

  // 2. Bulk submit button reflects affected project count while preserving targets.
  const expectedTargets = `bookmark-save,${repo}`;
  expect(picker("repo").value).toBe("*");
  expect(picker("targets").value).toBe(expectedTargets);
  expect(saveButton().disabled).toBeTrue();
  expect(saveButton().textContent).toBe("Sin cambios");

  // Partial change: setting reviewer=codex only changes bookmark-save (1 project).
  picker("reviewer").value = "codex";
  picker("reviewer").onchange();
  expect(saveButton().disabled).toBeFalse();
  expect(saveButton().textContent).toBe("Aplicar a 1 proyecto");
  expect(picker("targets").value).toBe(expectedTargets);

  // Full change: setting selection=codex changes both eligible projects (2 proyectos).
  picker("selection").value = "codex";
  picker("selection").onchange();
  expect(saveButton().disabled).toBeFalse();
  expect(saveButton().textContent).toBe("Aplicar a 2 proyectos");

  // Chosen values matching current state revert to disabled "Sin cambios".
  picker("reviewer").value = "keep";
  picker("reviewer").onchange();
  picker("selection").value = "claude";
  picker("selection").onchange();
  expect(saveButton().disabled).toBeTrue();
  expect(saveButton().textContent).toBe("Sin cambios");

  // Shortcuts update affected count accurately and mark the form dirty.
  shortcut("Todo con Codex").click();
  expect(saveButton().disabled).toBeFalse();
  expect(saveButton().textContent).toBe("Aplicar a 2 proyectos");

  shortcut("Todo con Claude").click();
  expect(saveButton().disabled).toBeFalse();
  expect(saveButton().textContent).toBe("Aplicar a 1 proyecto");
  expect(picker("targets").value).toBe(expectedTargets);

  // 3. Leaving Proyectos with unsaved edits keeps #detail-title as "Configuración" until discard is confirmed.
  tabButton("status").click();
  expect(detailTitle.textContent).toBe("Configuración");
  const keepEditing = collectNodes(
    projectPanel(),
    (n) => n.tagName === "BUTTON" && collectText(n) === "Seguir editando",
  )[0];
  expect(keepEditing).toBeDefined();
  keepEditing.click();
  expect(detailTitle.textContent).toBe("Configuración");

  tabButton("status").click();
  expect(detailTitle.textContent).toBe("Configuración");
  const discard = collectNodes(
    projectPanel(),
    (n) => n.tagName === "BUTTON" && collectText(n) === "Descartar cambios",
  )[0];
  expect(discard).toBeDefined();
  discard.click();
  expect(detailTitle.textContent).toBe("Estado del servicio");

  // 4. panel.css spaces .project-field after .settings-note inside .project-section.
  const panelCss = await Bun.file(new URL("./ui/panel.css", import.meta.url)).text();
  expect(panelCss).toMatch(
    /\.project-section\s+\.settings-note\s*\+\s*\.project-field\s*\{[^}]*margin-top:\s*16px;/s,
  );
});

function createReleaseModal409Harness(
  initialData: ReturnType<typeof sampleSnapshot>,
  fetchImpl: (url: string, opts?: any) => Promise<Response>,
) {
  const walk = (root: any, out: any[] = []): any[] => {
    if (!root || typeof root !== "object") return out;
    out.push(root);
    for (const c of root.children ?? []) walk(c, out);
    return out;
  };
  const textOf = (root: any): string =>
    typeof root === "string"
      ? root
      : root && typeof root === "object"
        ? (root.textContent || "") + (root.children ?? []).map(textOf).join("")
        : "";
  const makeElement = (id = "", tag = "div") => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, { fn: () => void; once?: boolean }[]>();
    const classes = new Set<string>();
    const node: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      type: "",
      name: "",
      value: "",
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      dataset: {} as Record<string, string>,
      children: [] as any[],
      parentElement: { hidden: false },
      parentNode: null as any,
      classList: {
        add: (...names: string[]) => {
          for (const n of names) classes.add(n);
          node.className = [...classes].join(" ");
        },
        remove: (...names: string[]) => {
          for (const n of names) classes.delete(n);
          node.className = [...classes].join(" ");
        },
        toggle: (n: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(n) : Boolean(force);
          if (on) classes.add(n);
          else classes.delete(n);
          node.className = [...classes].join(" ");
          return on;
        },
        contains: (n: string) => classes.has(n),
      },
      get firstElementChild() {
        if (this.children[0]) return this.children[0];
        if (!this._first) this._first = makeElement("", "span");
        return this._first;
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (typeof n === "string") {
            this.textContent += n;
          } else if (n && typeof n === "object") {
            n.parentNode = this;
            n._parent = this;
            this.children.push(n);
          }
        }
      },
      insertBefore(n: any, ref: any) {
        if (n && typeof n === "object") {
          n.parentNode = this;
          n._parent = this;
        }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, n);
        else this.children.push(n);
        return n;
      },
      replaceChildren(...nodes: any[]) {
        for (const c of this.children) {
          if (c && typeof c === "object") {
            c.parentNode = null;
            c._parent = null;
          }
        }
        this.children = [];
        this.textContent = "";
        this.append(...nodes);
      },
      replaceWith(replacement: any) {
        const parent = this.parentNode;
        if (!parent) return;
        const idx = parent.children.indexOf(this);
        if (idx >= 0) {
          this.parentNode = null;
          this._parent = null;
          if (replacement && typeof replacement === "object") {
            replacement.parentNode = parent;
            replacement._parent = parent;
          }
          parent.children.splice(idx, 1, replacement);
        }
      },
      remove() {
        const parent = this.parentNode;
        if (!parent) return;
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1);
        this.parentNode = null;
        this._parent = null;
      },
      contains(target: any) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur._parent ?? null;
        }
        return false;
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      addEventListener(event: string, fn: () => void, opts?: { once?: boolean }) {
        const list = listeners.get(event) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(event, list);
      },
      dispatchEvent(event: string) {
        const list = listeners.get(event) ?? [];
        listeners.set(
          event,
          list.filter((entry) => !entry.once),
        );
        for (const entry of list) entry.fn();
      },
      showModal() {
        this.open = true;
      },
      close() {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent("close");
      },
      focus() {},
      closest() {
        return null;
      },
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        const all = walk(this);
        if (
          sel === 'button[type="submit"]' ||
          sel === 'button[type="submit"], button:not([type])'
        ) {
          return all.filter((n) => n.tagName === "BUTTON" && (!n.type || n.type === "submit"));
        }
        if (sel === 'input[name="csrf"]') {
          return all.filter((n) => n.tagName === "INPUT" && n.name === "csrf");
        }
        if (sel === "dialog[open]") {
          return all.filter((n) => n.tagName === "DIALOG" && n.open);
        }
        if (sel === "form") {
          return all.filter((n) => n.tagName === "FORM");
        }
        if (sel.startsWith("#")) {
          const targetId = sel.slice(1);
          return all.filter((n) => n.id === targetId);
        }
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return all.filter((n) => String(n.className).split(/\s+/).includes(cls));
        }
        return [];
      },
    };
    return node;
  };

  const elements = new Map<string, any>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const tag = id === "detail" || id === "modal" || id === "help" ? "dialog" : "div";
      elements.set(id, makeElement(id, tag));
    }
    return elements.get(id);
  };

  const modalDialog = getEl("modal");
  const modalForm = makeElement("", "form");
  modalForm.setAttribute("action", "/dashboard/release");

  // Browser-faithful HTMLSelectElement mock for #target.
  const modalTarget = getEl("target");
  modalTarget.tagName = "SELECT";
  modalTarget.name = "repo";
  let selectedTarget = "";
  Object.defineProperty(modalTarget, "options", {
    get() {
      return this.children;
    },
  });
  Object.defineProperty(modalTarget, "value", {
    get() {
      return selectedTarget;
    },
    set(next: string) {
      const match = this.children.find((opt: any) => opt?.value === next);
      selectedTarget = match ? next : "";
    },
  });
  const baseReplaceChildren = modalTarget.replaceChildren.bind(modalTarget);
  modalTarget.replaceChildren = (...nodes: any[]) => {
    baseReplaceChildren(...nodes);
    selectedTarget = modalTarget.children[0]?.value ?? "";
  };

  const modalConfirm = getEl("confirmRepo");
  modalConfirm.tagName = "INPUT";
  modalConfirm.name = "confirm";
  const modalCsrf = makeElement("", "input");
  modalCsrf.name = "csrf";
  modalCsrf.value = initialData.csrf;
  const modalWarning = getEl("warning");
  const modalCancel = getEl("cancel");
  modalCancel.tagName = "BUTTON";
  modalCancel.type = "button";
  modalCancel.textContent = "Cancelar";
  const modalSubmit = getEl("submit");
  modalSubmit.tagName = "BUTTON";
  modalSubmit.type = "submit";
  modalSubmit.textContent = "Encolar release";
  const modalActions = makeElement("", "div");
  modalActions.className = "dialog-actions flex";
  modalActions.append(modalCancel, modalSubmit);
  modalForm.append(modalTarget, modalConfirm, modalCsrf, modalWarning, modalActions);
  modalDialog.append(modalForm);

  const noticeEl = getEl("notice");
  noticeEl.hidden = true;
  const dismissBtn = makeElement("", "button");
  dismissBtn.className = "dismiss";
  noticeEl.append(dismissBtn);

  const doc: any = {
    hidden: false,
    activeElement: null,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeElement("", tag),
    createElementNS: (_ns: string, tag: string) => makeElement("", tag),
    addEventListener() {},
    querySelector: (sel: string) => {
      if (sel === "dialog[open]") {
        return modalDialog.open ? modalDialog : null;
      }
      return null;
    },
    querySelectorAll: (sel: string) => {
      if (sel === "dialog") return [modalDialog];
      if (sel === 'input[name="csrf"]') return [modalCsrf];
      return [];
    },
  };

  class FakeOption {
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  class FakeFormData {
    private entries: [string, string][];
    constructor(form: any) {
      const out: [string, string][] = [];
      for (const n of walk(form)) {
        if ((n.tagName === "INPUT" || n.tagName === "SELECT") && n.name && !n.disabled) {
          out.push([n.name, String(n.value ?? "")]);
        }
      }
      this.entries = out;
    }
    [Symbol.iterator]() {
      return this.entries[Symbol.iterator]();
    }
  }

  const locationObj = {
    hash: "#releases",
    search: "",
    replace() {},
    reload() {},
  };

  const panelSource = uiText("panel.js");
  const loopPanelStub = {
    invalidate() {},
    display() {},
    sync: async () => {},
  };
  const run = new Function(
    "data",
    "document",
    "window",
    "location",
    "history",
    "fetch",
    "FormData",
    "Option",
    "CSS",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "createLoopPanel",
    "createSelector",
    "createProcessingDialog",
    "createResolutionDialog",
    "createConflictsDialog",
    "createUnblockDialog",
    "buildBatchMap",
    panelSource + "\nreturn { submitMutation, openReleaseModal };",
  );

  const env = run(
    structuredClone(initialData),
    doc,
    { onhashchange: null, scrollTo() {}, addEventListener() {} },
    locationObj,
    { replaceState() {} },
    fetchImpl,
    FakeFormData,
    FakeOption,
    { escape: (v: string) => v },
    () => 1,
    () => {},
    () => 1,
    () => {},
    () => loopPanelStub,
    () => ({}),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({ open() {} }),
    () => ({}),
  );

  return {
    env,
    getEl,
    walk,
    textOf,
    modalDialog,
    modalForm,
    modalTarget,
    modalConfirm,
    modalWarning,
    modalCancel,
    modalSubmit,
  };
}

test("manual release 409 with fresh snapshot keeps #target enabled, guards empty #warning, and recovers on project change", async () => {
  const initial = sampleSnapshot({
    repos: [repo, "asaichi-coffee", "spoty-stats"],
    publish: [repo, "asaichi-coffee", "spoty-stats"],
    stopped: [],
  });
  const freshAfterPause = sampleSnapshot({
    repos: [repo, "asaichi-coffee", "spoty-stats"],
    publish: [repo, "asaichi-coffee", "spoty-stats"],
    stopped: [repo],
    csrf: initial.csrf,
  });

  const h = createReleaseModal409Harness(initial, async () =>
    Response.json(
      {
        result: "blocked",
        error: "El proyecto está en pausa. Reanudalo para crear una release.",
        snapshot: freshAfterPause,
      },
      { status: 409 },
    ),
  );

  h.getEl("new").onclick();
  expect(h.modalDialog.open).toBeTrue();
  expect(h.modalTarget.value).toBe(repo);
  expect(h.modalWarning.textContent).toBe("Publicar en producción · " + repo);
  expect(h.modalSubmit.disabled).toBeFalse();

  await h.env.submitMutation(h.modalForm, h.modalSubmit, "release");

  const modalAlert = h.walk(h.modalForm).find((n) => n.getAttribute?.("role") === "alert");
  expect(h.textOf(modalAlert)).toContain("El proyecto está en pausa");
  expect(h.modalTarget.disabled).toBeFalse();
  expect(h.modalTarget.value).toBe("");
  expect(h.modalConfirm.value).toBe("");
  expect(h.modalWarning.textContent).toBe("Elegí un proyecto habilitado para crear una release.");
  expect(h.modalWarning.textContent).not.toContain("Publicar en producción · ");
  expect(h.modalSubmit.hidden).toBeTrue();
  expect(h.modalSubmit.disabled).toBeTrue();

  // Picking another publishable project restores idle state and re-enables submit.
  h.modalTarget.value = "asaichi-coffee";
  h.modalTarget.onchange();
  expect(h.modalTarget.disabled).toBeFalse();
  expect(h.modalConfirm.value).toBe("asaichi-coffee");
  expect(h.modalWarning.textContent).toBe("Publicar en producción · asaichi-coffee");
  expect(h.modalSubmit.hidden).toBeFalse();
  expect(h.modalSubmit.disabled).toBeFalse();
  expect(h.textOf(modalAlert)).toBe("");
  expect(h.modalCancel.textContent).toBe("Cancelar");
});

test("manual release 409 without snapshot or with zero publishable projects keeps #target disabled", async () => {
  const initial = sampleSnapshot({
    repos: [repo, "asaichi-coffee"],
    publish: [repo, "asaichi-coffee"],
    stopped: [],
  });

  // 1. HTTP 409 without a fresh snapshot keeps #target disabled.
  const noSnap = createReleaseModal409Harness(initial, async () =>
    Response.json(
      {
        result: "blocked",
        error: "El proyecto está en pausa. Reanudalo para crear una release.",
      },
      { status: 409 },
    ),
  );
  noSnap.getEl("new").onclick();
  await noSnap.env.submitMutation(noSnap.modalForm, noSnap.modalSubmit, "release");
  expect(noSnap.modalTarget.disabled).toBeTrue();
  expect(noSnap.modalSubmit.hidden).toBeTrue();
  expect(noSnap.modalSubmit.disabled).toBeTrue();

  // 2. HTTP 409 with a fresh snapshot where all projects are paused keeps #target disabled.
  const allPaused = sampleSnapshot({
    repos: [repo, "asaichi-coffee"],
    publish: [repo, "asaichi-coffee"],
    stopped: [repo, "asaichi-coffee"],
    csrf: initial.csrf,
  });
  const zeroPublishable = createReleaseModal409Harness(initial, async () =>
    Response.json(
      {
        result: "blocked",
        error: "El proyecto está en pausa. Reanudalo para crear una release.",
        snapshot: allPaused,
      },
      { status: 409 },
    ),
  );
  zeroPublishable.getEl("new").onclick();
  await zeroPublishable.env.submitMutation(
    zeroPublishable.modalForm,
    zeroPublishable.modalSubmit,
    "release",
  );
  expect(zeroPublishable.modalTarget.disabled).toBeTrue();
  expect(zeroPublishable.modalTarget.value).toBe("");
  expect(zeroPublishable.modalConfirm.value).toBe("");
  expect(zeroPublishable.modalWarning.textContent).toBe(
    "No hay proyectos habilitados para crear una release.",
  );
  expect(zeroPublishable.modalSubmit.hidden).toBeTrue();
  expect(zeroPublishable.modalSubmit.disabled).toBeTrue();
});
