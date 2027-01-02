import { expect, spyOn, test } from "bun:test";
import { Dashboard } from "./dashboard";
import * as dashboardQuery from "./dashboard-query";
import { dashboardUI } from "./dashboard-ui";
import { GitHubLogin } from "./oauth";
import * as processing from "./processing";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { dashboardAssets, uiText } from "./ui/frame";
import { Worker } from "./worker";

const origin = "http://worker:3180";
const session = "a".repeat(64);
const token = "b".repeat(64);
const cookie = "__Host-stitch=" + session;
const request = (path = "/dashboard", method = "GET") =>
  new Request("https://stitch.franprince.dev" + path, {
    method,
    headers: {
      cookie: "other=test; " + cookie + "; __Host-stitch-oauth=unused",
      "x-forwarded-host": "untrusted.example",
    },
  });

function authenticatedDashboard() {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [],
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  panel.sessions.set(session, { csrf: token, expires: Date.now() + 60_000 });
  const render = dashboardUI(origin, async (url, options) => {
    expect(url.href).toBe(origin + "/dashboard/data");
    expect(options.redirect).toBe("error");
    expect(options.headers).toEqual({
      cookie,
      accept: "application/json",
      "x-stitch-snapshot": "2",
    });
    return panel.handle(new Request(url, options));
  });
  return { panel, render };
}

test("standalone UI uses only the worker session and matches the authenticated page", async () => {
  const { panel, render } = authenticatedDashboard();
  const response = await render(request("/dashboard?repo=ignored"));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  expect(response.headers.has("set-cookie")).toBeFalse();
  const html = await response.text();
  const csp = response.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("style-src 'self'");
  expect(csp).not.toContain("script-src 'self'");
  expect(csp).not.toContain("'unsafe-inline'");
  expect(html).toContain(
    `<link rel="stylesheet" href="${dashboardAssets.dashboardCss.queryPath}">`,
  );
  const nonce = html.match(
    new RegExp(
      `<script src="${dashboardAssets.dashboardJs.queryPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" nonce="([a-f0-9]{64})" defer><\\/script>`,
    ),
  )?.[1];
  expect(nonce).toBeDefined();
  expect(csp).toContain("script-src 'nonce-" + nonce + "'");
  expect(html).toContain('name="csrf" value="' + token + '"');
  const directRes = await panel.handle(request());
  const direct = await directRes.text();
  expect(direct).not.toContain('nonce="' + nonce + '"');
  const directNonce = direct.match(/nonce="([a-f0-9]{64})"/)?.[1];
  expect(directNonce).toBeDefined();
  expect(directRes.headers.get("content-security-policy")).toContain(
    "script-src 'nonce-" + directNonce + "'",
  );
  const normalize = (s: string) =>
    s
      .replace(dashboardAssets.dashboardCss.queryPath, dashboardAssets.dashboardCss.path)
      .replace(dashboardAssets.dashboardJs.queryPath, dashboardAssets.dashboardJs.path)
      .replace(/nonce="[a-f0-9]+"/, 'nonce=""');
  expect(normalize(html) === normalize(direct)).toBeTrue();
  const cssRes = await render(request(dashboardAssets.dashboardCss.queryPath));
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(cssRes.headers.get("content-type")).toContain("text/css");
  const jsRes = await render(request(dashboardAssets.dashboardJs.queryPath));
  expect(jsRes.status).toBe(200);
  expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(jsRes.headers.get("content-type")).toContain("text/javascript");
  panel.sessions.clear();
  const expired = await (await render(request())).text();
  expect(expired).toContain("/dashboard/login");
  expect(expired).not.toContain(token);
});

test("UI owns no API, action, OAuth or worker health routes", async () => {
  let calls = 0;
  const render = dashboardUI(origin, async () => {
    calls++;
    throw Error("unexpected");
  });
  for (const path of [
    "/",
    "/dashboard/data",
    "/dashboard/callback",
    "/dashboard/login",
    "/dashboard/prs",
  ])
    expect((await render(request(path))).status).toBe(404);
  expect((await render(request("/dashboard/logout", "POST"))).status).toBe(405);
  expect(await (await render(new Request(origin + "/dashboard"))).text()).toContain(
    "/dashboard/login",
  );
  expect(calls).toBe(0);
});

test("UI health requires a reachable worker that enforces login without forwarding cookies", async () => {
  for (const status of [401, 200, 503]) {
    const render = dashboardUI(origin, async (url, options) => {
      expect(url.pathname).toBe("/dashboard/data");
      expect(options.headers).toBeUndefined();
      return new Response(null, { status });
    });
    const response = await render(request("/health"));
    expect(response.status).toBe(status === 401 ? 200 : 503);
  }
});

test("invalid origins, missing snapshots and unsafe form values fail closed", async () => {
  for (const bad of ["file:///tmp", "https://a:b@example.org", "http://worker/unexpected"])
    expect(() => dashboardUI(bad)).toThrow();
  for (const read of [
    async () => {
      throw Error("private detail");
    },
    async () => new Response("private detail", { status: 503 }),
    async () => new Response("private detail"),
    async () => Response.json({ csrf: token }),
    async () =>
      Response.json({
        csrf: '"><script>private detail</script>',
        prRepos: [],
        rows: [],
        batchResults: { items: [], total: 0, failedCount: 0, waitingCount: 0 },
        worker: {},
        quota: {},
      }),
  ]) {
    const response = await dashboardUI(origin, read)(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private detail");
  }
});

test("bundled dashboard UI separates HTTP 400 validation errors from HTTP 409 stale locks and normalizes leading zeros", async () => {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    ["demo"],
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  panel.sessions.set(session, { csrf: token, expires: Date.now() + 60_000 });
  const render = dashboardUI(origin, async (url, options) =>
    panel.handle(new Request(url, options)),
  );

  const jsRes = await render(request(dashboardAssets.dashboardJs.queryPath));
  expect(jsRes.status).toBe(200);
  const js = await jsRes.text();
  expect(js).toContain('outcome: "validation_error"');
  expect(js).toContain("staleStatuses: [409]");
  expect(js).not.toContain('if (form.dataset.busy === "1" || mutation.isLocked()) return;');

  const postWorker = (fields: Record<string, string>) =>
    panel.handle(
      new Request("https://stitch.franprince.dev/dashboard/worker", {
        method: "POST",
        headers: {
          cookie,
          origin: "https://stitch.franprince.dev",
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: token, ...fields }),
      }),
    );

  // Leading zero "05" normalizes cleanly to 5 without HTTP 400.
  const okRes = await postWorker({ action: "save", revision: "0", limit: "05" });
  expect(okRes.status).toBe(200);
  expect((await okRes.json()).snapshot.quota.limit).toBe(5);

  // Out-of-range value returns HTTP 400 with inline validation message.
  const badRes = await postWorker({ action: "save", revision: "1", limit: "10000" });
  expect(badRes.status).toBe(400);
  expect(await badRes.json()).toMatchObject({ result: "invalid", error: "Límites inválidos" });

  // Stale revision still returns HTTP 409.
  const staleRes = await postWorker({ action: "save", revision: "0", limit: "6" });
  expect(staleRes.status).toBe(409);
  expect(await staleRes.json()).toMatchObject({ result: "stale" });
});

test("dashboard markup unifies unassigned toggle, decouples sort from filters, and renders chip container", async () => {
  const { render } = authenticatedDashboard();
  const html = await (await render(request())).text();
  expect(html).not.toContain('id="unassigned"');
  expect(html).not.toContain('id="metric-details"');
  expect(html).toContain('id="metrics"');
  expect(html.indexOf('id="metrics"')).toBeLessThan(html.indexOf('id="live-compact"'));
  expect(html).toContain('id="map-failed"');
  expect(html).not.toContain('id="map-current"');
  expect(html).toContain('id="loose"');
  expect(html).toContain('id="search-clear"');
  expect(html).toContain('id="filter-chips"');
  const orderIdx = html.indexOf('id="order"');
  const filtersIdx = html.indexOf('id="filters"');
  expect(orderIdx).toBeGreaterThan(-1);
  expect(filtersIdx).toBeGreaterThan(orderIdx);
});

