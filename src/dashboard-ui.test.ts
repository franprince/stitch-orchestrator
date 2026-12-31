import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { dashboardUI } from "./dashboard-ui";
import { GitHubLogin } from "./oauth";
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
    expect(options.headers).toEqual({ cookie, accept: "application/json" });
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
        currentBatches: [],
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
async function tasksView(rows: any[], { rollout, loops = [], background = [] }: any = {}) {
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
  const state = { open: true };
  const requests: string[] = [];
  const timers: (() => void)[] = [];
  const healthCalls: unknown[] = [];
  const now = Date.now();
  const activity = {
    worker: { state: "active", updated: new Date(now).toISOString() },
    usage: { background },
    loops,
  };
  const scope: Record<string, unknown> = {
    data: {
      quota: { busySeconds: 30, usedTurns: 1, parallelBatches: 4 },
      prRepos: ["app", "idle"],
      rollout,
    },
    document: { hidden: false, activeElement: null },
    tasksView: () => state.open,
    $: (id: string) => (id === "repo" ? { value: "" } : view),
    el: (_tag: string, className = "", ...children: any[]) => node(className, ...children),
    div: node,
    span: node,
    svg: () => node(),
    icon: () => "",
    link: (_repo: string, _pr: number, ...children: any[]) => node("", ...children),
    githubLink: (repo: string, path: string, className: string, ...children: any[]) =>
      Object.assign(node(className, ...children), {
        href: "https://github.com/franprince/" + repo + path,
      }),
    button: (className: string, _label: string, click: unknown, ...children: any[]) =>
      Object.assign(node(className, ...children), { onclick: click }),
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
    timeOfDay: () => "20:00",
    dependabotStates: {},
    captureFocusTarget: () => null,
    restoreFocusIfUnfocused() {},
    setTimeout: (fn: () => void) => timers.push(fn),
    fetchDashboard: async (path: string) => {
      requests.push(path);
      if (path === "/dashboard/activity") return Response.json(activity);
      const at = Number(new URL(path, origin).searchParams.get("page"));
      return Response.json({ items: rows.slice(at * 50, at * 50 + 50), pages: 2 });
    },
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
    state,
    requests,
    timers,
    healthCalls,
    find,
    text: () => clean(view),
    lane: (name: string) => clean(find((n) => n.id === "task-lane-" + name)[0]),
    rows: () => find((n) => n.className.startsWith("task-row")).map(clean),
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
  expect(view.lane("work")).toContain("Stitch escribe código 8 min desde el último avance");
  expect(view.lane("work")).toContain("#7");
  expect(view.lane("work")).not.toContain("Vinculada");
  expect(view.lane("you")).toContain("Cambia pagos Cuando decidas");
  expect(view.lane("wait")).toContain("Aprobado, espera CI ~30 s próximo intento");
  expect(view.lane("wait")).toContain("El worker verifica el lote antes de correr el CI.");
  expect(view.lane("change")).toContain("Espera un commit de Stitch Sin hora");
  // Reasons the view does not know are shown as written.
  expect(view.lane("change")).toContain("Motivo nuevo <b>del worker</b>.");
  // PRs of one project with the same blocker share a row.
  const waiting = view.rows().filter((row) => row.includes("Espera al #1 Después"));
  expect(waiting).toHaveLength(1);
  expect(waiting[0]).toContain("#2");
  expect(waiting[0]).toContain("#3");
  expect(view.steps()).toContain("CI · Aprobado, espera CI");
  expect(view.steps()).toContain("Código · Stitch escribe código");
  expect(view.text()).toContain("Sin tareas: idle.");
});

test("Tareas reports a closed queue with its latest reopening time", async () => {
  const update = { sha: "b".repeat(40), projects: ["app"], drain: Date.now() - 1_200_000 };
  const closed = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...update, phase: "draining" },
  });
  expect(closed.text()).toContain("Hasta 40 min");
  expect(closed.text()).toContain("Espera que termine app. Si no puede, vuelve a las 20:00.");
  expect(closed.text()).toContain("Posponer 1 h");
  expect(closed.lane("wait")).toContain("40 min como máximo · cola cerrada");
  const deploying = await tasksView([taskPR(1, "blocked", approved)], {
    rollout: { ...update, phase: "deploying" },
  });
  expect(deploying.lane("wait")).toContain("Al actualizarse cola cerrada");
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
  expect(view.lane("wait")).toContain("Ver 57 más");
  // The reviewer's name comes from the worker's reason.
  expect(view.lane("wait")).toContain("se lo manda a Claude, que tiene hasta 1 h.");
  expect(view.requests).toHaveLength(3);
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(6);
  view.state.open = false;
  view.timers.shift()?.();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(6);
  expect(view.timers).toHaveLength(0);
});
