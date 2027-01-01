import { expect, test } from "bun:test";
import {
  batchDetailData,
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
import { dashboardPage } from "./page";
import { uiText } from "./ui/frame";

const repo = "nihongo-renshuu";
const origin = "https://stitch.franprince.dev";

const classificationSource = uiText("classification.js");
const batchMapSource = uiText("batch-map.js");
const processingSource = uiText("processing.js");
const resolutionSource = uiText("resolution.js");
const unblockSource = uiText("unblock.js");
const reasonsSource = uiText("reasons.js");
const panelSource = uiText("panel.js");
const loopsSource = uiText("loops.js");
const selectorSource = uiText("selector.js");

function createPanelHarness(
  initialData: Record<string, any>,
  opts: {
    hash?: string;
    search?: string;
    fetchImpl?: (url: string, init?: any) => Promise<Response>;
    manualTimers?: boolean;
  } = {},
) {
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
        this._parent = null;
        setConnected(this, false);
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
    replace() {},
    reload() {},
  };
  const historyObj = {
    replaceState(_state: unknown, _title: string, url: string) {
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
      loopPanel,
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
    FakeFormData,
    FakeOption,
    { escape: (s: string) => s },
    opts.manualTimers ? fakeSetTimeout : setTimeout,
    opts.manualTimers ? fakeClearTimeout : clearTimeout,
    () => 0,
  );

  return {
    api,
    location: locationObj,
    elements,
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
  ];
  const baseBatches = overrides.batches ?? [];
  const prRepos = overrides.prRepos ?? [repo, "spoty-stats"];
  const repos = overrides.repos ?? [repo, "spoty-stats"];
  const stopped = overrides.stopped ?? [];
  const initialBatches = queryBatches(baseBatches, baseRows, new URLSearchParams(), stopped);
  const overview = queryBatches(
    baseBatches,
    baseRows,
    new URLSearchParams("latest=1&map=overview"),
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
    projectMap: {
      items: overview.running ?? [],
      total: (overview.running ?? []).length,
      page: 0,
      pageSize: 4,
      pages: 1,
      unblockCount: overview.unblockCount,
      unblockTargets: overview.unblockTargets,
    },
    batchResults: {
      items: overview.items,
      total: overview.total,
      failedCount: overview.failedCount,
      waitingCount: overview.waitingCount,
    },
    unblockTargets: initialPRs.unblockTargets,
    unblockCount: initialPRs.unblockCount,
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
    stamps: [{ repo, stamp: new Date(now - 120000).toISOString() }],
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

test("Loops #loop-alerts renders inline Reintentar descarte and Ocultar aviso actions with focus keys, read-only guards, and es-AR notices", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo, "asaichi-coffee"] });
  const now = Date.now();
  const requests: { url: string; body?: string }[] = [];
  let board = {
    active: 0,
    limit: 5,
    revision: 3,
    automation: {
      [repo]: { enabled: true, astra: true },
      "asaichi-coffee": { enabled: true, astra: true },
    },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        readOnly: false,
        at: now,
        githubAt: now,
        githubStale: false,
        goals: [{ id: "g1", title: "Loop Alfa" }],
        solutions: [],
        tasks: [],
        dismissals: [],
        dismissalErrors: [
          {
            insight: "ins-refused",
            title: "Limpiar caché obsoleta",
            goals: ["g1"],
            error: "Stitch rechazó el descarte.",
            state: "REFUSED",
            at: now,
          },
          {
            insight: "ins-unknown",
            title: "Reintentos de descarga",
            goals: ["g1"],
            error: "Descarte sin confirmar. Revisá la sugerencia en Stitch.",
            state: "UNKNOWN",
            at: now - 1000,
          },
        ],
      },
      {
        repo: "asaichi-coffee",
        paused: false,
        ready: true,
        readOnly: true,
        at: now,
        githubAt: now,
        githubStale: false,
        goals: [{ id: "g2", title: "Loop Beta" }],
        solutions: [],
        tasks: [],
        dismissals: [],
        dismissalErrors: [
          {
            insight: "ins-ro",
            title: "Alerta en solo lectura",
            goals: ["g2"],
            error: "Stitch rechazó el descarte.",
            state: "REFUSED",
            at: now - 2000,
          },
        ],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const body = init?.body ? String(init.body) : undefined;
      requests.push({ url: String(url), body });
      if (url === "/dashboard/loops" && init?.method === "POST") {
        const form = new URLSearchParams(body);
        const insight = form.get("insight");
        board = {
          ...board,
          projects: board.projects.map((p) =>
            p.repo === form.get("repo")
              ? {
                  ...p,
                  dismissalErrors: p.dismissalErrors.filter((d) => d.insight !== insight),
                }
              : p,
          ),
        };
        return Response.json({
          result: form.get("action") === "retry_dismissal" ? "retried" : "cleared",
          csrf: snapshot.csrf,
          board,
        });
      }
      return url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  const alertsEl = h.elements.get("loop-alerts");
  const retryRefused = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-retry:${repo}:ins-refused`,
  );
  const clearUnknown = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-clear:${repo}:ins-unknown`,
  );
  const retryReadOnly = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === "loop-dismissal-retry:asaichi-coffee:ins-ro",
  );
  const clearReadOnly = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === "loop-dismissal-clear:asaichi-coffee:ins-ro",
  );
  const readOnlyLink = nodes(alertsEl).find(
    (n) =>
      n.tagName === "A" &&
      n.href ===
        "https://stitch.google.com/loop/franprince/asaichi-coffee/loops/g2/insights/ins-ro",
  );

  expect(retryRefused).toBeTruthy();
  expect(retryRefused.disabled).toBeFalse();
  expect(retryRefused.dataset.focusFallback).toContain(`loop-dismissal-clear:${repo}:ins-refused`);
  expect(clearUnknown).toBeTruthy();
  expect(clearUnknown.disabled).toBeFalse();
  expect(retryReadOnly.disabled).toBeTrue();
  expect(clearReadOnly.disabled).toBeTrue();
  expect(readOnlyLink).toBeTruthy();

  // Trigger retry_dismissal
  await retryRefused.onclick();
  const retryReq = requests.find((r) => r.body?.includes("action=retry_dismissal"));
  expect(retryReq?.body).toContain("revision=3");
  expect(retryReq?.body).toContain(`repo=${repo}`);
  expect(retryReq?.body).toContain("insight=ins-refused");
  expect(h.elements.get("notice-status").textContent).toContain(`Descarte reencolado para ${repo}`);
  expect(text(alertsEl)).not.toContain("Limpiar caché obsoleta");

  // Trigger clear_dismissal — both remaining recovery controls must be re-enabled after the first success
  const retryUnknownAfter = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-retry:${repo}:ins-unknown`,
  );
  const clearUnknownAfter = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-clear:${repo}:ins-unknown`,
  );
  const retryReadOnlyAfter = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === "loop-dismissal-retry:asaichi-coffee:ins-ro",
  );
  const clearReadOnlyAfter = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === "loop-dismissal-clear:asaichi-coffee:ins-ro",
  );
  expect(retryUnknownAfter).toBeTruthy();
  expect(retryUnknownAfter.disabled).toBeFalse();
  expect(clearUnknownAfter).toBeTruthy();
  expect(clearUnknownAfter.disabled).toBeFalse();
  expect(retryReadOnlyAfter.disabled).toBeTrue();
  expect(clearReadOnlyAfter.disabled).toBeTrue();
  await clearUnknownAfter.onclick();
  const clearReq = requests.find((r) => r.body?.includes("action=clear_dismissal"));
  expect(clearReq?.body).toContain("insight=ins-unknown");
  expect(h.elements.get("notice-status").textContent).toContain(
    `Aviso de descarte ocultado para ${repo}.`,
  );
  expect(text(alertsEl)).not.toContain("Reintentos de descarga");
});