test("mobile filter bottom sheet markup, styles, and Loop search parity controls are rendered", async () => {
  const { render } = authenticatedDashboard();
  const html = await (await render(request())).text();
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

test("#help renders search, four topic tabs, plain-language default copy, and collapsed Detalles técnicos disclosures", async () => {
  const { render } = authenticatedDashboard();
  const page = await (await render(request())).text();

  const helpButtons = page.match(/<button[^>]*data-help[^>]*>/g) ?? [];
  expect(helpButtons.length).toBeGreaterThanOrEqual(4);
  for (const tag of helpButtons) {
    expect(tag).toContain('aria-haspopup="dialog"');
    expect(tag).toMatch(/data-help-topic="(resumen|loops|lotes|metricas|auto)"/);
  }
  expect(page).toContain('data-help data-help-topic="lotes"');
  expect(page).toContain('data-help data-help-topic="resumen"');

  const helpMatch = page.match(/<dialog id="help"[\s\S]*?<\/dialog>/);
  expect(helpMatch).toBeTruthy();
  const helpHtml = helpMatch![0];

  expect(helpHtml).toContain('id="help-search"');
  expect(helpHtml).toContain('id="help-clear"');
  expect(helpHtml).toContain('id="help-empty"');
  expect(helpHtml).toContain('id="batch-rule"');
  expect(helpHtml).toContain('<ol class="steps">');
  expect(helpHtml.match(/<dl class="guide">/g)?.length).toBe(2);

  for (const topic of ["resumen", "loops", "lotes", "metricas"]) {
    expect(helpHtml).toContain(`data-topic="${topic}"`);
    expect(helpHtml).toContain(`data-help-panel="${topic}"`);
  }

  // Inaccurate UI claim and internal Python AST heuristics are completely removed
  expect(helpHtml).not.toContain("reintentar descartes");
  expect(helpHtml).not.toContain("EXPECTED_");
  expect(helpHtml).not.toContain("pytest.raises");
  expect(helpHtml).toContain("Reintentar consulta");
  expect(helpHtml).toContain("Errores de carga y reintentos");
  expect(helpHtml).toContain("vuelve a aplicar y consultar el cambio que falló");
  expect(helpHtml).toContain("refresca el alcance visible");

  // Technical disclosures are native <details> collapsed by default
  const detailsBlocks = helpHtml.match(/<details\b[^>]*>[\s\S]*?<\/details>/g) ?? [];
  expect(detailsBlocks.length).toBeGreaterThanOrEqual(4);
  for (const block of detailsBlocks) {
    expect(block).not.toMatch(/<details\b[^>]*\bopen\b/);
    expect(block).toContain("Detalles técnicos");
  }

  // Default visible HTML keeps closed <details> summaries and omits only collapsible bodies
  const defaultVisibleHtml = helpHtml.replace(
    /<details\b[^>]*>[\s\S]*?<\/details>/g,
    (block) => block.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? "",
  );
  expect(defaultVisibleHtml).toContain("Detalles técnicos");
  expect(defaultVisibleHtml).not.toContain("HTTP 429");
  expect(defaultVisibleHtml).not.toContain("Retry-After");
  expect(defaultVisibleHtml).not.toContain("80 °C");
  expect(defaultVisibleHtml).not.toContain("stitch-ci");
  expect(defaultVisibleHtml).not.toContain("<code>advice</code>");
  expect(defaultVisibleHtml).not.toContain("<code>history</code>");

  // Technical specs remain searchable inside collapsed Detalles técnicos bodies
  const collapsedDetailsBodies = detailsBlocks
    .map((block) => block.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/, ""))
    .join("\n");
  expect(collapsedDetailsBodies).toContain("HTTP 429");
  expect(collapsedDetailsBodies).toContain("Retry-After");
  expect(collapsedDetailsBodies).toContain("80 °C");
  expect(collapsedDetailsBodies).toContain("stitch-ci");
  expect(collapsedDetailsBodies).toContain("<code>repo</code>");
  expect(collapsedDetailsBodies).toContain("<code>page</code>");
});

// Runs the #tareas block of the panel on a DOM reduced to classes and text.
async function tasksView(
  rows: any[],
  {
    rollout,
    dependabot,
    loops = [],
    background = [],
    batches = [],
    initialRepo = "",
    withEtags = false,
    timeOfDay = () => "20:00",
    fetchDashboard: customFetch,
  }: any = {},
) {
  const source = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
  const start = source.indexOf("const taskSteps");
  const end = source.indexOf("const tasksPanel = createTasksPanel();");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const node = (className = "", ...children: any[]) => ({
    className,
    children,
    dataset: {} as Record<string, string>,
    attrs: {} as Record<string, unknown>,
    disabled: false,
    type: "",
    onclick: undefined as (() => void) | undefined,
    append(...more: any[]) {
      this.children.push(...more);
    },
    replaceChildren(...next: any[]) {
      this.children = next;
    },
    setAttribute(name: string, value: unknown) {
      this.attrs[name] = value;
    },
  });
  const view = node("view");
  const repoEl = { value: initialRepo };
  const state = { open: true, rows, pages: 2, version: 1, failRows: false };
  const requests: string[] = [];
  const requestHeaders: Array<string | null> = [];
  let jsonParses = 0;
  const timers: (() => void)[] = [];
  const healthCalls: unknown[] = [];
  const clearedTimers: number[] = [];
  const now = Date.now();
  const activity = {
    now,
    worker: { state: "active", updated: new Date(now).toISOString() },
    usage: { background },
    loops,
    batches,
  };
  const activityBoard = {
    rows: new Map(),
    expanded: null,
    refresh: null,
    last: activity as any,
    offline: false,
    at: now,
    listeners: new Set<(board: any) => void>(),
  };
  const defaultFetch = async (path: string, init?: RequestInit) => {
    requests.push(path);
    const inm = new Headers(init?.headers).get("if-none-match");
    requestHeaders.push(inm);
    if (path === "/dashboard/activity") {
      throw Error("tasksPanel must not poll /dashboard/activity directly");
    }
    if (state.failRows) {
      return new Response(null, { status: 503 });
    }
    const url = new URL(path, origin);
    const at = Number(url.searchParams.get("page"));
    const selectedRepo = url.searchParams.get("repo") || "";
    const scoped = selectedRepo ? state.rows.filter((r) => r.repo === selectedRepo) : state.rows;
    const pages = selectedRepo ? Math.max(1, Math.ceil(scoped.length / 50)) : state.pages;
    const etag = `W/"v${state.version}:${selectedRepo || "*"}:p${at}:n${pages}"`;
    if (withEtags && inm === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    const payload = { items: scoped.slice(at * 50, at * 50 + 50), pages };
    const res = Response.json(payload, { headers: withEtags ? { etag } : {} });
    const origJson = res.json.bind(res);
    res.json = async () => {
      jsonParses++;
      return origJson();
    };
    return res;
  };
  const scope: Record<string, unknown> = {
    activityBoard,
    data: {
      quota: { busySeconds: 30, usedTurns: 1, parallelBatches: 4 },
      prRepos: ["app", "idle"],
      dependabot,
      rollout,
    },
    document: { hidden: false, activeElement: null },
    tasksView: () => state.open,
    $: (id: string) => (id === "repo" ? repoEl : view),
    el: (_tag: string, className = "", ...children: any[]) => node(className, ...children),
    div: node,
    span: node,
    svg: (_tag: string, attrs: Record<string, unknown> = {}) => {
      const n = node(String(attrs.class ?? ""));
      Object.assign(n.attrs, attrs);
      return n;
    },
    icon: () => "",
    link: (_repo: string, _pr: number, ...children: any[]) => node("", ...children),
    githubLink: (repo: string, path: string, className: string, ...children: any[]) =>
      Object.assign(node(className, ...children), {
        href: "https://github.com/franprince/" + repo + path,
      }),
    button: (className: string, _label: string, click: () => void, ...children: any[]) =>
      Object.assign(node(className, ...children), { onclick: click, click }),
    healthDetail: (options?: unknown) => healthCalls.push(options),
    rolloutAlert: (update: any = rollout) =>
      update?.phase === "reverted"
        ? { color: "pink", label: "Actualización revertida" }
        : update?.phase === "offline"
          ? { color: "orange", label: "Controlador sin respuesta" }
          : null,
    workerForm: () => node("form"),
    stopped: () => false,
    plural: (n: number, one: string, many: string) => (n === 1 ? one : many),
    timeOfDay,
    dependabotStates: {},
    formatDependabotReason: (item: { reason: string }) => item.reason,
    captureFocusTarget: () => null,
    restoreFocusIfUnfocused() {},
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: (id: number) => clearedTimers.push(id),
    fetchDashboard: customFetch
      ? async (path: string, init?: RequestInit) => {
          requests.push(path);
          return customFetch(path, init);
        }
      : defaultFetch,
  };
  const panel = new Function(
    ...Object.keys(scope),
    source.slice(start, end) + "\nreturn createTasksPanel();",
  )(...Object.values(scope));
  panel.display();
  await Bun.sleep(5);
  const text = (n: any): string =>
    n && typeof n === "object" ? n.children.map(text).join(" ") : String(n ?? "");
  const find = (match: (n: any) => boolean, n: any = view): any[] =>
    n && typeof n === "object"
      ? [...(match(n) ? [n] : []), ...n.children.flatMap((c: any) => find(match, c))]
      : [];
  const clean = (n: any) => text(n).replace(/\s+/g, " ").trim();
  return {
    panel,
    repoEl,
    activityBoard,
    state,
    requests,
    requestHeaders,
    jsonParses: () => jsonParses,
    timers,
    healthCalls,
    clearedTimers,
    find,
    clean,
    notifyActivity(patch: { last?: any; offline?: boolean; at?: number }) {
      Object.assign(activityBoard, patch);
      for (const listener of activityBoard.listeners) listener(activityBoard);
    },
    text: () => clean(view),
    byState: (name: string) =>
      find((n) => n.dataset.state === name)
        .map(clean)
        .join(" "),
    rows: () => find((n) => n.className.startsWith("task-row")).map(clean),
    toggleList: (lane = "wait") => {
      const rows = find((n) => n.dataset.state === lane);
      rows.flatMap((row) => find((n) => n.className.includes("task-more"), row))[0].click();
    },
    rowNodes: () =>
      find((n) => n.className.startsWith("task-row")).map((row) => ({
        text: clean(row),
        loose: row.className.split(" ").includes("loose"),
        path: find((n) => n.className === "task-flow", row).length,
      })),
    steps: () => find((n) => n.attrs["aria-current"] === "step").map(clean),
  };
}

const taskPR = (num: number, status: string, reason: string) => ({
  repo: "app",
  num,
  title: "PR",
  state: "OPEN",
  processing: { status, reason },
});
const approved = "Aprobado para integrar en lote. Esperando selección y CI.";

test("the single queue orders grouped work by activity, separates equal PR numbers and retains inline decisions", async () => {
  const now = Date.now();
  const view = await tasksView(
    [
      {
        ...taskPR(9, "manual", "Esperando una decisión."),
        sha: "old",
        updated: new Date(now - 120000).toISOString(),
      },
      {
        ...taskPR(9, "active", "En revisión"),
        repo: "idle",
        sha: "other",
        updated: new Date(now - 30000).toISOString(),
      },
      { ...taskPR(22, "eligible", "En cola"), updated: new Date(now - 240000).toISOString() },
      { ...taskPR(23, "eligible", "En cola"), updated: new Date(now - 60000).toISOString() },
      {
        ...taskPR(8, "blocked", "Sin fecha"),
        processing: { status: "blocked", reason: "Sin fecha", until: now + 60000 },
      },
    ],
    {
      loops: [
        {
          repo: "idle",
          title: "Aclarar el cambio",
          state: "AWAITING_USER_INPUT",
          updated: now - 90000,
        },
        { repo: "app", title: "Pausa local", paused: true, updated: now - 150000 },
      ],
      dependabot: {
        recent: [
          {
            repo: "app",
            pr: 44,
            status: "blocked",
            updated: now - 180000,
            reason: "No se pudo integrar.",
          },
        ],
      },
    },
  );
  expect(view.find((n) => n.className === "card task-lane")).toHaveLength(1);
  expect(view.text()).not.toContain("Te toca a vos");
  expect(view.rows()).toMatchObject([
    expect.stringContaining("idle"),
    expect.stringContaining("#23 PR #22"),
    expect.stringContaining("Stitch te hizo una pregunta"),
    expect.stringContaining("Esperando una decisión."),
    expect.stringContaining("Está en pausa"),
    expect.stringContaining("No se pudo integrar. Revisalo en GitHub."),
    expect.stringContaining("#8"),
  ]);
  const keys = () =>
    view.find((n) => n.className === "task-source flex").map((n) => n.dataset.focusKey);
  expect(keys()).toContain("task:pr:app:9:old");
  expect(keys()).toContain("task:pr:idle:9:other");
  view.state.rows[0].sha = "new";
  await view.panel.reload();
  expect(keys()).not.toContain("task:pr:app:9:old");
  expect(keys()).toContain("task:pr:app:9:new");
  expect(keys()).toContain("task:pr:idle:9:other");
});

test("Tareas says what each PR is doing, what holds it and when it resumes", async () => {
  const view = await tasksView(
    [
      taskPR(1, "blocked", approved),
      taskPR(2, "eligible", "Espera a que termine la integración de #1."),
      taskPR(3, "eligible", "Espera a que termine la integración de #1."),
      taskPR(
        4,
        "blocked",
        "El parche cambia pagos y queda fuera de la aprobación automática. No es un borrador.",
      ),
      taskPR(5, "blocked", "Aclaración enviada. Esperando otro commit."),
      taskPR(6, "blocked", "Motivo nuevo <b>del worker</b>."),
      taskPR(7, "active", "Stitch está trabajando en la tarea del PR."),
    ],
    {
      loops: [{ repo: "app", title: "Vinculada", state: "ACTIVE", updated: Date.now() - 480_000 }],
      background: [{ repo: "app", tasks: 1, pr: 7 }],
    },
  );
  expect(view.byState("work")).toContain("Stitch escribe código 8 min desde el último avance");
  expect(view.byState("work")).toContain("#7");
  expect(view.byState("work")).not.toContain("Vinculada");
  expect(view.byState("you")).toContain("Cambia pagos Cuando decidas");
  expect(view.byState("wait")).toContain("Aprobado, espera CI ~30 s próximo intento");
  expect(view.byState("wait")).toContain("El worker verifica el lote antes de correr el CI.");
  expect(view.byState("change")).toContain("Espera un commit de Stitch Sin hora");
  // Reasons the view does not know are shown as written.
  expect(view.byState("change")).toContain("Motivo nuevo <b>del worker</b>.");
  // PRs of one project with the same blocker share a row.
  const waiting = view.rows().filter((row) => row.includes("Espera al #1 Después"));
  expect(waiting).toHaveLength(1);
  expect(waiting[0]).toContain("#2");
  expect(waiting[0]).toContain("#3");
  expect(view.steps()).toContain("CI · Aprobado, espera CI");
  expect(view.steps()).toContain("Código · Stitch escribe código");
  expect(view.text()).toContain("Sin tareas: idle.");
});

test("Tareas joins only the PRs of one batch and lists the rest without a shared path", async () => {
  const queued = "Espera a que termine la integración de #9.";
  const view = await tasksView(
    [
      taskPR(1, "blocked", "Motivo del primero."),
      taskPR(2, "blocked", "Motivo del segundo."),
      taskPR(3, "eligible", queued),
      taskPR(4, "eligible", queued),
      taskPR(5, "eligible", queued),
      taskPR(6, "blocked", "Motivo suelto."),
    ],
    { batches: [{ repo: "app", prs: [1, 2], state: "checking", started: Date.now() - 60_000 }] },
  );
  const rows = view.rowNodes();
  const batch = rows.filter((row) => row.text.includes("#1"));
  expect(batch).toHaveLength(1);
  expect(batch[0].text).toContain("#2");
  expect(batch[0].text).toContain("Motivo del primero.");
  expect(batch[0].text).toContain("Motivo del segundo.");
  expect(batch[0]).toMatchObject({ loose: false, path: 1 });
  view.toggleList("change");
  expect(view.byState("change")).toContain("Ver 1 más");
  view.toggleList("change");
  expect(view.byState("change")).toContain("Ver menos");
  const waiting = rows.filter((row) => row.text.includes("#3"));
  expect(waiting).toHaveLength(1);
  expect(waiting[0].text).toContain("3 PRs con el mismo estado");
  expect(waiting[0].text).toContain("#4");
  expect(waiting[0].text).toContain("#5");
  expect(waiting[0]).toMatchObject({ loose: true, path: 0 });
  const single = rows.filter((row) => row.text.includes("#6"));
  expect(single).toHaveLength(1);
  expect(single[0]).toMatchObject({ loose: false, path: 1 });
});

test("Tareas updates batch reasons and keeps owners and unlinked tasks separate", async () => {
  const view = await tasksView(
    [taskPR(1, "blocked", "Inicial"), taskPR(2, "manual", "Requiere intervención")],
    {
      batches: [{ repo: "app", prs: [1, 2], state: "checking", started: Date.now() }],
      loops: ["Primera", "Segunda"].map((title) => ({ repo: "app", title, state: "PENDING" })),
    },
  );
  expect(view.byState("you")).toContain("#2");
  expect(view.byState("change")).toContain("Inicial");
  expect(view.byState("wait")).not.toContain("PRs con el mismo estado");
  expect(view.byState("wait")).toContain("Segunda");
  view.state.rows[0].processing.reason = "Actualizado";
  await view.timers.shift()?.();
  expect(view.byState("change")).toContain("Actualizado");
  expect(view.byState("change")).not.toContain("Inicial");
});

test("Tareas can collapse and reopen both short and long waiting lists", async () => {
  for (const count of [2, 7]) {
    const view = await tasksView(
      Array.from({ length: count }, (_, i) => taskPR(i + 1, "eligible", "En espera")),
    );
    if (count > 4) view.toggleList();
    expect(view.text()).toContain("#" + count);
    view.toggleList();
    expect(view.text()).not.toContain("#" + count);
    view.toggleList();
    expect(view.text()).toContain("#" + count);
    view.toggleList();
    view.state.rows = view.state.rows.slice(0, 1);
    await view.timers.shift()?.();
    expect(view.text()).toContain("#1");
  }
});

test("Tareas reports a closed queue with its latest reopening time", async () => {
  const update = { sha: "b".repeat(40), projects: ["app"], drain: Date.now() - 1_200_000 };
  const closed = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...update, phase: "draining" },
  });
  expect(closed.text()).toContain("Hasta 40 min");
  expect(closed.text()).toContain("Espera que termine app. Si no puede, vuelve a las 20:00.");
  expect(closed.text()).toContain("Posponer 1 h");
  expect(closed.byState("wait")).toContain("40 min como máximo · cola cerrada");
  const deploying = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...update, phase: "deploying" },
  });
  expect(deploying.byState("wait")).toContain("Al actualizarse cola cerrada");
  expect(deploying.text()).not.toContain("Posponer 1 h");
  const pending = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...update, phase: "pending", drain: Date.now() + 1_200_000 },
  });
  expect(pending.text()).toContain("el worker deja de tomar trabajo para actualizarse");
  expect(pending.text()).toContain("Posponer 1 h");
});

