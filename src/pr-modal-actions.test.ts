import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface FakeNode {
  tagName: string;
  className: string;
  textContent: string;
  title: string;
  hidden: boolean;
  disabled: boolean;
  open: boolean;
  isConnected: boolean;
  children: Array<FakeNode | string>;
  attrs: Map<string, string>;
  dataset: Record<string, string>;
  onclick?: () => Promise<void> | void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  append(...nodes: Array<FakeNode | string>): void;
  replaceChildren(...nodes: Array<FakeNode | string>): void;
  remove(): void;
  focus(): void;
  close(): void;
}

function makeNode(tag: string, className = ""): FakeNode {
  const attrs = new Map<string, string>();
  let parent: FakeNode | null = null;
  const setConnected = (node: FakeNode | string, connected: boolean) => {
    if (typeof node === "string") return;
    node.isConnected = connected;
    for (const child of node.children) setConnected(child, connected);
  };
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    className,
    textContent: "",
    title: "",
    hidden: false,
    disabled: false,
    open: false,
    isConnected: true,
    children: [],
    attrs,
    dataset: {},
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    append(...items) {
      for (const item of items) {
        if (typeof item !== "string") {
          setConnected(item, node.isConnected);
        }
        node.children.push(item);
      }
    },
    replaceChildren(...items) {
      for (const prev of node.children) setConnected(prev, false);
      node.children = [];
      node.append(...items);
    },
    remove() {
      if (parent) {
        const idx = parent.children.indexOf(node);
        if (idx >= 0) parent.children.splice(idx, 1);
      }
      parent = null;
      setConnected(node, false);
    },
    focus() {},
    close() {
      node.open = false;
    },
  };
  const origAppend = node.append;
  node.append = (...items) => {
    origAppend(...items);
    for (const item of items) {
      if (typeof item !== "string") {
        // Track parent for remove()
        const prevRemove = item.remove;
        item.remove = () => {
          const idx = node.children.indexOf(item);
          if (idx >= 0) node.children.splice(idx, 1);
          setConnected(item, false);
          prevRemove();
        };
      }
    }
  };
  return node;
}

function collectNodes(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode | string) => {
    if (typeof node === "string") return;
    if (predicate(node)) found.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return found;
}

function collectText(node: FakeNode | string): string {
  if (typeof node === "string") return node;
  return (node.textContent || "") + node.children.map(collectText).join("");
}

const panelSource = readFileSync(import.meta.dir + "/ui/panel.js", "utf8");
const actionsSource = readFileSync(import.meta.dir + "/review/ui/actions.js", "utf8");
const githubHelpers = panelSource.slice(
  panelSource.indexOf("function githubRestRetryAt("),
  panelSource.indexOf("function ago("),
);
const modalHelpers = panelSource.slice(
  panelSource.indexOf("function updateCsrf("),
  panelSource.indexOf("function integrationPRFields("),
);

interface ReviewRow {
  repo: string;
  num: number;
  title: string;
  sha: string;
  base: string;
  state: string;
  batchId?: string;
  codexReview?: string;
  canMerge?: boolean;
  integrated?: boolean;
  reviewAction?: {
    kind?: string;
    status: string;
    commentId?: number;
    requested?: number;
    error?: string;
  };
}

interface HarnessData {
  csrf: string;
  githubRetryAt: number;
  rows: ReviewRow[];
  unmergedTotal: number;
  rowsTotal: number;
  integratedTotal: number;
  quota?: { order?: string[] };
}

