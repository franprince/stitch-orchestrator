import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { uiText } from "./ui/frame";
import { Worker } from "./worker";

const scriptBundle = [
  uiText("classification.js"),
  uiText("batch-map.js"),
  uiText("loops.js"),
  uiText("selector.js"),
  uiText("processing.js"),
  uiText("resolution.js"),
  uiText("unblock.js"),
  uiText("reasons.js"),
  uiText("panel.js"),
].join("\n");

function collectNodes(root: any, predicate: (node: any) => boolean): any[] {
  const out: any[] = [];
  if (!root || typeof root !== "object") return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children ?? []) out.push(...collectNodes(child, predicate));
  return out;
}

function createRolloutPanelHarness(initialData: Record<string, any>) {
  const elements = new Map<string, any>();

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

  function makeElement(id = "", tag = "div") {
    const attrs = new Map<string, string>();
    const options: any[] = [];
    const el: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      value: "",
      href: "",
      name: "",
      type: "",
      open: false,
      hidden: false,
      disabled: false,
      checked: false,
      isConnected: true,
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      classList: makeClassList(),
      parentElement: { hidden: false },
      children: [] as any[],
      options,
      selectedOptions: [{ text: "", value: "" }] as any[],
      add(opt: any) {
        options.push(opt);
        this.children.push(opt);
      },
      replaceChildren(...nodes: any[]) {
        this.children = [];
        this.append(...nodes);
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n === null || n === undefined || n === false) continue;
          if (typeof n === "string" || typeof n === "number") {
            this.children.push({ textContent: String(n), children: [] });
          } else {
            if (this.tagName === "SELECT" && n.tagName === "OPTION") options.push(n);
            this.children.push(n);
          }
        }
      },
      appendChild(n: any) {
        this.append(n);
        return n;
      },
      insertBefore(n: any) {
        this.append(n);
        return n;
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
      addEventListener() {},
      removeEventListener() {},
      querySelector(sel: string) {
        if (sel === '.service-tab[aria-selected="true"]') {
          return (
            collectNodes(
              this,
              (n) =>
                typeof n.className === "string" &&
                n.className.split(/\s+/).includes("service-tab") &&
                n.getAttribute?.("aria-selected") === "true",
            )[0] ?? null
          );
        }
        if (sel === ".dismiss" || sel === ".summary-toggle" || sel === '[value="closed"]') {
          return makeElement(`${id}:${sel}`, sel === '[value="closed"]' ? "option" : "button");
        }
        return null;
      },
      querySelectorAll() {
        return [];
      },
      closest() {
        return null;
      },
      focus() {},
      setCustomValidity() {},
      validity: { valid: true },
      get firstElementChild() {
        return this.children[0] ?? { textContent: "" };
      },
      get lastElementChild() {
        return this.children[this.children.length - 1] ?? { textContent: "" };
      },
      get valueAsNumber() {
        return Number(this.value);
      },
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
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
    };
    return el;
  }

  function getEl(id: string) {
    let el = elements.get(id);
    if (!el) {
      const tag =
        id === "repo" || id === "state" || id === "pr-batch" || id === "pr-state"
          ? "select"
          : id === "detail" || id === "help"
            ? "dialog"
            : "div";
      el = makeElement(id, tag);
      if (id === "dashboard-data") el.textContent = JSON.stringify(initialData);
      elements.set(id, el);
    }
    return el;
  }

  const document: any = {
    body: makeElement("body", "body"),
    documentElement: makeElement("html", "html"),
    activeElement: null,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeElement("", tag),
    createElementNS: (_ns: string, tag: string) => makeElement("", tag),
    createTextNode: (text: string) => ({ textContent: String(text), children: [] }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const locationObj: any = {
    origin: "https://stitch.franprince.dev",
    pathname: "/dashboard",
    search: "",
    hash: "",
    href: "https://stitch.franprince.dev/dashboard",
    reload() {},
  };
  const historyObj: any = {
    replaceState(_s: any, _t: string, url: string) {
      const u = new URL(url, locationObj.origin);
      locationObj.pathname = u.pathname;
      locationObj.search = u.search;
      locationObj.hash = u.hash;
      locationObj.href = u.href;
    },
    pushState(_s: any, _t: string, url: string) {
      this.replaceState(_s, _t, url);
    },
  };
  const windowObj: any = {
    location: locationObj,
    history: historyObj,
    innerWidth: 1440,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeOption {
    tagName = "OPTION";
    constructor(
      public text: string,
      public value: string,
    ) {}
  }

  class FakeFormData {
    [Symbol.iterator]() {
      return [][Symbol.iterator]();
    }
  }

  const defaultFetch = async (url: string) => {
    const u = new URL(url, locationObj.origin);
    if (u.pathname === "/dashboard/batches" || u.pathname === "/dashboard/prs") {
      return Response.json({ items: [], total: 0, page: 1, pages: 1, counts: {} });
    }
    return Response.json(initialData);
  };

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
    `${scriptBundle}\nreturn { rolloutAlert, showStatus, healthDetail };`,
  );

  const state = structuredClone(initialData);
  const api = fn(
    state,
    document,
    windowObj,
    locationObj,
    historyObj,
    defaultFetch,
    FakeFormData,
    FakeOption,
    { escape: (s: string) => s },
    () => 0,
    () => {},
    () => 0,
  );

  return { elements, api, data: state };
}

function baseSnapshot(overrides: Record<string, any> = {}) {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    ["app"],
    ["app"],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const snap = panel.snapshot("csrf-rollout-test") as Record<string, any>;
  snap.worker = { healthy: true, state: "active", updated: "2026-12-30T12:00:00.000Z" };
  snap.stamps = [{ repo: "app", stamp: "2026-12-30T12:00:00.000Z" }];
  snap.sync = [{ repo: "app", state: "ok" }];
  snap.stopped = [];
  snap.quota = { ...snap.quota, limit: 10, used: 2, remaining: 8, paused: false };
  return {
    ...snap,
    ...overrides,
    ...(overrides.quota ? { quota: { ...snap.quota, ...overrides.quota } } : {}),
  };
}

const sampleRollout = (phase: string) => ({
  repo: "stitch-orchestrator",
  live: "a".repeat(40),
  sha: "b".repeat(40),
  count: 3,
  phase,
  projects: ["app"],
  since: "2026-12-30T11:30:00.000Z",
  drain: Date.parse("2026-12-30T12:30:00.000Z"),
  postpone: Date.parse("2026-12-30T13:00:00.000Z"),
});

test("showStatus applies pink/orange header alert classes for degraded rollouts and clears them on normal phases", () => {
  const h = createRolloutPanelHarness(baseSnapshot({ rollout: sampleRollout("reverted") }));
  const worker = h.elements.get("worker");
  const label = h.elements.get("worker-label");

  // Reverted rollout uses pink severity class on #worker.
  expect(worker.classList.contains("rollout-pink")).toBe(true);
  expect(worker.classList.contains("rollout-orange")).toBe(false);
  expect(worker.classList.contains("limited")).toBe(false);
  expect(label.textContent).toBe("Actualización revertida");
  expect(worker.title).toContain("Actualización revertida");

  // Switching to offline replaces pink with orange on the same header element.
  h.data.rollout = sampleRollout("offline");
  h.api.showStatus();
  expect(worker.classList.contains("rollout-orange")).toBe(true);
  expect(worker.classList.contains("rollout-pink")).toBe(false);
  expect(worker.classList.contains("limited")).toBe(false);
  expect(label.textContent).toBe("Controlador sin respuesta");
  expect(worker.title).toContain("Controlador sin respuesta");

  // Returning to any normal rollout phase removes both header alert classes.
  for (const phase of ["pending", "postponed", "draining", "deploying"]) {
    h.data.rollout = sampleRollout("reverted");
    h.api.showStatus();
    expect(worker.classList.contains("rollout-pink")).toBe(true);

    h.data.rollout = sampleRollout(phase);
    h.api.showStatus();
    expect(worker.classList.contains("rollout-pink")).toBe(false);
    expect(worker.classList.contains("rollout-orange")).toBe(false);
    expect(worker.classList.contains("limited")).toBe(false);
    expect(label.textContent).toBe("Actualización del worker");
  }

  // Clearing rollout completely also leaves #worker without alert classes.
  h.data.rollout = sampleRollout("offline");
  h.api.showStatus();
  expect(worker.classList.contains("rollout-orange")).toBe(true);
  h.data.rollout = null;
  h.api.showStatus();
  expect(worker.classList.contains("rollout-pink")).toBe(false);
  expect(worker.classList.contains("rollout-orange")).toBe(false);
  expect(worker.classList.contains("limited")).toBe(false);
  expect(label.textContent).toBe("Worker activo");

  // Higher-priority limited state keeps .limited without overriding its color with rollout-pink.
  h.data.stopped = ["app"];
  h.data.rollout = sampleRollout("reverted");
  h.api.showStatus();
  expect(worker.classList.contains("limited")).toBe(true);
  expect(worker.classList.contains("rollout-pink")).toBe(false);
  expect(worker.classList.contains("rollout-orange")).toBe(false);
  expect(label.textContent).toBe("Pausa parcial");

  // Panel CSS maps #worker rollout-pink to var(--pink) and rollout-orange to var(--orange).
  const css = uiText("panel.css");
  expect(css).toMatch(/#worker\.rollout-pink\s*\{[^}]*color:\s*var\(--pink\)/);
  expect(css).toMatch(/#worker:is\([^)]*\.rollout-orange[^)]*\)\s*\{[^}]*color:\s*var\(--orange\)/);
  const workspace = uiText("workspace.css");
  expect(workspace).toMatch(
    /#worker:is\([^)]*\.rollout-orange[^)]*\) \.dot,[^}]*color:\s*var\(--orange\)/,
  );
  expect(workspace).toMatch(
    /#worker\.rollout-pink \.dot,\s*#hero-worker\.rollout-pink \.dot\s*\{[^}]*color:\s*var\(--pink\)/,
  );
});

test("healthDetail highlights Estado tab and prioritizes status for reverted and offline rollouts", () => {
  for (const [phase, rolloutClass] of [
    ["reverted", "rollout-pink"],
    ["offline", "rollout-orange"],
  ] as const) {
    const h = createRolloutPanelHarness(
      baseSnapshot({
        rollout: sampleRollout(phase),
        stopped: ["app"],
        quota: { limit: 10, used: 10, remaining: 0, paused: false },
      }),
    );
    h.api.healthDetail();
    const detailContent = h.elements.get("detail-content");
    const statusTab = collectNodes(detailContent, (n) => n.id === "service-tab-status")[0];
    const pauseTab = collectNodes(detailContent, (n) => n.id === "service-tab-pause")[0];
    const limitsTab = collectNodes(detailContent, (n) => n.id === "service-tab-limits")[0];
    expect(statusTab.getAttribute("aria-selected")).toBe("true");
    expect(pauseTab.getAttribute("aria-selected")).toBe("false");
    expect(limitsTab.getAttribute("aria-selected")).toBe("false");

    const dot = collectNodes(statusTab, (n) => n.className === "tab-dot")[0];
    expect(dot).toBeDefined();
    expect(dot.getAttribute("aria-label")).toBe("Alerta activa");

    const rolloutForm = collectNodes(
      detailContent,
      (n) => typeof n.className === "string" && n.className.includes("rollout-controls"),
    )[0];
    expect(rolloutForm.className).toContain(rolloutClass);

    // Explicit tab option still overrides default status prioritization.
    h.elements.get("detail").open = false;
    h.api.healthDetail({ tab: "pause" });
    const pauseAfterExplicit = collectNodes(
      h.elements.get("detail-content"),
      (n) => n.id === "service-tab-pause",
    )[0];
    expect(pauseAfterExplicit.getAttribute("aria-selected")).toBe("true");
  }
});

test("healthDetail keeps normal rollout phases free of alert dots and severity classes", () => {
  const h = createRolloutPanelHarness(
    baseSnapshot({
      rollout: sampleRollout("draining"),
      stopped: ["app"],
    }),
  );
  h.api.healthDetail();
  const detailContent = h.elements.get("detail-content");
  const statusTab = collectNodes(detailContent, (n) => n.id === "service-tab-status")[0];
  const pauseTab = collectNodes(detailContent, (n) => n.id === "service-tab-pause")[0];
  expect(pauseTab.getAttribute("aria-selected")).toBe("true");
  expect(collectNodes(statusTab, (n) => n.className === "tab-dot")).toEqual([]);
  const rolloutForm = collectNodes(
    detailContent,
    (n) => typeof n.className === "string" && n.className.includes("rollout-controls"),
  )[0];
  expect(rolloutForm.className).toBe("rollout-controls");
});

test("healthDetail colors the Worker label using each degraded rollout alert severity", () => {
  for (const [phase, expectedColor, expectedLabel] of [
    ["reverted", "pink", "Actualización revertida"],
    ["offline", "orange", "Controlador sin respuesta"],
  ] as const) {
    const h = createRolloutPanelHarness(baseSnapshot({ rollout: sampleRollout(phase) }));
    h.api.healthDetail();
    const statusPanel = collectNodes(
      h.elements.get("detail-content"),
      (n) => n.id === "service-panel-status",
    )[0];
    const fieldsList = collectNodes(
      statusPanel,
      (n) => n.tagName === "DL" && n.className === "fields",
    )[0];
    const workerDtIndex = fieldsList.children.findIndex(
      (n: any) => n.tagName === "DT" && n.children[0]?.textContent === "Worker",
    );
    expect(workerDtIndex).toBeGreaterThanOrEqual(0);
    const workerDd = fieldsList.children[workerDtIndex + 1];
    expect(workerDd?.tagName).toBe("DD");
    const badge = workerDd.children[0];
    expect(badge?.tagName).toBe("SPAN");
    expect(badge?.className).toBe(expectedColor);
    expect(badge?.children[0]?.textContent).toBe(expectedLabel);
  }

  const normal = createRolloutPanelHarness(baseSnapshot({ rollout: sampleRollout("draining") }));
  normal.api.healthDetail();
  const statusPanel = collectNodes(
    normal.elements.get("detail-content"),
    (n) => n.id === "service-panel-status",
  )[0];
  const fieldsList = collectNodes(
    statusPanel,
    (n) => n.tagName === "DL" && n.className === "fields",
  )[0];
  const workerDtIndex = fieldsList.children.findIndex(
    (n: any) => n.tagName === "DT" && n.children[0]?.textContent === "Worker",
  );
  const workerDd = fieldsList.children[workerDtIndex + 1];
  expect(workerDd?.children[0]?.tagName).toBeUndefined();
  expect(workerDd?.children[0]?.textContent).toBe("Actualización del worker");
});