test("Tareas shows pink reverted and orange offline rollout alerts with status actions", async () => {
  const base = {
    repo: "stitch-orchestrator",
    live: "a".repeat(40),
    sha: "b".repeat(40),
    projects: ["app"],
    drain: Date.now() - 1_200_000,
  };
  const reverted = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...base, phase: "reverted" },
  });
  const revertedAlert = reverted.find((n) => n.className === "task-alert pink")[0];
  expect(revertedAlert).toBeDefined();
  expect(reverted.text()).toContain("Revertida");
  expect(reverted.text()).toContain("Se restauró la versión anterior del worker");
  expect(reverted.text()).toContain("Falló la actualización. Revisá el registro del controlador.");
  const statusBtn = reverted.find((n) => n.dataset?.focusKey === "task:status")[0];
  expect(statusBtn).toBeDefined();
  statusBtn.onclick();
  expect(reverted.healthCalls).toEqual([{ tab: "status" }]);
  const compareLink = reverted.find(
    (n) => typeof n.href === "string" && n.href.includes("/compare/"),
  )[0];
  expect(compareLink?.href).toBe(
    `https://github.com/franprince/stitch-orchestrator/compare/${base.live}...${base.sha}`,
  );
  expect(reverted.text()).not.toContain("Posponer 1 h");

  const offline = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...base, phase: "offline" },
  });
  const offlineAlert = offline.find((n) => n.className === "task-alert orange")[0];
  expect(offlineAlert).toBeDefined();
  expect(offline.text()).toContain("Sin respuesta");
  expect(offline.text()).toContain("Esperando al controlador del worker");
  expect(offline.text()).toContain(
    "Hace más de cinco minutos que la PC no confirma la versión. La cola sigue activa.",
  );
  const offlineStatusBtn = offline.find((n) => n.dataset?.focusKey === "task:status")[0];
  expect(offlineStatusBtn).toBeDefined();
  offlineStatusBtn.onclick();
  expect(offline.healthCalls).toEqual([{ tab: "status" }]);
  expect(offline.find((n) => typeof n.href === "string" && n.href.includes("/compare/"))).toEqual(
    [],
  );
});