function createModalHarness(
  initialData: HarnessData,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const data = structuredClone(initialData);
  const detail = makeNode("dialog");
  const detailContent = makeNode("div");
  const notices: Array<{ text: string; urgent: boolean }> = [];
  let displayCalls = 0;
  let refreshCalls = 0;
  let reloadCalls = 0;

  const $ = (id: string) => (id === "detail" ? detail : detailContent);
  const el = (tag: string, cls = "", ...content: Array<FakeNode | string>) => {
    const node = makeNode(tag, cls);
    if (content.length === 1 && typeof content[0] === "string") {
      node.textContent = content[0];
    } else {
      node.append(...content);
    }
    return node;
  };
  const div = (cls = "", ...content: Array<FakeNode | string>) => el("div", cls, ...content);
  const span = (cls = "", ...content: Array<FakeNode | string>) => el("span", cls, ...content);
  const button = (
    cls: string,
    label: string,
    fn: () => Promise<void> | void,
    ...content: Array<FakeNode | string>
  ) => {
    const node = makeNode("button", cls);
    node.setAttribute("aria-label", label);
    node.onclick = fn;
    node.append(...content);
    return node;
  };
  const showDetail = (title: string, ...content: Array<FakeNode | string>) => {
    detail.open = true;
    detailContent.isConnected = true;
    detailContent.replaceChildren(el("h2", "", title), ...content);
  };
  const notice = (text: string, urgent = false) => {
    notices.push({ text, urgent });
  };
  const display = () => {
    displayCalls++;
  };
  const refresh = async () => {
    refreshCalls++;
  };
  const locationObj = {
    reload() {
      reloadCalls++;
    },
  };

  class FakeFormData {
    pairs: Array<[string, string]> = [];
    set(key: string, value: string) {
      this.pairs = this.pairs.filter(([k]) => k !== key);
      this.pairs.push([key, String(value)]);
    }
  }

  const factory = new Function(
    "data",
    "$",
    "el",
    "div",
    "span",
    "button",
    "icon",
    "link",
    "fields",
    "badge",
    "prState",
    "previousRequest",
    "requestLink",
    "wirePrDialogTrigger",
    "showDetail",
    "showStatus",
    "notice",
    "display",
    "refresh",
    "timeOfDay",
    "date",
    "reviewDisplay",
    "feedbackStates",
    "fetch",
    "FormData",
    "location",
    "document",
    `${githubHelpers}
     ${modalHelpers}
     ${actionsSource}
     return { createModalMutation, findCachedRowIndex, submitPrModalAction, confirmMerge, confirmReview };`,
  );

  const api = factory(
    data,
    $,
    el,
    div,
    span,
    button,
    (name: string) => span("icon", name),
    (_repo: string, _num: number, text: string) => el("a", "", text),
    (...pairs: Array<[string, FakeNode | string]>) =>
      div("fields", ...pairs.map(([k, v]) => div("field", k, v))),
    (text: string) => span("badge", text),
    (r: ReviewRow) => r.state,
    () => span("", "prev"),
    () => el("a", "", "req"),
    (node: FakeNode) => node,
    showDetail,
    () => {},
    notice,
    display,
    refresh,
    (ts: number) => `T${ts}`,
    (ts: number) => `D${ts}`,
    {
      model: "Codex",
      feedbackField: "codexReview",
      quotaWait: "Las revisiones esperarán el reinicio de cuota.",
    },
    { approved: "Aprobado" },
    fetchImpl,
    FakeFormData,
    locationObj,
    { querySelectorAll: () => [] },
  ) as {
    createModalMutation: (opts: {
      actions: FakeNode;
      closeButton: FakeNode;
      submitButton: FakeNode;
      onLock?: () => void;
    }) => {
      feedback: FakeNode;
      setSubmitting: (msg: string) => void;
      setStale: (msg: string, opts?: { keepSubmit?: boolean; showRefresh?: boolean }) => void;
      setError: (msg: string, opts?: { recoverable?: boolean; showRefresh?: boolean }) => void;
      isLocked: () => boolean;
      getState: () => string;
    };
    confirmMerge: (r: ReviewRow) => void;
    confirmReview: (r: ReviewRow) => void;
  };

  return {
    api,
    data,
    detail,
    detailContent,
    notices,
    getDisplayCalls: () => displayCalls,
    getRefreshCalls: () => refreshCalls,
    getReloadCalls: () => reloadCalls,
    buttons: () => collectNodes(detailContent, (n) => n.tagName === "BUTTON"),
    status: () => collectNodes(detailContent, (n) => n.getAttribute("aria-live") === "polite")[0],
    alert: () => collectNodes(detailContent, (n) => n.getAttribute("role") === "alert")[0],
  };
}

