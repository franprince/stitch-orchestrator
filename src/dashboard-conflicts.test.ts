import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { dashboardAssets } from "./ui/frame";
import { Worker } from "./worker";

const scriptBundle = dashboardAssets.dashboardJs.content;

function walk(root: any): any[] {
  const out: any[] = [];
  if (!root || typeof root !== "object") return out;
  out.push(root);
  for (const child of root.children ?? []) out.push(...walk(child));
  return out;
}

function textOf(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  let text = typeof node.textContent === "string" ? node.textContent : "";
  for (const child of node.children ?? []) text += textOf(child);
  return text;
}

function createConflictDialogHarness() {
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
    const listeners = new Map<string, Array<{ fn: (event?: any) => void; once?: boolean }>>();
    const options: any[] = [];
    let text = "";
    const el: any = {
      id,
      tagName: tag.toUpperCase(),
      className: "",
      get textContent() {
        return text;
      },
      set textContent(v: string) {
        text = String(v ?? "");
        for (const child of this.children) {
          if (child && typeof child === "object") child.parentNode = null;
        }
        this.children = [];
      },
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
      parentNode: null as any,
      children: [] as any[],
      options,
      selectedOptions: [{ text: "", value: "" }] as any[],
      onclick: null as ((event?: any) => void) | null,
      add(opt: any) {
        options.push(opt);
        this.children.push(opt);
      },
      replaceChildren(...nodes: any[]) {
        for (const child of this.children) {
          if (child && typeof child === "object") child.parentNode = null;
        }
        this.children = [];
        this.append(...nodes);
      },
      append(...nodes: any[]) {
        for (const n of nodes) {
          if (n === null || n === undefined || n === false) continue;
          if (typeof n === "string" || typeof n === "number") {
            this.children.push({ textContent: String(n), children: [] });
          } else {
            n.parentNode = this;
            if (this.tagName === "SELECT" && n.tagName === "OPTION") options.push(n);
            this.children.push(n);
          }
        }
      },
      appendChild(n: any) {
        this.append(n);
        return n;
      },
      remove() {
        if (!this.parentNode?.children) return;
        this.parentNode.children = this.parentNode.children.filter((c: any) => c !== this);
        this.parentNode = null;
      },
      setAttribute(name: string, value: string) {
        attrs.set(name, String(value));
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name: string) {
        attrs.delete(name);
      },
      hasAttribute(name: string) {
        return attrs.has(name);
      },
      addEventListener(type: string, fn: (event?: any) => void, opts?: { once?: boolean }) {
        const list = listeners.get(type) ?? [];
        list.push({ fn, once: opts?.once });
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (event?: any) => void) {
        const list = listeners.get(type) ?? [];
        listeners.set(
          type,
          list.filter((entry) => entry.fn !== fn),
        );
      },
      dispatchEvent(event: { type: string }) {
        const list = [...(listeners.get(event.type) ?? [])];
        for (const entry of list) {
          if (entry.once) this.removeEventListener(event.type, entry.fn);
          entry.fn(event);
        }
      },
      querySelector(selector: string) {
        if (selector.startsWith(".")) {
          const cls = selector.slice(1);
          return (
            walk(this).find(
              (n) =>
                n !== this &&
                String(n.className ?? "")
                  .split(/\s+/)
                  .includes(cls),
            ) ?? null
          );
        }
        const valueMatch = selector.match(/^\[value="([^"]+)"\]$/);
        if (valueMatch) {
          return walk(this).find((n) => n !== this && n.value === valueMatch[1]) ?? null;
        }
        return null;
      },
      querySelectorAll(selector: string) {
        const tags = new Set(selector.split(",").map((s) => s.trim().toUpperCase()));
        return walk(this).filter((n) => n !== this && tags.has(n.tagName));
      },
      get firstElementChild() {
        return this.children[0] ?? { textContent: "" };
      },
      get lastElementChild() {
        return this.children[this.children.length - 1] ?? { textContent: "" };
      },
      closest() {
        return null;
      },
      focus() {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.dispatchEvent({ type: "close" });
      },
    };
    return el;
  }

  const worker = new Worker(new Queue());
  const dashboard = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [],
    [],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const initialData = dashboard.snapshot("csrf-conflicts-unknown");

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

  const stateEl = getEl("state");
  const closedOpt = makeElement("", "option");
  closedOpt.value = "closed";
  stateEl.add(closedOpt);
  const detailDialog = getEl("detail");
  const detailContent = getEl("detail-content");
  const noticeEl = getEl("notice");
  const dismissBtn = makeElement("", "button");
  dismissBtn.className = "dismiss";
  noticeEl.append(dismissBtn);
  makeElement("", "label").append(getEl("verdict"));
  makeElement("", "label").append(getEl("model"));

  const doc: any = {
    hidden: false,
    body: makeElement("body", "body"),
    documentElement: makeElement("html", "html"),
    activeElement: null,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => makeElement("", tag),
    createElementNS: (_ns: string, tag: string) => makeElement("", tag),
    createTextNode: (text: string) => ({ textContent: String(text), children: [] }),
    querySelector: (sel: string) =>
      sel === "dialog[open]" && detailDialog.open ? detailDialog : null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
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

  let fetchHandler: (url: string, init?: any) => Promise<Response> = async () =>
    Response.json({ result: "unknown" });
  let displayListCalls = 0;

  const env = new Function(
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
    "onDisplayList",
    `${scriptBundle}
    refresh = async () => {};
    displayList = () => { onDisplayList(); };
    return { conflictDialog };`,
  )(
    doc,
    { onhashchange: null, scrollTo() {}, addEventListener() {} },
    {
      origin: "https://stitch.example",
      hash: "#prs",
      search: "",
      pathname: "/dashboard",
      href: "https://stitch.example/dashboard#prs",
      replace() {},
      reload() {},
    },
    { replaceState() {}, pushState() {} },
    async (url: string, init?: any) => fetchHandler(url, init),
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
    () => {
      displayListCalls++;
    },
  );

  return {
    conflictDialog: env.conflictDialog as (pr: any) => void,
    detailDialog,
    detailContent,
    activeTimers,
    clearedTimers,
    flushMicrotasks,
    runNextTimer,
    setFetchHandler(fn: (url: string, init?: any) => Promise<Response>) {
      fetchHandler = fn;
    },
    getDisplayListCalls: () => displayListCalls,
  };
}