test("Tareas reads every page and stops polling when it closes", async () => {
  const pending = "Pendiente de verificación antes de enviarlo a la rutina de Claude.";
  const view = await tasksView(
    Array.from({ length: 60 }, (_, i) => taskPR(i + 1, "eligible", pending)),
  );
  expect(view.byState("wait")).toContain("Ver 57 más");
  // The reviewer's name comes from the worker's reason.
  expect(view.byState("wait")).toContain("se lo manda a Claude, que tiene hasta 1 h.");
  expect(view.requests).toHaveLength(2);
  expect(view.requests.some((r) => r.startsWith("/dashboard/activity"))).toBe(false);
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(4);
  view.state.open = false;
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(4);
  expect(view.timers).toHaveLength(0);
});

test("Tareas shows Reintentar on feed failure, disables while loading, and recovers on retry", async () => {
  let fail = true;
  let release: (() => void) | null = null;
  let hold = false;
  const rows = [taskPR(1, "blocked", approved)];
  const view = await tasksView(rows, {
    fetchDashboard: async () => {
      if (hold) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      if (fail) return new Response("boom", { status: 503 });
      return Response.json({ items: rows, pages: 1 });
    },
  });

  expect(view.text()).toContain("Sin conexión");
  expect(view.text()).toContain("No se pudo leer el estado del worker");
  const retryBtn = () => view.find((n) => n.dataset.focusKey === "task:retry")[0];
  expect(retryBtn()).toBeDefined();
  expect(retryBtn().className).toBe("btn");
  expect(retryBtn().disabled).toBe(false);
  expect(view.clean(retryBtn())).toBe("Reintentar");

  // Rapid clicks while a retry is already in flight must disable the button and avoid duplicate fetches.
  const countBefore = view.requests.length;
  hold = true;
  retryBtn().onclick();
  expect(retryBtn().disabled).toBe(true);
  const countAfterFirstClick = view.requests.length;
  expect(countAfterFirstClick).toBeGreaterThan(countBefore);
  retryBtn().onclick();
  expect(view.requests.length).toBe(countAfterFirstClick);

  // If the retry fails again, the button re-enables.
  release!();
  await Bun.sleep(5);
  expect(retryBtn()).toBeDefined();
  expect(retryBtn().disabled).toBe(false);

  // When the retry succeeds, the alert disappears and tasks render.
  fail = false;
  hold = false;
  retryBtn().onclick();
  await Bun.sleep(5);
  expect(retryBtn()).toBeUndefined();
  expect(view.text()).not.toContain("Sin conexión");
  expect(view.byState("wait")).toContain("#1");
});

test("Tareas toggles Ver N más to Ver menos and back while preserving focus key and connector math", async () => {
  const pending = "Pendiente de verificación antes de enviarlo a la rutina de Claude.";
  const view = await tasksView(
    Array.from({ length: 5 }, (_, i) => taskPR(i + 1, "eligible", pending)),
    {
      batches: [
        { repo: "app", prs: [1, 2, 3, 4, 5], state: "checking", started: Date.now() - 60_000 },
      ],
    },
  );
  const toggleBtn = () => view.find((n) => n.className === "task-source task-more")[0];
  const mergeSvg = () => view.find((n) => n.className === "task-merge")[0];

  expect(toggleBtn()).toBeDefined();
  expect(view.clean(toggleBtn())).toBe("Ver 2 más");
  const focusKey = toggleBtn().dataset.focusKey;
  expect(focusKey).toMatch(/^task:more:/);
  expect(toggleBtn().attrs["aria-expanded"]).toBe("false");
  expect(mergeSvg().children).toHaveLength(3);
  expect(view.byState("wait")).not.toContain("#4");
  expect(view.byState("wait")).not.toContain("#5");

  // Expanding shows all 5 PRs plus Ver menos with the same focusKey and 5 merge paths.
  toggleBtn().onclick();
  expect(view.clean(toggleBtn())).toBe("Ver menos");
  expect(toggleBtn().dataset.focusKey).toBe(focusKey);
  expect(toggleBtn().attrs["aria-expanded"]).toBe("true");
  expect(mergeSvg().children).toHaveLength(5);
  expect(view.byState("wait")).toContain("#4");
  expect(view.byState("wait")).toContain("#5");

  // Collapsing returns to 3 PRs plus Ver 2 más and 3 merge paths.
  toggleBtn().onclick();
  expect(view.clean(toggleBtn())).toBe("Ver 2 más");
  expect(toggleBtn().dataset.focusKey).toBe(focusKey);
  expect(toggleBtn().attrs["aria-expanded"]).toBe("false");
  expect(mergeSvg().children).toHaveLength(3);
  expect(view.byState("wait")).not.toContain("#4");
  expect(view.byState("wait")).not.toContain("#5");
});

test("Tareas reload() bypasses the 5-second throttle and resets the 10-second polling timer", async () => {
  const view = await tasksView([taskPR(1, "blocked", approved)]);
  expect(view.requests).toHaveLength(2);
  expect(view.timers).toHaveLength(1);
  expect(view.clearedTimers).toHaveLength(0);

  // display() within 5 seconds is throttled.
  view.panel.display();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(2);

  // reload() bypasses the throttle, clears the previous timer, and schedules a fresh one.
  await view.panel.reload();
  expect(view.requests).toHaveLength(4);
  expect(view.clearedTimers).toEqual([1]);
  expect(view.timers).toHaveLength(2);
});