test("Loops dismissal recovery re-renders #loop-alerts and filtered view when URL filters are active", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo, "asaichi-coffee"] });
  const now = Date.now();
  const requests: { url: string; body?: string }[] = [];
  let board = {
    active: 0,
    limit: 5,
    revision: 7,
    automation: {
      [repo]: { enabled: true, astra: true },
      "asaichi-coffee": { enabled: true, astra: true },
    },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        readOnly: false,
        at: now,
        githubAt: now,
        githubStale: false,
        goals: [{ id: "g1", title: "Loop Alfa" }],
        solutions: [],
        tasks: [],
        dismissals: [
          {
            insight: "ins-refused",
            title: "Alerta filtrada rechazada",
            goals: ["g1"],
            reason: "Duplicada",
            created: now,
            state: "REFUSED",
          },
          {
            insight: "ins-unknown",
            title: "Alerta filtrada sin confirmar",
            goals: ["g1"],
            reason: "Timeout",
            created: now - 1000,
            state: "UNKNOWN",
          },
        ],
        dismissalErrors: [
          {
            insight: "ins-refused",
            title: "Alerta filtrada rechazada",
            goals: ["g1"],
            error: "Stitch rechazó el descarte.",
            state: "REFUSED",
            at: now,
          },
          {
            insight: "ins-unknown",
            title: "Alerta filtrada sin confirmar",
            goals: ["g1"],
            error: "Descarte sin confirmar. Revisá la sugerencia en Stitch.",
            state: "UNKNOWN",
            at: now - 1000,
          },
        ],
      },
      {
        repo: "asaichi-coffee",
        paused: false,
        ready: true,
        readOnly: false,
        at: now,
        githubAt: now,
        githubStale: false,
        goals: [{ id: "g2", title: "Loop Beta" }],
        solutions: [],
        tasks: [],
        dismissals: [],
        dismissalErrors: [
          {
            insight: "ins-other",
            title: "Alerta de otro repo",
            goals: ["g2"],
            error: "Stitch rechazó el descarte.",
            state: "REFUSED",
            at: now - 2000,
          },
        ],
      },
    ],
  };

  const initialSearch =
    "?" +
    new URLSearchParams({
      repo,
      loop: `${repo}/g1`,
      tab: "history",
      history: "dismissed",
      q: "Alerta filtrada",
    }).toString();

  const h = createPanelHarness(snapshot, {
    search: initialSearch,
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      const body = init?.body ? String(init.body) : undefined;
      requests.push({ url: String(url), body });
      if (url === "/dashboard/loops" && init?.method === "POST") {
        const form = new URLSearchParams(body);
        const action = form.get("action");
        const insight = form.get("insight");
        board = {
          ...board,
          revision: board.revision + 1,
          projects: board.projects.map((p) =>
            p.repo === form.get("repo")
              ? {
                  ...p,
                  dismissalErrors: p.dismissalErrors.filter((d) => d.insight !== insight),
                  dismissals:
                    action === "retry_dismissal"
                      ? p.dismissals.filter((d) => d.insight !== insight)
                      : p.dismissals.map((d) =>
                          d.insight === insight ? { ...d, state: "ACKNOWLEDGED" } : d,
                        ),
                }
              : p,
          ),
        };
        return Response.json({
          result: action === "retry_dismissal" ? "retried" : "cleared",
          csrf: snapshot.csrf,
          board,
        });
      }
      return url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");
  const currentUrl = () => new URL("/dashboard" + h.location.search + h.location.hash, origin);

  const alertsEl = h.elements.get("loop-alerts");
  const listEl = h.elements.get("loop-list");

  expect(currentUrl().hash).toBe("#loops");
  expect(currentUrl().searchParams.get("repo")).toBe(repo);
  expect(currentUrl().searchParams.get("loop")).toBe(`${repo}/g1`);
  expect(currentUrl().searchParams.get("tab")).toBe("history");
  expect(currentUrl().searchParams.get("history")).toBe("dismissed");
  expect(currentUrl().searchParams.get("q")).toBe("Alerta filtrada");
  expect(text(alertsEl)).toContain("Alerta filtrada rechazada");
  expect(text(alertsEl)).toContain("Alerta filtrada sin confirmar");
  expect(text(alertsEl)).not.toContain("Alerta de otro repo");

  const retryRefused = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-retry:${repo}:ins-refused`,
  );
  expect(retryRefused).toBeTruthy();
  expect(retryRefused.disabled).toBeFalse();

  await retryRefused.onclick();

  expect(text(alertsEl)).not.toContain("Alerta filtrada rechazada");
  expect(text(alertsEl)).toContain("Alerta filtrada sin confirmar");
  expect(text(listEl)).not.toContain("Alerta filtrada rechazada");
  expect(text(listEl)).toContain("Alerta filtrada sin confirmar");

  const retryUnknownAfter = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-retry:${repo}:ins-unknown`,
  );
  const clearUnknownAfter = nodes(alertsEl).find(
    (n) => n.dataset?.focusKey === `loop-dismissal-clear:${repo}:ins-unknown`,
  );
  expect(retryUnknownAfter).toBeTruthy();
  expect(retryUnknownAfter.disabled).toBeFalse();
  expect(clearUnknownAfter).toBeTruthy();
  expect(clearUnknownAfter.disabled).toBeFalse();
  expect(currentUrl().hash).toBe("#loops");
  expect(currentUrl().searchParams.get("repo")).toBe(repo);
  expect(currentUrl().searchParams.get("loop")).toBe(`${repo}/g1`);
  expect(currentUrl().searchParams.get("tab")).toBe("history");
  expect(currentUrl().searchParams.get("history")).toBe("dismissed");
  expect(currentUrl().searchParams.get("q")).toBe("Alerta filtrada");

  await clearUnknownAfter.onclick();

  expect(text(alertsEl)).not.toContain("Alerta filtrada sin confirmar");
  expect(nodes(alertsEl).filter((n) => n.className?.includes("loop-alert-dismissal"))).toHaveLength(
    0,
  );
  expect(text(listEl)).toContain("Aviso oculto");
  expect(currentUrl().hash).toBe("#loops");
  expect(currentUrl().searchParams.get("repo")).toBe(repo);
  expect(currentUrl().searchParams.get("loop")).toBe(`${repo}/g1`);
  expect(currentUrl().searchParams.get("tab")).toBe("history");
  expect(currentUrl().searchParams.get("history")).toBe("dismissed");
  expect(currentUrl().searchParams.get("q")).toBe("Alerta filtrada");
});