test("conflictDialog renders unknown terminal state with cleared timers, alert copy, and enabled actions", async () => {
  const h = createConflictDialogHarness();
  const pr = {
    repo: "owner/example",
    num: 77,
    title: "Unknown apply status PR",
    sha: "d".repeat(40),
    base: "develop",
    conflictFix: {
      result: "applying",
      models: [{ family: "primary", provider: "TestAI", available: true }],
    },
  };

  // Start in polling state so a poll timer is active before transitioning to unknown
  h.setFetchHandler(async () => Response.json({ result: "applying" }));
  h.conflictDialog(pr);
  await h.flushMicrotasks();
  expect(h.activeTimers.size).toBe(1);
  expect(textOf(h.detailContent)).toContain("Actualizando la rama del PR…");

  // Transition from active polling to terminal unknown state
  h.setFetchHandler(async () => Response.json({ result: "unknown" }));
  await h.runNextTimer();

  expect(h.activeTimers.size).toBe(0);
  expect(pr.conflictFix.result).toBe("unknown");
  expect(h.getDisplayListCalls()).toBe(1);

  const alertEl = walk(h.detailContent).find((n) => n.getAttribute?.("role") === "alert");
  expect(alertEl).toBeTruthy();
  expect(textOf(alertEl)).toBe(
    "GitHub no confirmó la actualización. Revisá la rama antes de volver a intentarlo.",
  );

  const buttons = walk(h.detailContent).filter((n) => n.tagName === "BUTTON");
  expect(buttons.map((b) => textOf(b))).toEqual(["Cerrar", "Actualizar panel"]);
  for (const btn of buttons) expect(btn.disabled).toBeFalse();
  expect(buttons.some((b) => textOf(b) === "Reintentar consulta")).toBeFalse();
});