test("Tareas reload() awaits an in-flight load for the same repo instead of resolving early", async () => {
  const rows = [taskPR(1, "blocked", approved)];
  let hold = false;
  let release: (() => void) | null = null;
  const view = await tasksView(rows, {
    fetchDashboard: async () => {
      if (hold) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return Response.json({ items: rows, pages: 1 });
    },
  });
  expect(view.requests).toHaveLength(1);

  // Start a slow polling load, then invoke reload() while it is still pending.
  hold = true;
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(2);
  expect(release).not.toBeNull();

  let reloadResolved = false;
  const reloadPromise = view.panel.reload().then(() => {
    reloadResolved = true;
  });
  await Bun.sleep(5);
  expect(reloadResolved).toBe(false);
  expect(view.requests).toHaveLength(2);

  release!();
  await reloadPromise;
  expect(reloadResolved).toBe(true);
  expect(view.requests).toHaveLength(2);
});

test("Tareas Reintentar retries the shared activity poller when activity is offline", async () => {
  const rows = [taskPR(1, "blocked", approved)];
  const view = await tasksView(rows);

  let activityCalls = 0;
  let activityShouldFail = true;
  let releaseActivity: (() => void) | null = null;
  let inFlightActivity: Promise<void> | null = null;
  (view.activityBoard as any).poll = () => {
    if (inFlightActivity) return inFlightActivity;
    activityCalls++;
    const run = (async () => {
      await new Promise<void>((resolve) => {
        releaseActivity = resolve;
      });
      if (activityShouldFail) {
        view.notifyActivity({ offline: true });
      } else {
        view.notifyActivity({ offline: false, at: Date.now() });
      }
      inFlightActivity = null;
    })();
    inFlightActivity = run;
    return run;
  };

  // Activity fails while PR rows remain healthy: Sin conexión alert offers Reintentar.
  view.notifyActivity({ offline: true });
  const retryBtn = () => view.find((n) => n.dataset.focusKey === "task:retry")[0];
  expect(view.text()).toContain("Sin conexión");
  expect(retryBtn()).toBeDefined();
  expect(retryBtn().disabled).toBe(false);

  // Clicking Reintentar routes through activityBoard.poll(), keeps the button disabled until
  // activity settles (even after fast PR rows finish), and deduplicates concurrent clicks.
  retryBtn().onclick();
  await Bun.sleep(5);
  expect(activityCalls).toBe(1);
  expect(retryBtn().disabled).toBe(true);
  retryBtn().onclick();
  expect(activityCalls).toBe(1);

  // If the activity retry fails again, the button re-enables.
  releaseActivity!();
  await Bun.sleep(5);
  expect(retryBtn()).toBeDefined();
  expect(retryBtn().disabled).toBe(false);

  // When the activity retry succeeds, the alert clears.
  activityShouldFail = false;
  retryBtn().onclick();
  await Bun.sleep(5);
  expect(activityCalls).toBe(2);
  expect(retryBtn().disabled).toBe(true);
  releaseActivity!();
  await Bun.sleep(5);
  expect(retryBtn()).toBeUndefined();
  expect(view.text()).not.toContain("Sin conexión");
});

test("refresh() reloads #tareas on manual refresh and visibilitychange even on 304 responses", async () => {
  const source = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
  const refreshStart = source.indexOf("let refreshing = false;");
  const refreshEnd = source.indexOf("// Vista por tarea (#tareas).");
  expect(refreshStart).toBeGreaterThan(0);
  expect(refreshEnd).toBeGreaterThan(refreshStart);

  const attrs = new Map<string, string>();
  const refreshBtn = {
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
  };
  const noticeEl = { dataset: {} as Record<string, string> };
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;
  let reloadCount = 0;
  let releaseReload: (() => void) | null = null;
  let holdReload = false;
  const dataStatus = 304;
  let dataFetches = 0;

  const scope: Record<string, unknown> = {
    document: {
      hidden: false,
      activeElement: null,
      querySelector: () => null,
    },
    location: { hash: "#tareas" },
    data: { csrf: "tok" },
    dataEtag: '"v1"',
    lastPayload: "",
    lastListUrl: null,
    lastListData: null,
    lastListPayload: null,
    listSeq: 0,
    loose: false,
    mutationRevision: 0,
    NOT_MODIFIED: Symbol("not_modified"),
    $: (id: string) => (id === "refresh" ? refreshBtn : noticeEl),
    tasksView: () => true,
    overview: () => false,
    diagnostics: () => false,
    canUseSnapshotList: () => false,
    buildListUrl: () => "",
    showStatus() {},
    clearNotice() {},
    notice() {},
    display() {},
    updateCsrf() {},
    captureFocusTarget: () => null,
    restoreFocusIfUnfocused() {},
    renderProjectBoard() {},
    visibleRepos: () => [],
    loopPanel: {
      polling: () => false,
      load: async () => false,
      display() {},
      sync: async () => {},
    },
    tasksPanel: {
      reload: async () => {
        reloadCount++;
        if (holdReload) {
          await new Promise<void>((resolve) => {
            releaseReload = resolve;
          });
        }
      },
    },
    fetchDashboard: async (path: string) => {
      if (path === "/dashboard/data") {
        dataFetches++;
        return new Response(null, { status: dataStatus });
      }
      return null;
    },
    fetchListPage: async () => undefined,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
  };

  const refresh = new Function(
    ...Object.keys(scope),
    source.slice(refreshStart, refreshEnd) + "\nreturn refresh;",
  )(...Object.values(scope)) as (opts?: { manual?: boolean; auto?: boolean }) => Promise<void>;

  // Manual refresh with 304 /dashboard/data must reload tasksPanel and hold aria-busy until settled.
  holdReload = true;
  const manualPromise = refresh({ manual: true });
  await Bun.sleep(5);
  expect(dataFetches).toBe(1);
  expect(reloadCount).toBe(1);
  expect(refreshBtn.getAttribute("aria-busy")).toBe("true");
  expect(timers.size).toBe(0);
  expect(releaseReload).not.toBeNull();

  // An auto-refresh firing while the held manual #tareas reload is still pending must be
  // blocked by the refresh lock and must not clear aria-busy early.
  await refresh({ auto: true });
  for (const [id, timer] of [...timers.entries()]) {
    timers.delete(id);
    timer.fn();
  }
  expect(refreshBtn.getAttribute("aria-busy")).toBe("true");
  expect(dataFetches).toBe(1);
  expect(reloadCount).toBe(1);
  expect(timers.size).toBe(0);

  releaseReload!();
  releaseReload = null;
  await manualPromise;
  expect(timers.size).toBe(1);
  for (const [id, timer] of [...timers.entries()]) {
    expect(timer.ms).toBe(500);
    timers.delete(id);
    timer.fn();
  }
  expect(refreshBtn.getAttribute("aria-busy")).toBeNull();

  // Tab refocus (visibilitychange calls refresh() with default args) must also reload tasksPanel on 304.
  holdReload = false;
  await refresh();
  expect(dataFetches).toBe(2);
  expect(reloadCount).toBe(2);
  expect(timers.size).toBe(1);

  // Starting a second held #tareas refresh before the first cleanup timer fires must cancel
  // the earlier timer so aria-busy stays set until the second reload settles.
  const staleTimers = [...timers.entries()];
  holdReload = true;
  const secondPromise = refresh({ manual: true });
  await Bun.sleep(5);
  expect(dataFetches).toBe(3);
  expect(reloadCount).toBe(3);
  expect(releaseReload).not.toBeNull();
  expect(refreshBtn.getAttribute("aria-busy")).toBe("true");
  for (const [id, timer] of staleTimers) {
    if (timers.delete(id)) timer.fn();
  }
  expect(refreshBtn.getAttribute("aria-busy")).toBe("true");

  releaseReload!();
  releaseReload = null;
  await secondPromise;
  expect(refreshBtn.getAttribute("aria-busy")).toBe("true");
  expect(timers.size).toBe(1);
  for (const [id, timer] of [...timers.entries()]) {
    timers.delete(id);
    timer.fn();
  }
  expect(refreshBtn.getAttribute("aria-busy")).toBeNull();

  // 60s background auto-refresh must NOT trigger tasksPanel.reload().
  holdReload = false;
  await refresh({ auto: true });
  expect(dataFetches).toBe(4);
  expect(reloadCount).toBe(3);
});