test("confirmReview verifies submitting, recovery, locking, detached notices, and reload handling", async () => {
  const row: ReviewRow = {
    repo: "nihongo-renshuu",
    num: 41,
    title: "Review modal flow",
    sha: "a".repeat(40),
    base: "develop",
    state: "OPEN",
    reviewAction: { kind: "codex", status: "ready" },
  };
  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    Response.json({});
  const futureCooldown = Date.now() + 300_000;
  const h = createModalHarness(
    {
      csrf: "csrf-1",
      githubRetryAt: futureCooldown,
      rows: [structuredClone(row)],
      unmergedTotal: 1,
      rowsTotal: 1,
      integratedTotal: 0,
    },
    (url, init) => fetchHandler(url, init),
  );

  // Opens with develop's centralized githubRestCallout default copy
  h.api.confirmReview(row);
  expect(collectText(h.detailContent)).toContain(
    "Las acciones manuales de PR en GitHub están en pausa hasta el reinicio de la cuota.",
  );

  const cancelBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Cancelar");
  const sendBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Pedir revisión");
  expect(cancelBtn).toBeDefined();
  expect(sendBtn).toBeDefined();
  if (!cancelBtn || !sendBtn) return;

  // Submitting state: disables both buttons, shows spinner + loading copy
  let resolveFlight!: (res: Response) => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveFlight = resolve;
    });
  const rateRun = sendBtn.onclick?.();
  expect(sendBtn.disabled).toBeTrue();
  expect(sendBtn.hidden).toBeFalse();
  expect(cancelBtn.disabled).toBeTrue();
  expect(collectText(h.status())).toContain("Enviando solicitud a Codex…");
  expect(collectNodes(h.status(), (n) => n.className === "spinner")).toHaveLength(1);
  expect(collectText(h.alert())).toBe("");

  // Recoverable rate_limited: syncs retryAt, re-enables buttons, keeps Cancelar, omits refresh button
  const nextRetryAt = Date.now() + 600_000;
  resolveFlight(Response.json({ result: "rate_limited", retryAt: nextRetryAt }));
  await rateRun;
  expect(h.data.githubRetryAt).toBe(nextRetryAt);
  expect(collectText(h.status())).toBe("");
  expect(collectText(h.alert())).toContain("No se publicó ningún comentario.");
  expect(sendBtn.disabled).toBeFalse();
  expect(sendBtn.hidden).toBeFalse();
  expect(cancelBtn.disabled).toBeFalse();
  expect(collectText(cancelBtn)).toBe("Cancelar");
  expect(h.buttons().some((b) => collectText(b) === "Actualizar panel")).toBeFalse();
  expect(h.notices).toHaveLength(0);

  // Recoverable unavailable: keeps modal open and unlocked for retry
  fetchHandler = async () => Response.json({ csrf: "csrf-unused", result: "unavailable" });
  await sendBtn.onclick?.();
  expect(collectText(h.alert())).toContain("No se pudo verificar el PR en GitHub");
  expect(sendBtn.disabled).toBeFalse();
  expect(sendBtn.hidden).toBeFalse();
  expect(cancelBtn.disabled).toBeFalse();
  expect(collectText(cancelBtn)).toBe("Cancelar");
  expect(h.buttons().some((b) => collectText(b) === "Actualizar panel")).toBeFalse();

  // Recovery retry succeeds: rotates CSRF, updates cached row via findCachedRowIndex, closes modal
  fetchHandler = async () => Response.json({ csrf: "csrf-2", result: "sent", commentId: 901 });
  await sendBtn.onclick?.();
  expect(h.data.csrf).toBe("csrf-2");
  expect(row.reviewAction).toMatchObject({ kind: "codex", status: "sent", commentId: 901 });
  expect(h.data.rows[0].reviewAction).toMatchObject({
    kind: "codex",
    status: "sent",
    commentId: 901,
  });
  expect(h.detail.open).toBeFalse();
  expect(h.getDisplayCalls()).toBe(1);
  expect(h.getRefreshCalls()).toBe(1);
  expect(h.notices.at(-1)?.text).toContain("Revisión solicitada a Codex");

  // Locked states: HTTP 400 stale and network catch hide/disable submit, relabel Cancelar -> Cerrar, wire refresh
  for (const mode of ["stale", "catch"] as const) {
    const prevNotices = h.notices.length;
    h.api.confirmReview({
      ...row,
      num: mode === "stale" ? 42 : 43,
      reviewAction: { kind: "codex", status: "ready" },
    });
    const cBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Cancelar");
    const sBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Pedir revisión");
    expect(cBtn).toBeDefined();
    expect(sBtn).toBeDefined();
    if (!cBtn || !sBtn) return;

    fetchHandler =
      mode === "stale"
        ? async () => new Response("", { status: 400 })
        : async () => {
            throw new Error("network error");
          };
    await sBtn.onclick?.();
    expect(collectText(h.alert())).toContain(
      mode === "stale" ? "Cambió el PR" : "Sin confirmación",
    );
    expect(sBtn.disabled).toBeTrue();
    expect(sBtn.hidden).toBeTrue();
    expect(cBtn.disabled).toBeFalse();
    expect(cBtn.textContent).toBe("Cerrar");
    const refreshBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Actualizar panel");
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn?.className).toContain("primary");
    expect(h.notices).toHaveLength(prevNotices);

    const beforeRefresh = h.getRefreshCalls();
    await refreshBtn?.onclick?.();
    expect(h.getRefreshCalls()).toBe(beforeRefresh + 1);
  }

  // Detached notice when modal is closed mid-flight
  h.api.confirmReview({ ...row, num: 44, reviewAction: { kind: "codex", status: "ready" } });
  const detachedBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Pedir revisión");
  let rejectDetached!: () => void;
  fetchHandler = () =>
    new Promise<Response>((_resolve, reject) => {
      rejectDetached = () => reject(new Error("offline"));
    });
  const detachedRun = detachedBtn?.onclick?.();
  h.detail.close();
  if (detachedBtn) detachedBtn.isConnected = false;
  rejectDetached();
  await detachedRun;
  expect(h.notices.at(-1)?.text).toContain("Sin confirmación");
  expect(h.notices.at(-1)?.urgent).toBeTrue();

  // Reloaded session (HTTP 401) returns early without setting stale/error
  h.api.confirmReview({ ...row, num: 45, reviewAction: { kind: "codex", status: "ready" } });
  const reloadBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Pedir revisión");
  fetchHandler = async () => new Response("", { status: 401 });
  await reloadBtn?.onclick?.();
  expect(h.getReloadCalls()).toBe(1);
  expect(collectText(h.alert())).toBe("");
});