test("Loops dismissalDetail renders recovery buttons for REFUSED/UNKNOWN, labels ACKNOWLEDGED rows, and handles stale/network errors", async () => {
  const snapshot = sampleSnapshot({ loopRepos: [repo] });
  const now = Date.now();
  let mode: "ok" | "stale" | "error" = "stale";
  let board = {
    active: 0,
    limit: 5,
    revision: 5,
    automation: { [repo]: { enabled: true, astra: true } },
    projects: [
      {
        repo,
        paused: false,
        ready: true,
        readOnly: false,
        at: now,
        githubAt: now,
        githubStale: false,
        goals: [{ id: "g1", title: "Loop Alfa" }],
        solutions: [],
        tasks: [],
        dismissals: [
          {
            insight: "ins-refused",
            title: "Sugerencia rechazada",
            goals: ["g1"],
            reason: "Duplicada",
            created: now,
            state: "REFUSED",
          },
          {
            insight: "ins-ack",
            title: "Sugerencia ocultada",
            goals: ["g1"],
            reason: "Revisada",
            created: now - 5000,
            state: "ACKNOWLEDGED",
          },
        ],
        dismissalErrors: [],
      },
    ],
  };

  const h = createPanelHarness(snapshot, {
    hash: "#loops",
    manualTimers: true,
    fetchImpl: async (url, init) => {
      if (url === "/dashboard/loops" && init?.method === "POST") {
        if (mode === "stale") return new Response("", { status: 409 });
        if (mode === "error") throw new Error("offline");
        board = {
          ...board,
          projects: [
            {
              ...board.projects[0],
              dismissals: board.projects[0].dismissals.map((d) =>
                d.insight === "ins-refused" ? { ...d, state: "ACKNOWLEDGED" } : d,
              ),
            },
          ],
        };
        return Response.json({ result: "cleared", csrf: snapshot.csrf, board });
      }
      return url === "/dashboard/loops" ? Response.json(board) : Response.json(snapshot);
    },
  });
  await h.api.refresh();

  const nodes = (el: any): any[] => [
    el,
    ...el.children.filter((c: any) => c?.tagName).flatMap(nodes),
  ];
  const text = (el: any) =>
    nodes(el)
      .flatMap((n) => n.children)
      .filter((c) => typeof c === "string" || typeof c === "number")
      .join(" ");

  // Switch to Historial -> Descartadas
  const historyTab = nodes(h.elements.get("loop-tabs")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Historial"),
  );
  historyTab.onclick();
  const dismissedToggle = nodes(h.elements.get("loop-history")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Descartadas"),
  );
  dismissedToggle.onclick();

  const listText = text(h.elements.get("loop-list"));
  expect(listText).toContain("Rechazada");
  expect(listText).toContain("Aviso oculto");

  // Open ACKNOWLEDGED row: no recovery buttons
  const ackRowBtn = nodes(h.elements.get("loop-list")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Sugerencia ocultada"),
  );
  ackRowBtn.onclick();
  const detailBody = h.elements.get("detail-content");
  expect(text(detailBody)).toContain("Aviso oculto");
  expect(
    nodes(detailBody).find((n) => n.dataset?.focusKey?.startsWith("loop-detail-dismissal-")),
  ).toBeUndefined();

  // Open REFUSED row: recovery buttons present
  const refusedRowBtn = nodes(h.elements.get("loop-list")).find(
    (n) => n.tagName === "BUTTON" && text(n).includes("Sugerencia rechazada"),
  );
  refusedRowBtn.onclick();
  const clearBtn = nodes(detailBody).find(
    (n) => n.dataset?.focusKey === `loop-detail-dismissal-clear:${repo}:ins-refused`,
  );
  const retryBtn = nodes(detailBody).find(
    (n) => n.dataset?.focusKey === `loop-detail-dismissal-retry:${repo}:ins-refused`,
  );
  expect(clearBtn).toBeTruthy();
  expect(retryBtn).toBeTruthy();

  // 1. Stale 409 shows standard refresh notice and restores both recovery controls
  await clearBtn.onclick();
  expect(h.elements.get("notice-alert").textContent).toContain("Cambió el estado del panel");
  expect(clearBtn.disabled).toBeFalse();
  expect(retryBtn.disabled).toBeFalse();

  // 2. Network error shows unconfirmed notice and restores both recovery controls
  mode = "error";
  await retryBtn.onclick();
  expect(h.elements.get("notice-alert").textContent).toContain("Sin confirmación");
  expect(clearBtn.disabled).toBeFalse();
  expect(retryBtn.disabled).toBeFalse();

  // 3. Success closes modal and updates row to Aviso oculto
  mode = "ok";
  let closed = false;
  h.elements.get("detail").close = () => {
    closed = true;
  };
  await clearBtn.onclick();
  expect(closed).toBeTrue();
  expect(h.elements.get("notice-status").textContent).toContain(
    `Aviso de descarte ocultado para ${repo}.`,
  );
  expect(text(h.elements.get("loop-list"))).not.toContain("Rechazada");
});

test("Help modal copy mentions retrying and hiding failed dismissal alerts", () => {
  const html = dashboardPage(sampleSnapshot() as any, "nonce-1");
  expect(html).toContain(
    "Los rechazos permanentes 4xx de Loop quedan registrados sin reintentos automáticos; desde los avisos o el historial de descartes podés reintentar el descarte u ocultar el aviso.",
  );
});

test("Help modal Loops details keep both dismissal recovery instructions and updated test review copy", () => {
  const html = dashboardPage(sampleSnapshot() as any, "nonce-1");
  const loopsPanel = html.slice(
    html.indexOf('id="help-panel-loops"'),
    html.indexOf('id="help-panel-lotes"'),
  );
  expect(loopsPanel).toContain(
    "Los rechazos permanentes 4xx de Loop quedan registrados sin reintentos automáticos; desde los avisos o el historial de descartes podés reintentar el descarte u ocultar el aviso.",
  );
  expect(loopsPanel).toContain(
    "Al revisar una prueba, Loop distingue los mensajes de error que debe comprobar y las entradas nuevas aunque se repita el resultado esperado. El revisor comprueba que la prueba detecte el defecto y el CI sigue siendo obligatorio.",
  );
});