test("Dashboard.snapshot calls queryBatches once, omits currentBatches, and deduplicates turnBatches across projectMap and batchResults", async () => {
  const worker = new Worker(new Queue());
  const repos = ["alpha", "beta", "gamma", "delta"];
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    repos,
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const now = Date.now();
  worker.save(
    {
      repo: "alpha",
      id: "active-merging",
      attempt: 1,
      base_sha: "b".repeat(40),
      started: now - 10_000,
      state: "merging",
      pr: 201,
      items: [{ pr: 11, head_sha: "a".repeat(40), paths: ["src/a.ts"] }],
    },
    "merging",
  );
  worker.save(
    {
      repo: "beta",
      id: "active-closing",
      attempt: 1,
      base_sha: "b".repeat(40),
      started: now - 20_000,
      state: "closing",
      pr: 202,
      items: [{ pr: 12, head_sha: "c".repeat(40), paths: ["src/b.ts"] }],
    },
    "closing",
  );
  worker.save(
    {
      repo: "gamma",
      id: "completed-done",
      attempt: 1,
      base_sha: "b".repeat(40),
      started: now - 30_000,
      state: "done",
      pr: 203,
      items: [{ pr: 13, head_sha: "d".repeat(40), paths: ["src/c.ts"] }],
    },
    "done",
  );
  worker.save(
    {
      repo: "delta",
      id: "queued-retry",
      attempt: 1,
      base_sha: "b".repeat(40),
      started: now - 40_000,
      state: "retryQueued",
      pr: 204,
      items: [{ pr: 14, head_sha: "e".repeat(40), paths: ["src/d.ts"] }],
    },
    "retryQueued",
  );
  worker.q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
    "alpha",
    11,
    JSON.stringify({
      repo: "alpha",
      num: 11,
      sha: "a".repeat(40),
      state: "OPEN",
      base: "develop",
      updated: new Date(now).toISOString(),
    }),
  ]);
  worker.q.db.run("INSERT INTO metrics VALUES(?,?,?)", [
    "beta",
    12,
    JSON.stringify({
      repo: "beta",
      num: 12,
      sha: "c".repeat(40),
      state: "OPEN",
      base: "develop",
      updated: new Date(now).toISOString(),
    }),
  ]);

  const spy = spyOn(dashboardQuery, "queryBatches");
  const realProcessingFor = processing.processingFor;
  const processingSpy = spyOn(processing, "processingFor").mockImplementation((ctx) => {
    const res = realProcessingFor(ctx);
    return {
      ...res,
      turns: (rows) =>
        res
          .turns(rows)
          .map((turn) => (turn.repo === "gamma" ? { ...turn, batchId: "completed-done" } : turn)),
    };
  });
  try {
    const snap = panel.snapshot(token) as Record<string, unknown>;
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[2]?.toString()).toBe("latest=1&map=overview");
    expect("currentBatches" in snap).toBeFalse();
    expect("currentBatchesTotal" in snap).toBeFalse();

    const projectMap = snap.projectMap as {
      items: Array<{ id: string; state: string }>;
      total: number;
      pageSize: number;
    };
    const batchResults = snap.batchResults as {
      items: Array<{ id: string; state: string }>;
      total: number;
    };
    expect(projectMap.items.map((b) => b.id)).toEqual(["active-closing", "active-merging"]);
    expect(projectMap.total).toBe(2);
    expect(projectMap.pageSize).toBe(4);
    expect(batchResults.items.map((b) => b.id)).toEqual(["completed-done"]);
    expect(batchResults.total).toBe(1);

    const turns = snap.turns as Array<{ repo: string; status: string; batchId?: string }>;
    expect(turns.filter((t) => t.batchId).map((t) => [t.repo, t.batchId])).toEqual([
      ["alpha", "active-merging"],
      ["beta", "active-closing"],
      ["gamma", "completed-done"],
      ["delta", "queued-retry"],
    ]);

    const turnBatches = snap.turnBatches as Record<string, { id: string; state: string }>;
    expect(Object.keys(turnBatches)).toEqual(["queued-retry"]);
    expect(turnBatches["queued-retry"]).toMatchObject({
      id: "queued-retry",
      state: "retryQueued",
    });
    expect(turnBatches["active-merging"]).toBeUndefined();
    expect(turnBatches["active-closing"]).toBeUndefined();
    expect(turnBatches["completed-done"]).toBeUndefined();

    // dashboardUI accepts the deduplicated snapshot and rejects one without batchResults.items.
    panel.sessions.set(session, { csrf: token, expires: Date.now() + 60_000 });
    const ok = await dashboardUI(origin, async (url, options) =>
      panel.handle(new Request(url, options)),
    )(request());
    expect(ok.status).toBe(200);
    const missingBatchResults = await dashboardUI(origin, async () =>
      Response.json({
        csrf: token,
        prRepos: [],
        rows: [],
        worker: {},
        quota: {},
      }),
    )(request());
    expect(missingBatchResults.status).toBe(503);
  } finally {
    spy.mockRestore();
    processingSpy.mockRestore();
  }
});

test("panel.js grouped list only reuses batchResults in overview with projectMap and fetches full list + pagination outside overview", async () => {
  const worker = new Worker(new Queue());
  const repos = ["alpha", "beta"];
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    repos,
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const now = Date.now();
  for (let i = 1; i <= 8; i++) {
    worker.save(
      {
        repo: i % 2 === 0 ? "beta" : "alpha",
        id: `done-${i}`,
        attempt: 1,
        base_sha: "b".repeat(40),
        started: now - (20 - i) * 1000,
        state: "done",
        pr: 100 + i,
        items: [{ pr: i, head_sha: `${i}`.repeat(40).slice(0, 40), paths: [`src/d${i}.ts`] }],
      },
      "done",
    );
  }
  worker.save(
    {
      repo: "alpha",
      id: "active-1",
      attempt: 1,
      base_sha: "b".repeat(40),
      started: now - 2000,
      state: "checking",
      pr: 201,
      items: [{ pr: 21, head_sha: "a".repeat(40), paths: ["src/a1.ts"] }],
    },
    "checking",
  );
  worker.save(
    {
      repo: "beta",
      id: "active-2",
      attempt: 1,
      base_sha: "b".repeat(40),
      started: now - 1000,
      state: "merging",
      pr: 202,
      items: [{ pr: 22, head_sha: "c".repeat(40), paths: ["src/a2.ts"] }],
    },
    "merging",
  );

  const snap = panel.snapshot(token) as Record<string, any>;
  const source = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
  const start = source.indexOf("function batchView()");
  const end = source.indexOf("function listHeader(");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);

  const filterKeys = [
    "stage",
    "state",
    "eligibility",
    "base",
    "review",
    "level",
    "model",
    "verdict",
  ];
  const controls = new Map<string, { value: string }>(
    ["repo", "order", "search", ...filterKeys].map((id) => [id, { value: "" }]),
  );
  const $ = (id: string) => controls.get(id) ?? { value: "" };
  const mapFilters = ["search", "stage", "level", "model", "verdict"].map($);
  const state = {
    data: snap,
    loose: false,
    failedMap: false,
    processingFilter: "",
    page: 0,
    category: "",
    hash: "#procesamiento",
  };
  const api = new Function(
    "$",
    "mapFilters",
    "filterKeys",
    "integratedHash",
    "overview",
    "discardedSource",
    "state",
    `
    let data = state.data;
    let loose = state.loose;
    let failedMap = state.failedMap;
    let processingFilter = state.processingFilter;
    let page = state.page;
    let category = state.category;
    const location = { get hash() { return state.hash; } };
    const sync = () => {
      data = state.data;
      loose = state.loose;
      failedMap = state.failedMap;
      processingFilter = state.processingFilter;
      page = state.page;
      category = state.category;
    };
    ${source.slice(start, end)}
    return {
      batchView: () => { sync(); return batchView(); },
      canUseSnapshotList: (g) => { sync(); return canUseSnapshotList(g); },
      snapshotListPage: (g) => { sync(); return snapshotListPage(g); },
      buildListUrl: (g) => { sync(); return buildListUrl(g); },
    };
    `,
  )(
    $,
    mapFilters,
    filterKeys,
    "#prs-integrados",
    () => false,
    () => false,
    state,
  ) as {
    batchView: () => string;
    canUseSnapshotList: (groups: boolean) => boolean;
    snapshotListPage: (groups: boolean) => any;
    buildListUrl: (groups: boolean) => string;
  };

  // In overview with both batchResults and projectMap, snapshot reuse preserves active + done batches.
  expect(api.batchView()).toBe("overview");
  expect(api.canUseSnapshotList(true)).toBeTrue();
  const overviewPage = api.snapshotListPage(true);
  expect(overviewPage.running.map((b: { id: string }) => b.id)).toEqual(["active-2", "active-1"]);
  expect(overviewPage.items).toHaveLength(6);
  expect(overviewPage.total).toBe(8);

  // Without projectMap, partial batchResults must not be reused (would drop active batches).
  state.data = { ...snap, projectMap: undefined };
  expect(api.batchView()).toBe("overview");
  expect(api.canUseSnapshotList(true)).toBeFalse();
  const partialFallback = api.snapshotListPage(true);
  expect(partialFallback.items).toEqual([]);
  expect(partialFallback.total).toBe(0);
  const overviewFetchUrl = new URL(api.buildListUrl(true), origin);
  expect(overviewFetchUrl.pathname).toBe("/dashboard/batches");
  const overviewFetched = panel.listBatches(overviewFetchUrl.searchParams);
  expect(overviewFetched.running?.map((b) => b.id)).toEqual(["active-2", "active-1"]);
  expect(overviewFetched.items).toHaveLength(6);
  expect(overviewFetched.total).toBe(8);
  expect(overviewFetched.pages).toBe(2);

  // Outside overview (stage=active -> map=current), partial batchResults is never reused; query fetches active batches.
  state.data = snap;
  controls.get("stage")!.value = "active";
  expect(api.batchView()).toBe("current");
  expect(api.canUseSnapshotList(true)).toBeFalse();
  expect(api.snapshotListPage(true).items).toEqual([]);
  expect(api.snapshotListPage(true).total).toBe(0);
  const activeUrl = new URL(api.buildListUrl(true), origin);
  expect(activeUrl.searchParams.get("map")).toBe("current");
  const activeFetched = panel.listBatches(activeUrl.searchParams);
  expect(activeFetched.items.map((b) => b.id)).toEqual(["active-2", "active-1"]);
  expect(activeFetched.total).toBe(2);
  expect(activeFetched.pages).toBe(1);

  // Outside overview (failedMap -> map=failed), partial batchResults is never reused.
  controls.get("stage")!.value = "";
  state.failedMap = true;
  expect(api.batchView()).toBe("failed");
  expect(api.canUseSnapshotList(true)).toBeFalse();
  expect(api.snapshotListPage(true).items).toEqual([]);
  expect(api.snapshotListPage(true).total).toBe(0);

  // Outside overview with partial batchResults preserved (results view matching active + done),
  // snapshot reuse is rejected and /dashboard/batches paginates all 10 batches across 2 pages.
  state.failedMap = false;
  state.data = snap;
  controls.get("search")!.value = "-";
  expect(api.batchView()).toBe("results");
  expect(api.canUseSnapshotList(true)).toBeFalse();
  expect(api.snapshotListPage(true).items).toEqual([]);
  expect(api.snapshotListPage(true).total).toBe(0);
  const page0Url = new URL(api.buildListUrl(true), origin);
  expect(page0Url.pathname).toBe("/dashboard/batches");
  expect(page0Url.searchParams.get("map")).toBe("results");
  expect(page0Url.searchParams.get("page")).toBe("0");
  const page0 = panel.listBatches(page0Url.searchParams);
  expect(page0.items.map((b) => b.id)).toEqual([
    "active-2",
    "active-1",
    "done-8",
    "done-7",
    "done-6",
    "done-5",
  ]);
  expect(page0.total).toBe(10);
  expect(page0.pages).toBe(2);

  state.page = 1;
  const page1Url = new URL(api.buildListUrl(true), origin);
  expect(page1Url.pathname).toBe("/dashboard/batches");
  expect(page1Url.searchParams.get("map")).toBe("results");
  expect(page1Url.searchParams.get("page")).toBe("1");
  const page1 = panel.listBatches(page1Url.searchParams);
  expect(page1.items.map((b) => b.id)).toEqual(["done-4", "done-3", "done-2", "done-1"]);
  expect(page1.total).toBe(10);
  expect(page1.pages).toBe(2);
});

