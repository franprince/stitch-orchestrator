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
async function tasksView(
  rows: any[],
  { rollout, loops = [], background = [], fetchDashboard: customFetch }: any = {},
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
  const state = { open: true };
  const requests: string[] = [];
  const timers: (() => void)[] = [];
  const clearedTimers: number[] = [];
  const now = Date.now();
  const activity = {
    worker: { state: "active", updated: new Date(now).toISOString() },
    usage: { background },
    loops,
  };
  const defaultFetch = async (path: string) => {
    requests.push(path);
    if (path === "/dashboard/activity") return Response.json(activity);
    const at = Number(new URL(path, origin).searchParams.get("page"));
    return Response.json({ items: rows.slice(at * 50, at * 50 + 50), pages: 2 });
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
    svg: (_tag: string, attrs: Record<string, unknown> = {}) => {
      const n = node(String(attrs.class ?? ""));
      Object.assign(n.attrs, attrs);
      return n;
    },
    icon: () => "",
    link: (_repo: string, _pr: number, ...children: any[]) => node("", ...children),
    button: (className: string, _label: string, click: () => void, ...children: any[]) => {
      const b = node(className, ...children);
      b.onclick = click;
      return b;
    },
    workerForm: () => node("form"),
    stopped: () => false,
    plural: (n: number, one: string, many: string) => (n === 1 ? one : many),
    timeOfDay: () => "20:00",
    dependabotStates: {},
    captureFocusTarget: () => null,
    restoreFocusIfUnfocused() {},
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: (id: number) => clearedTimers.push(id),
    fetchDashboard: customFetch
      ? async (path: string) => {
          requests.push(path);
          return customFetch(path);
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
    state,
    requests,
    timers,
    clearedTimers,
    find,
    clean,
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

test("Tareas shows Reintentar on feed failure, disables while loading, and recovers on retry", async () => {
  let fail = true;
  let release: (() => void) | null = null;
  let hold = false;
  const rows = [taskPR(1, "blocked", approved)];
  const view = await tasksView(rows, {
    fetchDashboard: async (path: string) => {
      if (hold && path === "/dashboard/activity") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      if (fail) return new Response("boom", { status: 503 });
      if (path === "/dashboard/activity") {
        return Response.json({
          worker: { state: "active", updated: new Date().toISOString() },
          usage: { background: [] },
          loops: [],
        });
      }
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
  expect(view.lane("wait")).toContain("#1");
});

test("Tareas toggles Ver N más to Ver menos and back while preserving focus key and connector math", async () => {
  const pending = "Pendiente de verificación antes de enviarlo a la rutina de Claude.";
  const view = await tasksView(
    Array.from({ length: 5 }, (_, i) => taskPR(i + 1, "eligible", pending)),
  );
  const toggleBtn = () => view.find((n) => n.className === "task-source task-more")[0];
  const mergeSvg = () => view.find((n) => n.className === "task-merge")[0];

  expect(toggleBtn()).toBeDefined();
  expect(view.clean(toggleBtn())).toBe("Ver 2 más");
  const focusKey = toggleBtn().dataset.focusKey;
  expect(focusKey).toMatch(/^task:more:/);
  expect(mergeSvg().children).toHaveLength(4);
  expect(view.lane("wait")).not.toContain("#4");
  expect(view.lane("wait")).not.toContain("#5");

  // Expanding shows all 5 PRs plus Ver menos with the same focusKey and 6 merge paths.
  toggleBtn().onclick();
  expect(view.clean(toggleBtn())).toBe("Ver menos");
  expect(toggleBtn().dataset.focusKey).toBe(focusKey);
  expect(mergeSvg().children).toHaveLength(6);
  expect(view.lane("wait")).toContain("#4");
  expect(view.lane("wait")).toContain("#5");

  // Collapsing returns to 3 PRs plus Ver 2 más and 4 merge paths.
  toggleBtn().onclick();
  expect(view.clean(toggleBtn())).toBe("Ver 2 más");
  expect(toggleBtn().dataset.focusKey).toBe(focusKey);
  expect(mergeSvg().children).toHaveLength(4);
  expect(view.lane("wait")).not.toContain("#4");
  expect(view.lane("wait")).not.toContain("#5");
});

test("Tareas reload() bypasses the 5-second throttle and resets the 10-second polling timer", async () => {
  const view = await tasksView([taskPR(1, "blocked", approved)]);
  expect(view.requests).toHaveLength(3);
  expect(view.timers).toHaveLength(1);
  expect(view.clearedTimers).toHaveLength(0);

  // display() within 5 seconds is throttled.
  view.panel.display();
  await Bun.sleep(5);
  expect(view.requests).toHaveLength(3);

  // reload() bypasses the throttle, clears the previous timer, and schedules a fresh one.
  await view.panel.reload();
  expect(view.requests).toHaveLength(6);
  expect(view.clearedTimers).toEqual([1]);
  expect(view.timers).toHaveLength(2);
});

test("refresh() reloads #tareas on manual refresh and visibilitychange even on 304 responses", async () => {
  const source = await Bun.file(new URL("./ui/panel.js", import.meta.url)).text();
  const refreshStart = source.indexOf("async function refresh(");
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
  const scheduled: { fn: () => void; ms: number }[] = [];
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
    pendingRefresh: false,
    refreshing: false,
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
      scheduled.push({ fn, ms });
      return scheduled.length;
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
  expect(scheduled).toHaveLength(0);
  expect(releaseReload).not.toBeNull();

  releaseReload!();
  await manualPromise;
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0]!.ms).toBe(500);
  scheduled.shift()!.fn();
  expect(refreshBtn.getAttribute("aria-busy")).toBeNull();

  // Tab refocus (visibilitychange calls refresh() with default args) must also reload tasksPanel on 304.
  holdReload = false;
  await refresh();
  expect(dataFetches).toBe(2);
  expect(reloadCount).toBe(2);

  // 60s background auto-refresh must NOT trigger tasksPanel.reload().
  await refresh({ auto: true });
  expect(dataFetches).toBe(3);
  expect(reloadCount).toBe(2);
});