test("confirmMerge verifies submitting, recovery, locking, detached notices, and applyOutcome options", async () => {
  const row: ReviewRow = {
    repo: "nihongo-renshuu",
    num: 51,
    title: "Merge modal flow",
    sha: "b".repeat(40),
    base: "develop",
    state: "OPEN",
    codexReview: "approved",
    canMerge: true,
  };
  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    Response.json({});
  const h = createModalHarness(
    {
      csrf: "csrf-m1",
      githubRetryAt: Date.now() + 300_000,
      rows: [structuredClone(row)],
      unmergedTotal: 2,
      rowsTotal: 2,
      integratedTotal: 5,
    },
    (url, init) => fetchHandler(url, init),
  );

  // Opens with develop's centralized githubRestCallout default copy
  h.api.confirmMerge(row);
  expect(collectText(h.detailContent)).toContain(
    "Las acciones manuales de PR en GitHub están en pausa hasta el reinicio de la cuota.",
  );

  const cancelBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Cancelar");
  const submitBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Confirmar merge");
  expect(cancelBtn).toBeDefined();
  expect(submitBtn).toBeDefined();
  if (!cancelBtn || !submitBtn) return;

  // Submitting state
  let resolveFlight!: (res: Response) => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveFlight = resolve;
    });
  const rateRun = submitBtn.onclick?.();
  expect(submitBtn.disabled).toBeTrue();
  expect(submitBtn.hidden).toBeFalse();
  expect(cancelBtn.disabled).toBeTrue();
  expect(collectText(h.status())).toContain("Verificando el PR en GitHub…");
  expect(collectNodes(h.status(), (n) => n.className === "spinner")).toHaveLength(1);
  expect(collectText(h.alert())).toBe("");

  // Recoverable rate_limited
  const nextRetryAt = Date.now() + 900_000;
  resolveFlight(Response.json({ result: "rate_limited", retryAt: nextRetryAt }));
  await rateRun;
  expect(h.data.githubRetryAt).toBe(nextRetryAt);
  expect(collectText(h.status())).toBe("");
  expect(collectText(h.alert())).toContain("No se envió el merge.");
  expect(submitBtn.disabled).toBeFalse();
  expect(submitBtn.hidden).toBeFalse();
  expect(cancelBtn.disabled).toBeFalse();
  expect(collectText(cancelBtn)).toBe("Cancelar");
  expect(h.buttons().some((b) => collectText(b) === "Actualizar panel")).toBeFalse();
  expect(h.notices).toHaveLength(0);

  // Recoverable unavailable
  fetchHandler = async () => Response.json({ result: "unavailable" });
  await submitBtn.onclick?.();
  expect(collectText(h.alert())).toContain("No se pudo verificar el PR en GitHub");
  expect(submitBtn.disabled).toBeFalse();
  expect(submitBtn.hidden).toBeFalse();
  expect(cancelBtn.disabled).toBeFalse();
  expect(collectText(cancelBtn)).toBe("Cancelar");
  expect(h.buttons().some((b) => collectText(b) === "Actualizar panel")).toBeFalse();

  // Recovery retry succeeds: updates row, removes from data.rows via findCachedRowIndex, adjusts totals
  fetchHandler = async () => Response.json({ result: "merged", commit: "1234567890abcdef" });
  await submitBtn.onclick?.();
  expect(row.state).toBe("MERGED");
  expect(row.integrated).toBeTrue();
  expect(row.canMerge).toBeFalse();
  expect(h.data.rows).toHaveLength(0);
  expect(h.data.unmergedTotal).toBe(1);
  expect(h.data.rowsTotal).toBe(1);
  expect(h.data.integratedTotal).toBe(6);
  expect(h.detail.open).toBeFalse();
  expect(h.getDisplayCalls()).toBe(1);
  expect(h.getRefreshCalls()).toBe(1);
  expect(h.notices.at(-1)?.text).toContain("integrado en develop · 1234567");

  // Locked states: HTTP 400 stale, blocked, refused, unknown, and network catch
  for (const [label, handler, expected] of [
    ["stale", async () => new Response("", { status: 400 }), "Actualizá el panel"],
    ["blocked", async () => Response.json({ result: "blocked" }), "GitHub bloqueó el merge"],
    ["refused", async () => Response.json({ result: "refused" }), "GitHub rechazó el merge"],
    [
      "unknown",
      async () => Response.json({ result: "unknown" }),
      "GitHub no confirmó el resultado",
    ],
    [
      "catch",
      async () => {
        throw new Error("timeout");
      },
      "GitHub no confirmó el resultado",
    ],
  ] as const) {
    const prevNotices = h.notices.length;
    h.api.confirmMerge({ ...row, num: 60, title: `Merge ${label}`, canMerge: true });
    const cBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Cancelar");
    const sBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Confirmar merge");
    expect(cBtn).toBeDefined();
    expect(sBtn).toBeDefined();
    if (!cBtn || !sBtn) return;

    fetchHandler = handler;
    await sBtn.onclick?.();
    expect(collectText(h.alert())).toContain(expected);
    expect(sBtn.disabled).toBeTrue();
    expect(sBtn.hidden).toBeTrue();
    expect(cBtn.disabled).toBeFalse();
    expect(cBtn.textContent).toBe("Cerrar");
    const refreshBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Actualizar panel");
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn?.className).toContain("primary");
    expect(h.notices).toHaveLength(prevNotices);
  }

  // Detached stale notification when modal closes mid-flight
  h.api.confirmMerge({ ...row, num: 61, canMerge: true });
  const detachedBtn = h.buttons().find((b) => b.getAttribute("aria-label") === "Confirmar merge");
  let resolveDetached!: (res: Response) => void;
  fetchHandler = () =>
    new Promise<Response>((resolve) => {
      resolveDetached = resolve;
    });
  const detachedRun = detachedBtn?.onclick?.();
  h.detail.close();
  if (detachedBtn) detachedBtn.isConnected = false;
  resolveDetached(new Response("", { status: 409 }));
  await detachedRun;
  expect(h.notices.at(-1)?.text).toContain("Actualizá el panel");
  expect(h.notices.at(-1)?.urgent).toBeTrue();

  // Direct createModalMutation applyOutcome checks: keepSubmit stale + clearing refresh on recoverable error
  const actions = makeNode("div");
  const closeBtn = makeNode("button");
  const subBtn = makeNode("button");
  subBtn.disabled = true;
  let locks = 0;
  const mutation = h.api.createModalMutation({
    actions,
    closeButton: closeBtn,
    submitButton: subBtn,
    onLock: () => {
      locks++;
    },
  });
  mutation.setStale("Estado desactualizado", { keepSubmit: true });
  expect(mutation.getState()).toBe("stale");
  expect(mutation.isLocked()).toBeFalse();
  expect(locks).toBe(0);
  expect(closeBtn.textContent).toBe("Cerrar");
  expect(subBtn.hidden).toBeFalse();
  expect(subBtn.disabled).toBeTrue();
  expect(
    collectNodes(actions, (n) => n.getAttribute("aria-label") === "Actualizar panel"),
  ).toHaveLength(1);

  mutation.setError("Error recuperable", { recoverable: true });
  expect(mutation.getState()).toBe("error");
  expect(mutation.isLocked()).toBeFalse();
  expect(subBtn.disabled).toBeFalse();
  expect(
    collectNodes(actions, (n) => n.getAttribute("aria-label") === "Actualizar panel"),
  ).toHaveLength(0);
});