test("Tareas forwards repo filter, caches per-page ETags across 304s, invalidates on repo switch and shrink, and reacts to shared activity offline state", async () => {
  const pending = "Pendiente de verificación antes de enviarlo a la rutina de Claude.";
  const appRows = Array.from({ length: 3 }, (_, i) => ({
    ...taskPR(i + 1, "eligible", pending),
    repo: "app",
  }));
  const idleRows = Array.from({ length: 2 }, (_, i) => ({
    ...taskPR(i + 10, "eligible", pending),
    repo: "idle",
  }));
  const view = await tasksView([...appRows, ...idleRows], {
    initialRepo: "app",
    withEtags: true,
  });

  // Initial load forwards repo=app, sends no If-None-Match, and makes 0 /dashboard/activity calls.
  expect(view.requests).toEqual(["/dashboard/prs?category=open&pageSize=50&page=0&repo=app"]);
  expect(view.requestHeaders).toEqual([null]);
  expect(view.jsonParses()).toBe(1);
  expect(view.byState("wait")).toContain("#1");

  // Repeat poll sends If-None-Match and receives 304 with 0 additional JSON parses.
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(2);
  expect(view.requestHeaders[1]).toBe('W/"v1:app:p0:n1"');
  expect(view.jsonParses()).toBe(1);

  // Switching repo clears cached page ETags and reloads immediately for the new repo.
  view.repoEl.value = "idle";
  view.panel.display();
  await Bun.sleep(5);
  expect(view.requests[2]).toBe("/dashboard/prs?category=open&pageSize=50&page=0&repo=idle");
  expect(view.requestHeaders[2]).toBeNull();
  expect(view.jsonParses()).toBe(2);
  expect(view.byState("wait")).toContain("#10");

  // Switching to all repos fetches 2 pages, then shrinking to 1 page invalidates page 1's ETag.
  view.repoEl.value = "";
  view.panel.display();
  await Bun.sleep(5);
  expect(view.requests.slice(3, 5)).toEqual([
    "/dashboard/prs?category=open&pageSize=50&page=0",
    "/dashboard/prs?category=open&pageSize=50&page=1",
  ]);
  expect(view.requestHeaders.slice(3, 5)).toEqual([null, null]);

  // Shrink from 2 pages to 1 page on version 2.
  view.state.pages = 1;
  view.state.version = 2;
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests[5]).toBe("/dashboard/prs?category=open&pageSize=50&page=0");
  expect(view.requestHeaders[5]).toBe('W/"v1:*:p0:n2"');

  // Growing back to 2 pages on version 3 must NOT send the stale page-1 ETag from version 1.
  view.state.pages = 2;
  view.state.version = 3;
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests.slice(6, 8)).toEqual([
    "/dashboard/prs?category=open&pageSize=50&page=0",
    "/dashboard/prs?category=open&pageSize=50&page=1",
  ]);
  expect(view.requestHeaders[6]).toBe('W/"v2:*:p0:n1"');
  expect(view.requestHeaders[7]).toBeNull();

  // Shared activity poller going offline propagates taskAlert banner with last known timestamp.
  view.notifyActivity({ offline: true });
  expect(view.text()).toContain("Sin conexión");
  expect(view.text()).toContain("No se pudo leer el estado del worker");
  expect(view.text()).toContain("Lo que ves es de las 20:00. Se vuelve a consultar solo.");

  // Recovery clears the offline banner without direct /dashboard/activity calls.
  view.notifyActivity({ offline: false, at: Date.now() });
  expect(view.text()).not.toContain("No se pudo leer el estado del worker");
  expect(view.requests.some((r) => r.startsWith("/dashboard/activity"))).toBe(false);
});

test("Tareas keeps the failed source timestamp when the other source keeps succeeding", async () => {
  const realDateNow = Date.now;
  const formatUtcTime = (stamp: number) =>
    new Intl.DateTimeFormat("es-AR", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(stamp));
  let now = Date.UTC(2026, 0, 1, 10, 0, 0);
  Date.now = () => now;
  try {
    const view = await tasksView(
      [taskPR(1, "eligible", "Pendiente de verificación antes de enviarlo a la rutina de Claude.")],
      { initialRepo: "app", withEtags: true, timeOfDay: formatUtcTime },
    );

    // Activity goes offline after the 10:00 reading.
    view.notifyActivity({ offline: true });
    expect(view.text()).toContain("Lo que ves es de las 10:00. Se vuelve a consultar solo.");

    // Repeated successful task polls at 10:05, 10:10, and 10:15 must NOT advance the alert time.
    for (const [minute, forbidden] of [
      [5, "10:05"],
      [10, "10:10"],
      [15, "10:15"],
    ] as const) {
      now = Date.UTC(2026, 0, 1, 10, minute, 0);
      view.timers.shift()?.();
      await Bun.sleep(5);
      expect(view.text()).toContain("Lo que ves es de las 10:00. Se vuelve a consultar solo.");
      expect(view.text()).not.toContain(forbidden);
    }

    // If tasks also fail at 10:20, the alert must still reflect the oldest failed source (10:00).
    now = Date.UTC(2026, 0, 1, 10, 20, 0);
    view.state.failRows = true;
    view.timers.shift()?.();
    await Bun.sleep(5);
    expect(view.text()).toContain("Lo que ves es de las 10:00. Se vuelve a consultar solo.");
    expect(view.text()).not.toContain("10:15");

    // Recovery of both sources at 10:25 clears the alert.
    now = Date.UTC(2026, 0, 1, 10, 25, 0);
    view.state.failRows = false;
    view.notifyActivity({ offline: false, at: now });
    await Bun.sleep(5);
    expect(view.text()).not.toContain("No se pudo leer el estado del worker");

    // Symmetric case: tasks fail at 10:30 while activity keeps succeeding at 10:35 and 10:40.
    now = Date.UTC(2026, 0, 1, 10, 30, 0);
    view.state.failRows = true;
    view.timers.shift()?.();
    await Bun.sleep(5);
    expect(view.text()).toContain("Lo que ves es de las 10:25. Se vuelve a consultar solo.");

    for (const [minute, forbidden] of [
      [35, "10:35"],
      [40, "10:40"],
    ] as const) {
      now = Date.UTC(2026, 0, 1, 10, minute, 0);
      view.notifyActivity({ offline: false, at: now });
      expect(view.text()).toContain("Lo que ves es de las 10:25. Se vuelve a consultar solo.");
      expect(view.text()).not.toContain(forbidden);
    }
  } finally {
    Date.now = realDateNow;
  }
});

