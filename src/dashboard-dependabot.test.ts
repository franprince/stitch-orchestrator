import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { uiText } from "./ui/frame";
import { Worker } from "./worker";

const repo = "nihongo-renshuu";
const otherRepo = "spoty-stats";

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

function collectText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  let text = typeof node.textContent === "string" ? node.textContent : "";
  for (const child of node.children ?? []) text += " " + collectText(child);
  return text.trim();
}

function createDependabotPanelHarness(
  initialData: Record<string, any>,
  opts: { hash?: string } = {},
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
    hash: opts.hash ?? "",
    href: `https://stitch.franprince.dev/dashboard${opts.hash ?? ""}`,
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
    `${scriptBundle}\nreturn { syncListToolbar, dependabotSection };`,
  );

  fn(
    structuredClone(initialData),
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

function baseSnapshot() {
  const worker = new Worker(new Queue());
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo, otherRepo],
    [repo, otherRepo],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  return panel.snapshot("csrf-dep-test");
}

test("Dependabot toolbar chip surfaces blocked/unresolved alerts across Mapa de lotes, Sin lote, and #prs filtered by repo and auto-expands causas", () => {
  const now = Date.now();
  const dependabot = {
    active: [
      {
        repo,
        pr: 142,
        branch: "dependabot/npm_and_yarn/vite-6.3.5",
        status: "review" as const,
        started: now - 120_000,
        updated: now - 30_000,
        busy: true,
      },
    ],
    recent: [
      {
        repo,
        pr: 281,
        branch: "dependabot/docker/alpine-3.21",
        status: "blocked" as const,
        started: now - 2_400_000,
        updated: now - 2_100_000,
        reason: "merge_conflict" as const,
      },
      {
        repo: otherRepo,
        pr: 282,
        branch: "dependabot/github_actions/actions/checkout-4",
        status: "unresolved" as const,
        started: now - 1_800_000,
        updated: now - 900_000,
        reason: "retry_exhausted" as const,
      },
    ],
    deferredRepos: [repo],
  };

  // 1. Mapa de lotes (all repos): chip prioritizes attention state and summarizes both counts.
  const h = createDependabotPanelHarness({
    ...baseSnapshot(),
    repos: [repo, otherRepo],
    dependabot,
  });
  const chip = h.elements.get("dependabot-active");
  const chipLabel = h.elements.get("dependabot-active-label");
  expect(chip.hidden).toBeFalse();
  expect(chip.classList.contains("attention")).toBeTrue();
  expect(chipLabel.textContent).toBe("Dependabot · 2 alertas");
  expect(chip.title).toContain("2 PRs requieren atención manual");
  expect(chip.title).toContain("1 activo");
  expect(chip.title).toContain(repo);

  // 2. Sin lote view keeps the chip visible.
  h.elements.get("loose").onclick();
  expect(chip.hidden).toBeFalse();
  expect(chipLabel.textContent).toBe("Dependabot · 2 alertas");

  // 3. #prs view keeps the chip visible and respects repo filter.
  const hPrs = createDependabotPanelHarness(
    {
      ...baseSnapshot(),
      repos: [repo, otherRepo],
      dependabot,
    },
    { hash: "#prs" },
  );
  const prsChip = hPrs.elements.get("dependabot-active");
  const prsLabel = hPrs.elements.get("dependabot-active-label");
  expect(prsChip.hidden).toBeFalse();
  expect(prsLabel.textContent).toBe("Dependabot · 2 alertas");

  // Filtering to otherRepo shows only its 1 unresolved alert.
  const repoSelect = hPrs.elements.get("repo");
  repoSelect.value = otherRepo;
  repoSelect.onchange();
  expect(prsChip.hidden).toBeFalse();
  expect(prsChip.classList.contains("attention")).toBeTrue();
  expect(prsLabel.textContent).toBe("Dependabot · 1 alerta");

  // Filtering to a repo with no deferred runs and no alerts hides the chip.
  repoSelect.value = "unrelated-repo";
  repoSelect.onchange();
  expect(prsChip.hidden).toBeTrue();

  // 4. Opening Estado del servicio with ONLY blocked/unresolved rows auto-expands Dependabot and shows inline es-AR causes.
  const hOnlyBlocked = createDependabotPanelHarness({
    ...baseSnapshot(),
    repos: [repo, otherRepo],
    dependabot: {
      active: [],
      recent: dependabot.recent,
      deferredRepos: [],
    },
  });
  expect(hOnlyBlocked.elements.get("dependabot-active").hidden).toBeFalse();
  hOnlyBlocked.elements.get("worker").onclick();
  const detailContent = hOnlyBlocked.elements.get("detail-content");
  const depGroup = collectNodes(
    detailContent,
    (n) => typeof n.className === "string" && n.className.includes("dependabot-group"),
  )[0];
  expect(depGroup).toBeDefined();
  expect(depGroup.open).toBeTrue();
  const detailText = collectText(detailContent);
  expect(detailText).toContain("2 requieren atención");
  expect(detailText).toContain("conflictos con develop");
  expect(detailText).toContain("Se agotaron los reintentos automáticos de CI");
});

test("Dependabot panel displays dedicated PC evidence error without attributing to PR eligibility or exposing corrupt data", () => {
  const now = Date.now();
  const corruptPayload = "{corrupt-pc-secret-42";
  const worker = new Worker(new Queue());
  worker.q.db.run(
    `CREATE TABLE IF NOT EXISTS dependency_prs(
      repo TEXT,pr INTEGER,branch TEXT,base TEXT,head TEXT,status TEXT,started INTEGER,updated INTEGER,pc TEXT,PRIMARY KEY(repo,pr))`,
  );
  worker.q.db.run(
    `CREATE TABLE IF NOT EXISTS dependency_pr_reasons(
      repo TEXT,pr INTEGER,reason TEXT,PRIMARY KEY(repo,pr))`,
  );
  worker.q.db.run("INSERT OR REPLACE INTO dependency_prs VALUES(?,?,?,?,?,?,?,?,?)", [
    repo,
    290,
    "dependabot/npm_and_yarn/esbuild-0.25.0",
    "a".repeat(40),
    "b".repeat(40),
    "blocked",
    now - 600_000,
    now - 60_000,
    corruptPayload,
  ]);
  worker.q.db.run("INSERT OR REPLACE INTO dependency_pr_reasons VALUES(?,?,?)", [
    repo,
    290,
    "invalid_pc_evidence",
  ]);
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo],
    [repo],
    new GitHubLogin({ client: "fixture", key: "fixture", owner: "1" }),
  );
  const snapshot = panel.snapshot("csrf-pc-corrupt-test");
  expect(JSON.stringify(snapshot)).not.toContain(corruptPayload);

  const h = createDependabotPanelHarness(snapshot);
  const chip = h.elements.get("dependabot-active");
  expect(chip.hidden).toBeFalse();
  expect(chip.classList.contains("attention")).toBeTrue();
  h.elements.get("worker").onclick();

  const detailContent = h.elements.get("detail-content");
  const depGroup = collectNodes(
    detailContent,
    (n) => typeof n.className === "string" && n.className.includes("dependabot-group"),
  )[0];
  expect(depGroup).toBeDefined();
  expect(depGroup.open).toBeTrue();

  const detailText = collectText(detailContent);
  expect(detailText).toContain("respaldo de CI en PC");
  expect(detailText).not.toContain("elegibilidad");
  expect(detailText).not.toContain("firmas");
  expect(detailText).not.toContain("archivos permitidos");
  expect(detailText).not.toContain(corruptPayload);
});
