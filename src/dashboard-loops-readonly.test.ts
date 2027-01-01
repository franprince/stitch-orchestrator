import { expect, test } from "bun:test";
import {
  batchDetailData,
  computeCharts,
  computeProcessingCounts,
  computeSummary,
  queryBatches,
  queryPRs,
} from "./dashboard-query";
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
      selectHelpTopic,
      filterHelp,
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
      releaseRetryBlockReason,
      releaseForm,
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

  // Also verify a read-only project targeting develop (e.g., registration denied writes)
  // can inspect solutions via Ver detalle without start controls or misleading branch copy.
  const devRoProject = board.projects.find((p: any) => p.repo === roB)!;
  devRoProject.baseBranch = "develop";
  await h.api.refresh();
  const refreshedRows = get("loop-list").children;
  const devRoRow = refreshedRows.find((r: any) => text(r).includes("Contraste bajo en filtros"));
  const devDetailBtn = nodes(devRoRow).find(
    (n) =>
      n.tagName === "BUTTON" &&
      n.getAttribute("aria-label") === "Ver detalle de Contraste bajo en filtros",
  );
  expect(devDetailBtn).toBeDefined();
  devDetailBtn.click();
  expect(get("detail").open).toBeTrue();
  const devModal = get("detail-content");
  expect(text(devModal)).toContain("Detalle de solución");
  expect(text(devModal)).toContain("Solo lectura");
  expect(text(devModal)).toContain("Elegir repositorios");
  expect(text(devModal)).not.toContain("Este proyecto apunta a develop");
  expect(nodes(devModal).filter((n) => n.tagName === "FORM")).toHaveLength(0);
  expect(
    nodes(devModal).some((n) => n.tagName === "BUTTON" && text(n).includes("Iniciar")),
  ).toBeFalse();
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

  const helpParagraphs = nodes(get("detail-content"))
    .filter((n) => n.tagName === "P")
    .map((n) => text(n));
  const readOnlyHelp = helpParagraphs.find((p) => p.includes("Solo lectura ·"));
  expect(readOnlyHelp).toBeDefined();
  expect(readOnlyHelp).toContain("develop como rama base en Stitch");
  expect(readOnlyHelp).toContain("registro");
  expect(readOnlyHelp).toContain("escritura");
  expect(readOnlyHelp).toContain("Elegir repositorios");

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
  expect(loopsGuide).toContain("escritura en GitHub");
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

  const assertReadOnlySpecDocs = (spec: string, plan: string, tasks: string) => {
    expect(spec).toContain("baseBranch");
    expect(spec).toContain("Solo lectura");
    expect(spec).toContain("Ver detalle");
    expect(spec).toContain("Detalle de solución");
    expect(spec).toContain("suggest");
    expect(spec).not.toContain("(`readonly`)");

    for (const doc of [spec, plan, tasks]) {
      expect(doc).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m);
      const headingMatches = doc.match(/^## Read-only inspection and base-branch advice$/gm) ?? [];
      expect(headingMatches).toHaveLength(1);
      for (const num of [50, 51]) {
        const matches = doc.match(new RegExp(`^(?:-\\s+(?:\\[x\\]\\s+)?)?${num}\\.`, "gm")) ?? [];
        expect(matches).toHaveLength(1);
      }
    }
    expect(spec).toMatch(/^50\.\s+Preserve the resolved workspace `baseBranch`/m);
    expect(spec).toMatch(/^51\.\s+Keep task starts and automatic dispatch blocked/m);
    expect(plan).toMatch(/^- 50\.\s+Preserve `baseBranch`/m);
    expect(plan).toMatch(/^- 51\.\s+Replace disabled row checkboxes/m);
    expect(tasks).toMatch(/^- \[x\] 50\.\s+Verify `baseBranch` preservation/m);
    expect(tasks).toMatch(/^- \[x\] 51\.\s+Verify read-only `Solo lectura` derivation/m);
  };

  assertReadOnlySpecDocs(loopsSpec, loopsPlan, loopsTasks);

  // Scoped strictly to PR #169's section and items 50-51 without requiring unrelated headings or items 34-49
  assertReadOnlySpecDocs(
    [
      "## Read-only inspection and base-branch advice",
      "",
      "50. Preserve the resolved workspace `baseBranch`, suggest, Solo lectura.",
      "51. Keep task starts and automatic dispatch blocked, Ver detalle, Detalle de solución.",
    ].join("\n"),
    [
      "## Read-only inspection and base-branch advice",
      "",
      "- 50. Preserve `baseBranch`.",
      "- 51. Replace disabled row checkboxes.",
    ].join("\n"),
    [
      "## Read-only inspection and base-branch advice",
      "",
      "- [x] 50. Verify `baseBranch` preservation.",
      "- [x] 51. Verify read-only `Solo lectura` derivation.",
    ].join("\n"),
  );
});