test("GET /dashboard/data retains currentBatches for pre-migration stitch-ui and omits it for x-stitch-snapshot: 2", async () => {
  const worker = new Worker(new Queue());
  const now = Date.now();
  for (let i = 1; i <= 8; i++) {
    worker.save(
      {
        repo: i % 2 === 1 ? "alpha" : "beta",
        id: `compat-done-${i}`,
        attempt: 1,
        base_sha: "c".repeat(40),
        started: now - (11 - i) * 10_000,
        state: "done",
        pr: 20 + i,
        items: [{ pr: i, head_sha: "d".repeat(40), paths: [`src/b${i}.ts`] }],
      },
      "done",
    );
  }
  worker.save(
    {
      repo: "alpha",
      id: "compat-active-1",
      attempt: 1,
      base_sha: "a".repeat(40),
      started: now - 20_000,
      state: "checking",
      items: [{ pr: 11, head_sha: "b".repeat(40), paths: ["src/a1.ts"] }],
    },
    "checking",
  );
  worker.save(
    {
      repo: "beta",
      id: "compat-active-2",
      attempt: 1,
      base_sha: "a".repeat(40),
      started: now - 10_000,
      state: "merging",
      items: [{ pr: 12, head_sha: "b".repeat(40), paths: ["src/a2.ts"] }],
    },
    "merging",
  );
  worker.save(
    {
      repo: "alpha",
      id: "compat-hold-recoverable",
      attempt: 1,
      base_sha: "a".repeat(40),
      started: now - 5_000,
      state: "hold",
      session: "cse_compat_session",
      items: [{ pr: 13, head_sha: "b".repeat(40), paths: ["src/a3.ts"] }],
    },
    "hold",
    "Missing files in batch",
    { code: "missing_files" },
  );
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    ["alpha", "beta"],
    ["alpha", "beta"],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  panel.sessions.set(session, { csrf: token, expires: now + 60_000 });

  const spy = spyOn(dashboardQuery, "queryBatches");
  try {
    // 1. Updated stitch-ui / panel.js request (x-stitch-snapshot: 2) runs only the single
    //    overview query and omits currentBatches.
    const v2Res = await panel.handle(
      new Request(origin + "/dashboard/data", {
        headers: {
          cookie,
          accept: "application/json",
          "x-stitch-snapshot": "2",
        },
      }),
    );
    expect(v2Res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[2]?.toString()).toBe("latest=1&map=overview");
    const v2Etag = v2Res.headers.get("etag");
    expect(v2Etag).toBeTruthy();
    const v2Data = (await v2Res.json()) as Record<string, unknown>;
    expect("currentBatches" in v2Data).toBeFalse();
    expect("currentBatchesTotal" in v2Data).toBeFalse();

    // 2. Legacy stitch-ui / open browser tab request (no x-stitch-snapshot header) preserves
    //    the original latest=1 query: first page of 6 batches, total of 11 (1 hold + 2 active + 8 done),
    //    pre-computed recoveryEligibility on recoverable batches, and must not receive a cross-version 304
    //    when sending the v2 ETag.
    const legacyRes = await panel.handle(
      new Request(origin + "/dashboard/data", {
        headers: { cookie, accept: "application/json", "if-none-match": v2Etag! },
      }),
    );
    expect(legacyRes.status).toBe(200);
    const legacyEtag = legacyRes.headers.get("etag");
    expect(legacyEtag).toBeTruthy();
    expect(legacyEtag).not.toBe(v2Etag);
    const legacyData = (await legacyRes.json()) as Record<string, unknown>;
    expect(Array.isArray(legacyData.currentBatches)).toBeTrue();
    const legacyBatches = legacyData.currentBatches as Array<{
      id: string;
      message?: string;
      reason?: { code: string };
      recoveryEligibility?: { eligible: boolean; timeout?: boolean };
    }>;
    expect(legacyBatches).toHaveLength(6);
    expect(legacyBatches.map((b) => b.id)).toEqual([
      "compat-hold-recoverable",
      "compat-active-2",
      "compat-active-1",
      "compat-done-8",
      "compat-done-7",
      "compat-done-6",
    ]);
    expect(legacyBatches[0]?.message).toBe("Missing files in batch");
    expect(legacyBatches[0]?.reason).toEqual({ code: "missing_files" });
    expect(legacyBatches[0]?.recoveryEligibility).toEqual({ eligible: true });
    expect(legacyBatches[3]?.recoveryEligibility).toBeUndefined();
    expect(legacyData.currentBatchesTotal).toBe(11);

    // 3. Matching v2 ETag returns 304 Not Modified, and sending legacy ETag with v2 header returns 200.
    const v2NotModified = await panel.handle(
      new Request(origin + "/dashboard/data", {
        headers: {
          cookie,
          accept: "application/json",
          "x-stitch-snapshot": "2",
          "if-none-match": v2Etag!,
        },
      }),
    );
    expect(v2NotModified.status).toBe(304);

    const v2WithLegacyEtag = await panel.handle(
      new Request(origin + "/dashboard/data", {
        headers: {
          cookie,
          accept: "application/json",
          "x-stitch-snapshot": "2",
          "if-none-match": legacyEtag!,
        },
      }),
    );
    expect(v2WithLegacyEtag.status).toBe(200);

    // 4. Updated dashboardUI works against both legacy worker snapshots (with currentBatches)
    //    and v2 worker snapshots (without currentBatches).
    const renderAgainstLegacyWorker = dashboardUI(origin, async () => Response.json(legacyData));
    expect((await renderAgainstLegacyWorker(request())).status).toBe(200);

    const renderAgainstV2Worker = dashboardUI(origin, async (url, options) => {
      return panel.handle(new Request(url, options));
    });
    const v2HtmlRes = await renderAgainstV2Worker(request());
    expect(v2HtmlRes.status).toBe(200);
    expect(await v2HtmlRes.text()).not.toContain('"currentBatches"');
  } finally {
    spy.mockRestore();
  }
});

test("settings modal CSS top-aligns settings-grid fields and adds subtle scroll cues", () => {
  const css = uiText("panel.css");
  expect(css).toMatch(/\.settings-grid\s*\{[^}]*align-items:\s*start;/s);
  expect(css).toMatch(/\.settings-grid\s+\.setting\s*\{[^}]*align-content:\s*start;/s);
  expect(css).toMatch(
    /\.dialog-body\s*\{[^}]*scrollbar-width:\s*thin;[^}]*scrollbar-color:\s*var\(--border\)\s+transparent;/s,
  );
  expect(css).toMatch(
    /\.service-panel:not\(\[hidden\]\)\s*\{[^}]*scrollbar-width:\s*thin;[^}]*scrollbar-color:\s*var\(--border\)\s+transparent;/s,
  );
  expect(css).toMatch(
    /\.dialog-body:not\(:has\(\.resolution-panel\s+\.dialog-actions\)\)::after,\s*\.service-panel:not\(\[hidden\]\):not\(:has\(\.review-controls\)\)::after\s*\{[^}]*position:\s*sticky;[^}]*pointer-events:\s*none;/s,
  );
  expect(css).toMatch(
    /@media\s*\(max-height:\s*560px\)\s*\{[\s\S]*dialog\s+\.dialog-body:not\(:has\(\.resolution-panel\s+\.dialog-actions\)\)::after,\s*dialog\s+\.service-panel:not\(\[hidden\]\):not\(:has\(\.review-controls\)\)::after\s*\{\s*display:\s*none;\s*\}/,
  );
});

test("service modal titleForTab keeps Configuración on projects, limits, and pause tabs", () => {
  const js = uiText("panel.js");
  const match = js.match(/const titleForTab = \(id\) => ([^;]+);/);
  expect(match).not.toBeNull();
  const titleForTab = new Function("id", `return (${match?.[1]});`) as (id: string) => string;
  expect(titleForTab("status")).toBe("Estado del servicio");
  expect(titleForTab("projects")).toBe("Configuración");
  expect(titleForTab("limits")).toBe("Configuración");
  expect(titleForTab("pause")).toBe("Configuración");
});
