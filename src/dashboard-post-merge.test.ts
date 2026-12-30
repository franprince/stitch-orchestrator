import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { dashboardAssets } from "./ui/frame";
import { Worker } from "./worker";

const repo = "nihongo-renshuu";
const scriptBundle = dashboardAssets.dashboardJs.content;

function collectNodes(root: any, predicate: (node: any) => boolean): any[] {
  const out: any[] = [];
  if (!root || typeof root !== "object") return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children ?? []) out.push(...collectNodes(child, predicate));
  return out;
}

function collectText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  let text = typeof node.textContent === "string" ? node.textContent : "";
  for (const child of node.children ?? []) text += " " + collectText(child);
  return text.trim();
}

function createPostMergePanelHarness(initialData: Record<string, any>) {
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
    const listeners = new Map<string, ((event?: any) => void)[]>();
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
      onclick: null as ((event?: any) => void) | null,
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
      addEventListener(type: string, fn: (event?: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (event?: any) => void) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      click() {
        const event = {
          target: this,
          currentTarget: this,
          preventDefault() {},
          stopPropagation() {},
        };
        if (typeof this.onclick === "function") this.onclick(event);
        for (const fn of listeners.get("click") ?? []) fn(event);
      },
      querySelector(sel: string) {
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
    scriptBundle,
  );

  fn(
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

  return { elements };
}

function sampleSnapshot() {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo],
    [repo],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  return panel.snapshot("csrf-post-merge-test");
}

test("post-merge preserves pink Falló when stale, opens error-only cells, and links directly to jobs", () => {
  const attemptAt = Date.UTC(2026, 11, 25, 18, 30, 0);
  const retryAt = Date.now() + 15 * 60_000;
  const failingRun = {
    id: 501,
    attempt: 2,
    name: "CI",
    state: "failure",
    jobs: [
      { id: 9001, name: "Lint", state: "success", runner: "GitHub" },
      { id: 9002, name: "Unit tests", state: "failure", runner: "GitHub" },
    ],
  };
  const staleFailure = {
    at: attemptAt - 600_000,
    sha: "a".repeat(40),
    branch: "main",
    stale: true,
    error: { code: "upstream_error", at: attemptAt },
    runs: [failingRun],
    original: [
      {
        id: 499,
        attempt: 1,
        name: "CI",
        state: "failure",
        jobs: [{ id: 8999, name: "Unit tests", state: "failure", runner: null }],
      },
    ],
  };
  const h1 = createPostMergePanelHarness({
    ...sampleSnapshot(),
    postMerge: { [repo]: staleFailure },
  });
  const btn1 = collectNodes(
    h1.elements.get("project-board"),
    (n) => n.className === "board-post-merge",
  )[0];
  expect(collectText(btn1)).toContain("Falló");
  expect(collectText(btn1)).toContain("Sin actualizar");
  expect(
    collectNodes(btn1, (n) => n.tagName === "STRONG" && n.className.includes("pink")).length,
  ).toBe(1);

  btn1.click();
  const dialog1 = h1.elements.get("detail-content");
  expect(collectText(dialog1)).toContain(
    "Sin actualizar. Se muestra la última lectura disponible.",
  );
  expect(collectText(dialog1)).toContain(
    "No se pudo consultar GitHub para actualizar el estado post-merge.",
  );
  expect(collectText(dialog1)).toContain("Último intento:");
  expect(
    collectNodes(dialog1, (n) => n.href?.includes("/actions/runs/501/attempts/2")).length,
  ).toBe(1);
  expect(collectNodes(dialog1, (n) => n.href?.includes("/actions/runs/501/job/9001")).length).toBe(
    1,
  );
  expect(collectNodes(dialog1, (n) => n.href?.includes("/actions/runs/501/job/9002")).length).toBe(
    1,
  );
  expect(collectNodes(dialog1, (n) => n.href?.includes("/actions/runs/499/job/8999")).length).toBe(
    1,
  );

  // Error-only entry (initial refresh failure with active githubRetryAt)
  const errorOnly = {
    at: 0,
    sha: null,
    branch: "main",
    stale: true,
    error: { code: "rate_limited", at: attemptAt },
    runs: [],
    original: [],
  };
  const h2 = createPostMergePanelHarness({
    ...sampleSnapshot(),
    githubRetryAt: retryAt,
    postMerge: { [repo]: errorOnly },
  });
  const btn2 = collectNodes(
    h2.elements.get("project-board"),
    (n) => n.className === "board-post-merge",
  )[0];
  expect(btn2).toBeDefined();
  expect(collectText(btn2)).toContain("Error al leer");
  expect(collectText(btn2)).not.toContain("Sin datos");
  expect(collectText(btn2)).not.toContain("Pasó");

  btn2.click();
  const dialog2 = h2.elements.get("detail-content");
  expect(collectText(dialog2)).toContain("No se pudo leer el estado post-merge.");
  expect(collectText(dialog2)).toContain("GitHub limitó las consultas REST.");
  expect(collectText(dialog2)).toContain("Último intento:");
  expect(collectText(dialog2)).toContain("Límite de consultas REST de GitHub activo hasta las");
  expect(collectNodes(dialog2, (n) => n.href?.includes("/commit/")).length).toBe(0);
});
