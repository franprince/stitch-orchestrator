import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { blockedReview } from "./review/review-report";
import { uiText } from "./ui/frame";
import { Worker } from "./worker";

const repo = "spoty-stats";
const origin = "https://stitch.franprince.dev";
const sha = (n: number) => n.toString(16).padStart(40, "0");
const panelSource = uiText("panel.js");
const postFormSource = panelSource.slice(
  panelSource.indexOf("async function postForm("),
  panelSource.indexOf("function mergeAction("),
);

function fixture(manual: number[] = []) {
  const writes: number[] = [];
  const worker = new Worker(
    new Queue(),
    () => async (path, method) => {
      if (path.includes("/reviews?")) return [];
      const number = Number(path.split("/")[1]);
      if (method === "PATCH") writes.push(number);
      return {
        number,
        state: method === "PATCH" ? "closed" : "open",
        merged: false,
        base: { ref: "develop" },
        head: { ref: "stitch/test", sha: sha(number), repo: { full_name: fullName(repo) } },
      };
    },
    undefined,
    {
      OPENAI_API_KEY: "fixture",
      SPOTY_STATS_OPUS_ROUTINE_ID: "trig_opus",
      SPOTY_STATS_OPUS_ROUTINE_TOKEN: "fixture",
    },
  );
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo],
    [],
    new GitHubLogin({ client: "test", key: "test", owner: "42" }),
  );
  function save(num: number, conflict = false, head = sha(num)) {
    worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES (?,?,?)", [
      repo,
      num,
      JSON.stringify({
        repo,
        num,
        sha: head,
        state: "OPEN",
        base: "develop",
        updated: "2026-12-18",
        scope: { status: "ok" },
        conflict,
      }),
    ]);
  }
  const numbers = [11, 12, 13, 14];
  for (const num of numbers) save(num, num === 11);
  worker.save(
    {
      id: "parent",
      state: "hold",
      repo,
      attempt: 1,
      started: Date.now(),
      base_sha: sha(1),
      items: numbers.map((pr) => ({ pr, head_sha: sha(pr), paths: ["src/ui.ts"] })),
    },
    "hold",
    blockedReview,
  );
  for (const pr of manual) {
    worker.save(
      {
        id: "manual-" + pr,
        state: "waiting",
        repo,
        attempt: 1,
        started: Date.now(),
        base_sha: sha(1),
        items: [{ pr, head_sha: sha(pr), paths: ["src/ui.ts"], lines: 2 }],
        primaryReviews: [
          {
            pr,
            head_sha: sha(pr),
            sha256: "hash",
            reviewer: "haiku",
            reasons: [],
            primary: {
              model: "haiku",
              durationMs: 1,
              reason: "test",
              path: "",
              verdict: "uncertain",
            },
            validation: undefined,
            verdict: "manual",
          },
        ],
      },
      "waiting",
      "Revisión pendiente de comprobación manual.",
    );
  }

  const sid = "f".repeat(64);
  panel.sessions.set(sid, { csrf: "initial", expires: Date.now() + 60000 });
  const data = panel.snapshot("initial");
  const calls: string[] = [];
  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    calls.push(body.get("action") + "/" + body.get("pr"));
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };
  // Run the shipped coordinator against the real session and in-memory SQLite.
  const client = new Function(
    "data",
    "fetch",
    "setTimeout",
    `
    const reviewModels = { astra: "Astra" };
    const updateCsrf = (token) => { data.csrf = token; };
    ${postFormSource}
    ${uiText("classification.js")}
    ${uiText("unblock.js")}
    return { canUnblock, unblockTask, runUnblock };
  `,
  )(data, send, queueMicrotask);
  const row = (n: number) => data.rows.find((r) => r.num === n)!;
  const task = (n: number, action = "astra") => client.unblockTask(row(n), action);
  async function run(tasks: unknown[]) {
    const results = new Map();
    await client.runUnblock(
      tasks,
      () => true,
      ({ r }: any, state: any) => results.set(r.num, state),
    );
    return results;
  }
  return { panel, worker, calls, writes, client, row, run, task, save };
}

test("a changed head during confirmation invalidates a bulk close without writing to GitHub", async () => {
  const { task, save, run, writes, worker } = fixture();
  const confirmation = task(13, "discard");
  save(13, false, sha(999));
  const result = await run([confirmation]);
  expect(result.get(13).result).toBe("error");
  expect(writes).toEqual([]);
  expect(worker.requests.pending(repo)).toEqual([]);
});

test("bulk reassessment keeps manual PRs separate from discard and skips newly conflicting heads", async () => {
  const { calls, client, run, row, save, task, worker, writes } = fixture([12, 14]);
  expect(row(12).processing?.status).toBe("manual");
  expect(client.canUnblock(row(12))).toBeTrue();
  expect(
    client.canUnblock({ ...row(12), resolution: { status: "manual", astra: "paused" } }),
  ).toBeFalse();
  expect(task(12, "discard").action).toBe("reevaluate");
  save(14, true);
  const results = await run([task(12), task(13), task(14)]);
  expect(calls).toEqual(["reevaluate/12", "astra/13", "reevaluate/14"]);
  expect(results.get(12).result).toBe("queued");
  expect(results.get(14).result).toBe("error");
  expect(worker.requests.pending(repo).map((r) => r.astraBatch)).toEqual(["manual-12", "parent"]);
  expect(writes).toEqual([]);
});

test("bulk actions prioritize conflicts, isolate stale decisions and only apply approved proposals", async () => {
  const { panel, calls, worker, writes, run, task, save, row } = fixture();
  let applied = 0;
  panel.conflicts.client = () => async () => {
    throw Error("unexpected request");
  };
  panel.conflicts.prepare = async () => ({
    model: "test",
    branch: "stitch/test",
    base: sha(1),
    baseTree: sha(2),
    changes: [],
    blocks: [],
  });
  panel.conflicts.apply = async () => {
    applied++;
    return sha(3);
  };
  expect(row(11).resolution?.status).toBe("blocked");
  const tasks = [task(11), task(12), task(13, "discard"), task(14)];
  save(13, true); // develop moved during confirmation, same PR SHA
  const results = await run(tasks);
  expect(calls).toEqual(["propose/11", "astra/12", "discard/13", "astra/14", "status/11"]);
  expect(results.get(13).result).toBe("error");
  expect(writes).toEqual([]);
  expect(worker.requests.pending(repo)).toEqual(
    [12, 14].map((num) => ({
      repo,
      num,
      sha: sha(num),
      astraBatch: "parent",
    })),
  );
  expect(applied).toBe(0);
  const proposal = results.get(11);
  expect(proposal.result).toBe("proposed");
  const apply = { r: row(11), action: "apply", id: proposal.id };
  expect((await run([apply])).get(11).result).toBe("applied");
  expect((await run([apply])).get(11).result).toBe("error");
  expect(applied).toBe(1);
});

test("bulk status returns the scope failure for that PR without sending its code or writing to GitHub", async () => {
  const { panel, calls, task, run } = fixture();
  const reads: string[] = [];
  panel.conflicts.client = () => async (path, method) => {
    reads.push(method + " " + path);
    if (path.includes("/reviews?")) return [];
    if (path === "branches/develop") return { commit: { sha: sha(1) } };
    if (path === "pulls/11")
      return {
        number: 11,
        state: "open",
        merged: false,
        labels: [],
        mergeable: false,
        mergeable_state: "dirty",
        base: { ref: "develop", sha: sha(1) },
        head: { ref: "stitch/test", sha: sha(11), repo: { full_name: fullName(repo) } },
        changed_files: 2,
        additions: 10,
        deletions: 0,
      };
    return {
      base_commit: { sha: sha(1) },
      merge_base_commit: { sha: sha(2) },
      files: [{ filename: "src/ui.ts" }],
    };
  };
  const results = await run([task(11)]);
  expect(results.get(11)).toMatchObject({
    result: "error",
    error: "El listado de archivos de GitHub está incompleto.",
  });
  expect(calls[0]).toBe("propose/11");
  expect(calls).toContain("status/11");
  expect(calls.slice(1).every((call) => call === "status/11")).toBeTrue();
  expect(reads).toEqual([
    "GET pulls/11/reviews?per_page=100&page=1",
    "GET pulls/11",
    "GET branches/develop",
    `GET compare/${sha(1)}...${sha(11)}?per_page=1`,
  ]);
});

test("closing two review blockers removes only confirmed sources from the map, retaining their history", async () => {
  const { panel, writes, client, run, task } = fixture();
  await run([task(12, "discard"), task(14, "discard")]);
  expect(writes).toEqual([12, 14]);
  const { rows: visible } = panel.snapshot("");
  const batches = panel.listBatches(new URLSearchParams()).items;
  expect(visible.map((r) => r.num).sort()).toEqual([11, 13]);
  const rows = panel.listPRs(new URLSearchParams()).items;
  expect(
    rows
      .filter((r) => r.state === "CLOSED")
      .map((r) => r.num)
      .sort(),
  ).toEqual([12, 14]);
  expect(
    rows
      .filter(client.canUnblock)
      .map((r) => r.num)
      .sort(),
  ).toEqual([11, 13]);
  const current = panel.listBatches(new URLSearchParams({ latest: "1" })).items;
  expect(current).toHaveLength(1);
  expect(current[0].items.map((r) => r.pr)).toEqual([11, 13]);
  expect(batches[0].items).toHaveLength(4);
});

test("a sync begun before a confirmed close cannot resurrect that PR, but GitHub can reopen it", async () => {
  const { panel, task, run } = fixture();
  const github = (updatedAt: string) =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: 12,
                state: "OPEN",
                updatedAt,
                headRefName: "stitch/test",
                headRefOid: sha(12),
                baseRefName: "develop",
                labels: { nodes: [] },
                reviews: { totalCount: 0 },
                commits: { totalCount: 1 },
              },
            ],
          },
        },
      },
    });
  const current = () => panel.metrics.pullRows(repo, 12)[0].state;
  await panel.metrics.sync(repo, (async () => {
    const stale = github(new Date(Date.now() - 10000).toISOString());
    await run([task(12, "discard")]);
    return stale;
  }) as unknown as typeof fetch);
  expect(current()).toBe("CLOSED");
  await panel.metrics.sync(repo, (async () =>
    github(new Date(Date.now() + 1000).toISOString())) as unknown as typeof fetch);
  expect(current()).toBe("OPEN");
});

test("bulk actions skip unsafe states and reuse prepared proposals without a new metered call", () => {
  const { client, row } = fixture();
  for (const result of ["preparing", "proposed", "applying", "applied", "unknown"]) {
    const pr = { ...row(11), conflictFix: { ...row(11).conflictFix, result } };
    if (result === "preparing" || result === "proposed") {
      expect(client.canUnblock(pr)).toBeTrue();
      expect(client.unblockTask(pr).action).toBe("status");
    } else expect(client.canUnblock(pr)).toBeFalse();
  }
  for (const changes of [
    { conflict: true },
    { state: "CLOSED" },
    { integrated: true },
    { resolution: { status: "blocked", stopped: true } },
    { resolution: { status: "observing" } },
    { resolution: { status: "queued" } },
    { resolution: undefined, processing: { status: "blocked" } },
  ])
    expect(client.canUnblock({ ...row(12), ...changes })).toBeFalse();
});

test("a confirmed individual blocker can fix a conflict unless its recovery is already queued", () => {
  const { panel, worker } = fixture();
  const b = worker.findById("parent")!;
  b.reviewVerdict = "blocked";
  const finding = { model: "opus", durationMs: 1, reason: "test", path: "src/ui.ts" };
  b.primaryReviews = [
    {
      pr: 11,
      head_sha: sha(11),
      sha256: "hash",
      reviewer: "haiku",
      reasons: [],
      primary: { ...finding, verdict: "block" },
      validation: { ...finding, verdict: "confirm" },
      verdict: "blocked",
    },
  ];
  const message = "Opus confirmó el bloqueo de #11.";
  const read = () => panel.snapshot("").rows.find((r) => r.num === 11)!;
  worker.save(b, "hold", message);
  expect(read().reviewAction).toBeUndefined();
  expect(read().conflictFix?.result).toBe("ready");
  b.recovery = [{ pr: 11, sha: sha(11), status: "queued", reason: "" }];
  worker.save(b, "recovering", message);
  expect(read().conflictFix).toBeUndefined();
});

test("a lost write receipt stops further sends and never retries a close", async () => {
  const { task } = fixture();
  const calls: string[] = [];
  const run = new Function(
    "data",
    "fetch",
    `
    const updateCsrf = (token) => { data.csrf = token; };
    ${postFormSource}
    ${uiText("classification.js")}
    ${uiText("unblock.js")}
    return runUnblock;
  `,
  )({ csrf: "initial" }, async (_: string, { body }: { body: URLSearchParams }) => {
    calls.push(body.get("action")!);
    throw Error("lost reply");
  });
  const errors: string[] = [];
  await run(
    [task(12, "discard"), task(14)],
    () => true,
    (_: unknown, state: { error: string }) => {
      errors.push(state.error);
    },
  );
  expect(calls).toEqual(["discard"]);
  expect(errors[0]).toContain("Sin confirmación");
  expect(errors[1]).toContain("Sin enviar");
});

test("mid-run 401 session_expired stops queued items, preserves completed receipts, and reports session expiry", async () => {
  const { panel, task } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];
  let acceptHeader = "";
  const send = async (
    path: string,
    { body, headers }: { body: URLSearchParams; headers?: Record<string, string> },
  ) => {
    acceptHeader = headers?.Accept ?? "";
    calls.push(body.get("action") + "/" + body.get("pr"));
    // Expire the session right before the second request
    if (calls.length === 2) panel.sessions.delete(sid);
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: {
          cookie: "__Host-stitch=" + sid,
          origin,
          ...(headers ?? {}),
        },
      }),
    );
  };
  const { runUnblock } = new Function(
    "data",
    "fetch",
    "setTimeout",
    `
    const updateCsrf = (token) => { data.csrf = token; };
    ${postFormSource}
    ${uiText("unblock.js")}
    return { runUnblock };
  `,
  )(data, send, queueMicrotask);

  const results = new Map<number, { result: string; error?: string }>();
  const outcome = await runUnblock(
    [task(12), task(13), task(14)],
    () => true,
    ({ r }: { r: { num: number } }, state: { result: string; error?: string }) => {
      results.set(r.num, state);
    },
  );
  expect(acceptHeader).toBe("application/json");
  expect(outcome).toEqual({ sessionExpired: true });
  // Only PR #12 (succeeded) and PR #13 (401) were sent; PR #14 was stopped before sending
  expect(calls).toEqual(["astra/12", "astra/13"]);
  // Completed PR #12 keeps its receipt
  expect(results.get(12)?.result).toBe("queued");
  // Expired PR #13 reports session expiry instead of generic unconfirmed error
  expect(results.get(13)).toMatchObject({
    result: "session_expired",
  });
  expect(results.get(13)?.error).toContain("Tu sesión venció");
  expect(results.get(13)?.error).not.toContain("Sin confirmación");
  // Queued PR #14 is marked not sent due to session expiry
  expect(results.get(14)?.result).toBe("session_expired");
  expect(results.get(14)?.error).toContain("Sin enviar");
  expect(results.get(14)?.error).toContain("sesión venció");
});

type FakeClock = {
  now: () => number;
  setTimeout: (fn: () => void, ms?: number) => number;
  clearTimeout: (id: number) => void;
  advanceBy: (ms: number) => void;
  pendingCount: () => number;
};

function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => currentMs,
    setTimeout(fn: () => void, ms = 0) {
      const id = nextId++;
      timers.set(id, { at: currentMs + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    advanceBy(ms: number) {
      const target = currentMs + Math.max(0, ms);
      while (true) {
        let nextEntry: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].at <= target && (!nextEntry || entry[1].at < nextEntry[1].at)) {
            nextEntry = entry;
          }
        }
        if (!nextEntry) break;
        const [id, timer] = nextEntry;
        timers.delete(id);
        currentMs = timer.at;
        timer.fn();
      }
      currentMs = target;
    },
    pendingCount: () => timers.size,
  };
}

function dialogHarness(
  send: (path: string, init: { body: URLSearchParams }) => Promise<Response>,
  data: { csrf: string; githubRetryAt?: number },
  clock?: Pick<FakeClock, "now" | "setTimeout" | "clearTimeout">,
) {
  type MockNode = {
    tag: string;
    className: string;
    children: (MockNode | string)[];
    attrs: Record<string, string>;
    listeners: Record<string, (() => void)[]>;
    value: string;
    checked: boolean;
    disabled: boolean;
    indeterminate: boolean;
    hidden: boolean;
    open: boolean;
    isConnected: boolean;
    type?: string;
    href?: string;
    onclick?: (() => void) | null;
    onchange?: (() => void) | null;
    _text: string;
    textContent: string;
    append: (...nodes: (MockNode | string)[]) => void;
    replaceChildren: (...nodes: (MockNode | string)[]) => void;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | undefined;
    addEventListener: (event: string, fn: () => void) => void;
    focus: () => void;
    contains: (target: unknown) => boolean;
    close: () => void;
  };
  let focused: MockNode | null = null;
  let detailBeforeClose: ((info?: { reason?: string; origin?: unknown }) => boolean) | null = null;
  const syncedRetryAts: number[] = [];
  function makeNode(tag: string, className = "", ...initial: (MockNode | string)[]): MockNode {
    const node: MockNode = {
      tag,
      className,
      children: [],
      attrs: {},
      listeners: {},
      value: "",
      checked: false,
      disabled: false,
      indeterminate: false,
      hidden: false,
      open: true,
      isConnected: true,
      _text: "",
      get textContent(): string {
        if (this.children.length)
          return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
        return this._text;
      },
      set textContent(v: string) {
        this.children = [];
        this._text = String(v ?? "");
      },
      append(...nodes: (MockNode | string)[]) {
        for (const n of nodes) {
          if (n === undefined || n === null) continue;
          if (typeof n !== "string") {
            const idx = this.children.indexOf(n);
            if (idx >= 0) this.children.splice(idx, 1);
            if (this.tag === "select" && n.tag === "option" && !this.value) this.value = n.value;
          }
          this.children.push(n);
        }
      },
      replaceChildren(...nodes: (MockNode | string)[]) {
        this.children = [];
        this._text = "";
        this.append(...nodes);
      },
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      getAttribute(k: string) {
        return this.attrs[k];
      },
      addEventListener(event: string, fn: () => void) {
        this.listeners[event] ??= [];
        this.listeners[event].push(fn);
      },
      focus() {
        focused = this;
      },
      contains(target: unknown): boolean {
        if (target === this) return true;
        return this.children.some((c) => typeof c === "object" && c !== null && c.contains(target));
      },
      close() {
        detailBeforeClose = null;
        this.open = false;
        for (const fn of this.listeners.close ?? []) fn();
      },
    };
    node.append(...initial);
    return node;
  }
  const detail = makeNode("dialog");
  let shownPanel: MockNode | null = null;
  let refreshed = 0;
  const el = (tag: string, className = "", ...children: (MockNode | string)[]) =>
    makeNode(tag, className, ...children);
  const div = (c = "", ...children: (MockNode | string)[]) => el("div", c, ...children);
  const span = (c = "", ...children: (MockNode | string)[]) => el("span", c, ...children);
  const button = (
    c: string,
    label: string,
    click: () => void,
    ...content: (MockNode | string)[]
  ) => {
    const b = el("button", c, ...content);
    if (label) b.setAttribute("aria-label", label);
    b.onclick = click;
    return b;
  };
  const MockOption = function (this: MockNode, text: string, value: string) {
    const opt = el("option", "", text);
    opt.value = value;
    return opt;
  };
  const conflictModelSelect = (models: { family: string; available: boolean }[]) => {
    const select = el("select");
    for (const m of models) {
      const opt = el("option", "", m.family);
      opt.value = m.family;
      opt.disabled = !m.available;
      select.append(opt);
    }
    if (models[0]) select.value = models[0].family;
    return select;
  };
  const setDetailBeforeClose = (
    fn: ((info?: { reason?: string; origin?: unknown }) => boolean) | null,
  ) => {
    detailBeforeClose = typeof fn === "function" ? fn : null;
  };
  const now = () => (clock ? clock.now() : Date.now());
  const defaultPendingTimers = new Map<number, () => void>();
  let defaultTimerId = 1;
  const setTimer = clock
    ? clock.setTimeout
    : (fn: () => void, ms = 0) => {
        if (ms <= 1500) {
          queueMicrotask(fn);
          return 0;
        }
        const id = defaultTimerId++;
        defaultPendingTimers.set(id, fn);
        return id;
      };
  const clearTimer = clock
    ? clock.clearTimeout
    : (id: number) => {
        defaultPendingTimers.delete(id);
      };
  class ClockDate extends Date {
    static override now() {
      return now();
    }
  }
  const githubRestRetryAt = () =>
    data.githubRetryAt && data.githubRetryAt > now() ? data.githubRetryAt : 0;
  const syncGithubRetryAt = (retryAt: number) => {
    if (typeof retryAt === "number" && retryAt > (data.githubRetryAt || 0)) {
      data.githubRetryAt = retryAt;
      syncedRetryAts.push(retryAt);
    }
  };
  const githubRateLimitMessage = (retryAt: number, detailText?: string) =>
    "GitHub limitó las consultas REST hasta " +
    retryAt +
    ". " +
    (detailText ? detailText + " " : "") +
    "Intentá de nuevo tras el reinicio.";
  const githubRestCallout = new Function(
    "div",
    "el",
    "timeOfDay",
    "date",
    "return " +
      panelSource.slice(
        panelSource.indexOf("function githubRestCallout("),
        panelSource.indexOf("function githubRestQueuedNote("),
      ),
  )(div, el, String, String);
  const githubRestQueuedNote = (retryAt: number) =>
    el(
      "p",
      "orange",
      "Podés encolar la acción ahora, pero la ejecución con GitHub REST esperará el reinicio de cuota a las " +
        retryAt +
        ".",
    );
  const showDetail = (_title: string, panel: MockNode) => {
    if (shownPanel && shownPanel !== panel) shownPanel.isConnected = false;
    panel.isConnected = true;
    setDetailBeforeClose(null);
    shownPanel = panel;
    detail.open = true;
  };
  const client = new Function(
    "data",
    "fetch",
    "Date",
    "setTimeout",
    "clearTimeout",
    "Option",
    "$",
    "el",
    "div",
    "span",
    "button",
    "icon",
    "link",
    "conflictModelSelect",
    "conflictPreview",
    "showDetail",
    "setDetailBeforeClose",
    "githubRestRetryAt",
    "syncGithubRetryAt",
    "githubRateLimitMessage",
    "githubRestCallout",
    "githubRestQueuedNote",
    "refresh",
    `
    const reviewModels = { opus: "Opus", astra: "Astra" };
    const updateCsrf = (token) => { data.csrf = token; };
    ${postFormSource}
    ${uiText("classification.js")}
    ${uiText("unblock.js")}
    return { unblockDialog, runUnblock, unblockTask };
  `,
  )(
    data,
    send,
    clock ? ClockDate : Date,
    setTimer,
    clearTimer,
    MockOption,
    (id: string) => (id === "detail" ? detail : null),
    el,
    div,
    span,
    button,
    (name: string) => el("svg", "icon " + name),
    (_repo: string, _num: number, text: string) => el("a", "", text),
    conflictModelSelect,
    (r: { num: number }) => div("conflict-preview", "preview #" + r.num),
    showDetail,
    setDetailBeforeClose,
    githubRestRetryAt,
    syncGithubRetryAt,
    githubRateLimitMessage,
    githubRestCallout,
    githubRestQueuedNote,
    () => {
      refreshed++;
    },
  );
  function findAll(root: MockNode, pred: (n: MockNode) => boolean): MockNode[] {
    const out: MockNode[] = [];
    const walk = (n: MockNode) => {
      if (pred(n)) out.push(n);
      for (const c of n.children) if (c && typeof c === "object") walk(c);
    };
    walk(root);
    return out;
  }
  function attemptClose(reason: "cancel" | "dismiss", origin?: MockNode) {
    if (detailBeforeClose && detailBeforeClose({ reason, origin }) === false) return false;
    detail.close();
    return true;
  }
  return {
    client,
    detail,
    getPanel: () => shownPanel!,
    getRefreshed: () => refreshed,
    getFocused: () => focused,
    hasCloseGuard: () => detailBeforeClose !== null,
    getSyncedRetryAts: () => syncedRetryAts,
    showDetail,
    setDetailBeforeClose,
    attemptClose,
    makeNode,
    findAll,
  };
}

test("clear selection resets every unblock group and disables continuation", () => {
  const { row } = fixture();
  const h = dialogHarness(async () => Response.json({}), { csrf: "initial" });
  h.client.unblockDialog([row(11), row(12)]);
  const panel = h.getPanel();
  const boxes = h.findAll(panel, (n) => n.tag === "input" && n.type === "checkbox");
  const clear = h.findAll(
    panel,
    (n) => n.tag === "button" && n.textContent === "Limpiar selección",
  )[0];
  const next = h.findAll(panel, (n) => n.tag === "button" && n.className.includes("primary"))[0];
  for (const input of boxes) {
    input.checked = true;
    input.onchange?.();
  }
  expect(next.disabled).toBeFalse();
  clear.onclick?.();
  expect(boxes.every((input) => !input.checked && !input.indeterminate)).toBeTrue();
  expect(next.disabled).toBeTrue();
  expect(clear.disabled).toBeTrue();
});

test("switching group dropdown preserves still-eligible selections and shows inline notice for cleared rows", () => {
  const { row } = fixture();
  const conflict1 = {
    ...row(11),
    num: 11,
    conflict: true,
    conflictFix: {
      result: "ready",
      models: [
        { family: "opus", provider: "Anthropic", available: true },
        { family: "astra", provider: "OpenAI", available: true },
      ],
    },
  };
  const conflict2 = {
    ...row(11),
    num: 15,
    conflict: true,
    conflictFix: {
      result: "ready",
      models: [
        { family: "opus", provider: "Anthropic", available: true },
        { family: "astra", provider: "OpenAI", available: false },
      ],
    },
  };
  const review1 = {
    ...row(12),
    num: 12,
    conflict: false,
    resolution: { ...row(12).resolution, status: "blocked", astra: "En pausa" },
  };
  const review2 = {
    ...row(13),
    num: 13,
    conflict: false,
    resolution: { ...row(13).resolution, status: "blocked", astra: "" },
  };
  const h = dialogHarness(async () => Response.json({}), { csrf: "initial" });
  h.client.unblockDialog([conflict1, conflict2, review1, review2]);
  const panel = h.getPanel();

  const groups = h.findAll(panel, (n) => n.className === "unblock-group");
  expect(groups).toHaveLength(2);
  const [conflictGroup, reviewGroup] = groups;

  const conflictSelect = h.findAll(conflictGroup, (n) => n.tag === "select")[0]!;
  const conflictCheckboxes = h.findAll(conflictGroup, (n) => n.tag === "input");
  const [conflictAll, c1Box, c2Box] = conflictCheckboxes;
  const conflictNotice = h.findAll(conflictGroup, (n) =>
    n.className.includes("unblock-notice"),
  )[0]!;
  const nextBtn = h.findAll(
    panel,
    (n) => n.tag === "button" && n.className.includes("primary"),
  )[0]!;

  // Select both conflict PRs under opus
  c1Box.checked = true;
  c1Box.onchange?.();
  c2Box.checked = true;
  c2Box.onchange?.();
  expect(conflictAll.checked).toBeTrue();
  expect(conflictAll.indeterminate).toBeFalse();
  expect(nextBtn.textContent).toBe("Continuar con 2 PRs");
  expect(conflictNotice.textContent).toBe("");

  // Switch conflict model to astra: PR #11 remains eligible, PR #15 becomes disabled
  conflictSelect.value = "astra";
  conflictSelect.onchange?.();
  expect(c1Box.checked).toBeTrue();
  expect(c1Box.disabled).toBeFalse();
  expect(c2Box.checked).toBeFalse();
  expect(c2Box.disabled).toBeTrue();
  expect(conflictAll.checked).toBeTrue();
  expect(conflictAll.indeterminate).toBeFalse();
  expect(conflictNotice.textContent).toContain("Se desmarcó 1 PR");
  expect(nextBtn.textContent).toBe("Continuar con 1 PR");

  // Switch back to opus: PR #11 stays checked, PR #15 re-enables unchecked, notice clears
  conflictSelect.value = "opus";
  conflictSelect.onchange?.();
  expect(c1Box.checked).toBeTrue();
  expect(c2Box.checked).toBeFalse();
  expect(c2Box.disabled).toBeFalse();
  expect(conflictAll.checked).toBeFalse();
  expect(conflictAll.indeterminate).toBeTrue();
  expect(conflictNotice.textContent).toBe("");
  expect(nextBtn.textContent).toBe("Continuar con 1 PR");

  // Review group: switch to discard, check both PRs, then switch back to astra
  const reviewSelect = h.findAll(reviewGroup, (n) => n.tag === "select")[0]!;
  const [reviewAll, r1Box, r2Box] = h.findAll(reviewGroup, (n) => n.tag === "input");
  const reviewNotice = h.findAll(reviewGroup, (n) => n.className.includes("unblock-notice"))[0]!;

  reviewSelect.value = "discard";
  reviewSelect.onchange?.();
  expect(r1Box.disabled).toBeFalse();
  expect(r2Box.disabled).toBeFalse();
  r1Box.checked = true;
  r1Box.onchange?.();
  r2Box.checked = true;
  r2Box.onchange?.();
  expect(reviewAll.checked).toBeTrue();
  expect(nextBtn.textContent).toBe("Continuar con 3 PRs");

  reviewSelect.value = "astra";
  reviewSelect.onchange?.();
  expect(r1Box.disabled).toBeTrue();
  expect(r1Box.checked).toBeFalse();
  expect(r2Box.disabled).toBeFalse();
  expect(r2Box.checked).toBeTrue();
  expect(reviewAll.checked).toBeTrue();
  expect(reviewNotice.textContent).toContain("Se desmarcó 1 PR");
  expect(nextBtn.textContent).toBe("Continuar con 2 PRs");
});

test("runUnblock reports in-flight active callbacks before each request and honors graceful stop", async () => {
  const { panel, task } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const events: string[] = [];
  let stopFlag = false;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const pr = body.get("pr");
    const action = body.get("action");
    events.push("fetch:" + action + "/" + pr);
    // Request stop while the first request is in flight
    if (pr === "12") stopFlag = true;
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const { runUnblock } = new Function(
    "data",
    "fetch",
    "setTimeout",
    `
    const updateCsrf = (token) => { data.csrf = token; };
    ${postFormSource}
    ${uiText("unblock.js")}
    return { runUnblock };
  `,
  )(data, send, queueMicrotask);

  const results = new Map<number, { result: string; error?: string }>();
  const outcome = await runUnblock(
    [task(12), task(13), task(14)],
    () => true,
    ({ r }: { r: { num: number } }, state: { result: string; error?: string }) => {
      events.push("report:" + r.num + ":" + state.result);
      results.set(r.num, state);
    },
    {
      shouldStop: () => stopFlag,
      onActive: ({ r }: { r: { num: number } }, { poll }: { poll: boolean }) => {
        events.push("active:" + r.num + ":" + (poll ? "poll" : "write"));
      },
    },
  );

  expect(outcome).toEqual({ sessionExpired: false, stopped: true });
  expect(events).toEqual([
    "active:12:write",
    "fetch:astra/12",
    "report:12:queued",
    "report:13:stopped",
    "report:14:stopped",
  ]);
  expect(results.get(12)?.result).toBe("queued");
  expect(results.get(13)?.result).toBe("stopped");
  expect(results.get(14)?.result).toBe("stopped");
});

test("execute renders live spinner, X de N counter, and footer stop button while preserving ready proposals", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  panel.conflicts.client = () => async () => {
    throw Error("unexpected");
  };
  panel.conflicts.prepare = async () => ({
    model: "test",
    branch: "stitch/test",
    base: sha(1),
    baseTree: sha(2),
    changes: [],
    blocks: [],
  });

  const calls: string[] = [];
  const secondReady = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/12") {
      secondReady.resolve();
      await secondRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [11, 12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  // Select PR #11 (conflict), PR #12 (review), PR #13 (review)
  const groups = h.findAll(root, (n) => n.className === "unblock-group");
  for (const g of groups) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  const nextBtn = h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!;
  nextBtn.onclick?.();

  // Accept consent and confirm
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  const confirmBtn = h.findAll(
    root,
    (n) => n.tag === "button" && n.className.includes("primary"),
  )[0]!;
  const execPromise = confirmBtn.onclick?.() as unknown as Promise<void>;

  // Wait until PR #12 is in flight (after PR #11 propose)
  await secondReady.promise;

  const progress = h.findAll(root, (n) => n.getAttribute("role") === "status")[0]!;
  const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
  const status12 = rowsDom[1]!.children[1] as {
    className: string;
    textContent: string;
    children: { className: string }[];
  };
  const status13 = rowsDom[2]!.children[1] as { textContent: string };
  expect(status12.className).toContain("unblock-active");
  expect(status12.children.some((c) => c.className === "spinner")).toBeTrue();
  expect(status12.textContent).toContain("Enviando…");
  expect(status13.textContent).toBe("Pendiente");
  expect(progress.textContent).toContain("0 de 3");

  // Click footer Stop button while PR #12 is in flight
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  const stopBtn = h.findAll(footer, (n) => n.tag === "button")[0]!;
  expect(stopBtn.textContent).toBe("Detener");
  stopBtn.onclick?.();
  expect(stopBtn.disabled).toBeTrue();
  expect(stopBtn.textContent).toBe("Deteniendo…");
  expect(progress.textContent).toContain("Deteniendo tras el envío en curso");

  // Release in-flight PR #12 and let execute finish
  secondRelease.resolve();
  await execPromise;

  // PR #13 was never submitted; PR #12 completed; PR #11 was stopped while pending
  expect(calls).toEqual(["propose/11", "astra/12"]);
  expect(status12.textContent).toBe("Astra en cola");
  expect(status13.textContent).toBe("Detenido antes de enviar");
  expect(progress.textContent).toContain("Envío detenido (1 de 3)");

  // Footer swapped to Cerrar + Reintentar pendientes (only queued PR #13 is retryable; pending PR #11 is excluded)
  const footerButtons = h.findAll(footer, (n) => n.tag === "button");
  expect(footerButtons.map((b) => b.textContent)).toEqual(["Cerrar", "Reintentar pendientes (1)"]);
});

test("stopping mid-batch preserves already-ready conflict proposals for review alongside Cerrar", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];
  const secondReady = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "status/11") {
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-11",
        changes: [],
        blocks: [],
      });
    }
    if (key === "astra/12") {
      secondReady.resolve();
      await secondRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const pr11 = {
    ...data.rows.find((r) => r.num === 11)!,
    conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
  };
  const rows = [pr11, data.rows.find((r) => r.num === 12)!, data.rows.find((r) => r.num === 13)!];
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  const execPromise = h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>;

  await secondReady.promise;
  const progress = h.findAll(root, (n) => n.getAttribute("role") === "status")[0]!;
  expect(progress.textContent).toContain("1 de 3");

  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  h.findAll(footer, (n) => n.tag === "button")[0]!.onclick?.();
  secondRelease.resolve();
  await execPromise;

  expect(calls).toEqual(["status/11", "astra/12"]);
  expect(progress.textContent).toContain("Envío detenido (2 de 3)");
  expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(1);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Reintentar pendientes (1)",
    "Aplicar propuestas",
  ]);
});

test("runUnblock marks active, queued, and pending reports as aborted on thrown network errors", async () => {
  const { task } = fixture();
  let calls = 0;
  const run = new Function(
    "data",
    "fetch",
    "setTimeout",
    `
    const updateCsrf = (token) => { data.csrf = token; };
    ${postFormSource}
    ${uiText("classification.js")}
    ${uiText("unblock.js")}
    return runUnblock;
  `,
  )(
    { csrf: "initial" },
    async () => {
      calls++;
      if (calls === 1) return Response.json({ csrf: "next", result: "preparing" });
      throw Error("network down");
    },
    queueMicrotask,
  );

  const reports = new Map<number, { result: string; aborted?: boolean; error?: string }>();
  const outcome = await run(
    [task(11), task(12), task(13)],
    () => true,
    (
      { r }: { r: { num: number } },
      state: { result: string; aborted?: boolean; error?: string },
    ) => {
      reports.set(r.num, state);
    },
  );

  expect(outcome).toEqual({ sessionExpired: false, aborted: true });
  expect(reports.get(12)).toMatchObject({ result: "error", aborted: true });
  expect(reports.get(12)?.error).toContain("Sin confirmación");
  expect(reports.get(13)).toMatchObject({ result: "error", aborted: true });
  expect(reports.get(13)?.error).toContain("Sin enviar");
  expect(reports.get(11)).toMatchObject({ result: "error", aborted: true });
  expect(reports.get(11)?.error).toContain("Consultá el estado desde el PR");
});

test("execute excludes session_expired PRs from done count and renders alert banner", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];

  const send = async (
    path: string,
    { body, headers }: { body: URLSearchParams; headers?: Record<string, string> },
  ) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/13") panel.sessions.delete(sid);
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: {
          cookie: "__Host-stitch=" + sid,
          origin,
          ...(headers ?? {}),
        },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
  const status12 = rowsDom[0]!.children[1] as { textContent: string };
  const status13 = rowsDom[1]!.children[1] as { textContent: string };
  const status14 = rowsDom[2]!.children[1] as { textContent: string };
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;

  expect(calls).toEqual(["astra/12", "astra/13"]);
  expect(progress.className).toBe("orange");
  expect(progress.getAttribute("role")).toBe("alert");
  expect(progress.textContent).toContain("Tu sesión venció (1 de 3)");
  expect(status12.textContent).toBe("Astra en cola");
  expect(status13.textContent).toContain("Tu sesión venció");
  expect(status14.textContent).toContain("Sin enviar");
  expect(h.findAll(footer, (n) => n.tag === "a").map((a) => a.textContent)).toEqual([
    "Iniciar sesión",
  ]);
});

test("execute excludes aborted PRs on mid-batch network error, renders alert banner, and preserves ready proposals", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "status/11") {
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-11",
        changes: [],
        blocks: [],
      });
    }
    if (key === "astra/12") throw Error("network reset");
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const pr11 = {
    ...data.rows.find((r) => r.num === 11)!,
    conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
  };
  const rows = [pr11, data.rows.find((r) => r.num === 12)!, data.rows.find((r) => r.num === 13)!];
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
  const status11 = rowsDom[0]!.children[1] as { textContent: string };
  const status12 = rowsDom[1]!.children[1] as { textContent: string };
  const status13 = rowsDom[2]!.children[1] as { textContent: string };
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;

  expect(calls).toEqual(["status/11", "astra/12"]);
  expect(progress.className).toBe("orange");
  expect(progress.getAttribute("role")).toBe("alert");
  expect(progress.textContent).toBe(
    "Envío interrumpido por un error de red (1 de 3). Revisá el PR sin confirmación en GitHub; 1 PR quedó sin enviar y podés reintentarlo ahora.",
  );
  expect(status11.textContent).toBe("Propuesta lista");
  expect(status12.textContent).toContain("Sin confirmación");
  expect(status13.textContent).toContain("Sin enviar");
  expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(1);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Reintentar pendientes (1)",
    "Aplicar propuestas",
  ]);
});

test("execute reports 0 de N when the first PR throws a network error, while normal stale errors still count as processed", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);

  // Case 1: Network error on very first PR -> 0 de 2
  const hAbort = dialogHarness(async () => {
    throw Error("offline");
  }, data);
  hAbort.client.unblockDialog([
    data.rows.find((r) => r.num === 12)!,
    data.rows.find((r) => r.num === 13)!,
  ]);
  const rootAbort = hAbort.getPanel();
  for (const g of hAbort.findAll(rootAbort, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = hAbort.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  hAbort
    .findAll(rootAbort, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.();
  for (const consent of hAbort.findAll(rootAbort, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (hAbort
    .findAll(rootAbort, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const abortProgress = hAbort.findAll(rootAbort, (n) => n.tag === "p")[0]!;
  const abortFooter = hAbort.findAll(rootAbort, (n) => n.className.includes("dialog-actions"))[0]!;
  expect(abortProgress.className).toBe("orange");
  expect(abortProgress.getAttribute("role")).toBe("alert");
  expect(abortProgress.textContent).toBe(
    "Envío interrumpido por un error de red (0 de 2). Revisá el PR sin confirmación en GitHub; 1 PR quedó sin enviar y podés reintentarlo ahora.",
  );
  expect(hAbort.findAll(abortFooter, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Reintentar pendientes (1)",
  ]);

  // Case 2: Normal per-PR stale 409 error -> excluded from completed count and reported as error
  const hStale = dialogHarness(async (path, { body }) => {
    if (body.get("pr") === "12") return new Response("stale", { status: 409 });
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  }, data);
  hStale.client.unblockDialog([
    data.rows.find((r) => r.num === 12)!,
    data.rows.find((r) => r.num === 13)!,
  ]);
  const rootStale = hStale.getPanel();
  for (const g of hStale.findAll(rootStale, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = hStale.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  hStale
    .findAll(rootStale, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.();
  for (const consent of hStale.findAll(rootStale, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (hStale
    .findAll(rootStale, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const staleProgress = hStale.findAll(rootStale, (n) => n.tag === "p")[0]!;
  expect(staleProgress.getAttribute("role")).toBe("status");
  expect(staleProgress.textContent).toContain("1 de 2 · 1 con error");
});

test("execute registers close guard during active run, intercepts Escape and X with inline confirm, and clears guard on completion", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const firstReady = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const calls: string[] = [];

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/12") {
      firstReady.resolve();
      await firstRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  // Picker view has no close guard
  expect(h.hasCloseGuard()).toBeFalse();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  const execPromise = h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>;

  await firstReady.promise;
  expect(h.hasCloseGuard()).toBeTrue();

  const confirmBanner = h.findAll(root, (n) => n.className.includes("pause-confirm"))[0]!;
  expect(confirmBanner.hidden).toBeTrue();
  expect(confirmBanner.getAttribute("role")).toBe("alert");

  // Pressing Escape is intercepted and shows inline confirmation banner
  const triggerOrigin = h.makeNode("button", "dismiss", "×");
  expect(h.attemptClose("cancel", triggerOrigin)).toBeFalse();
  expect(h.detail.open).toBeTrue();
  expect(confirmBanner.hidden).toBeFalse();

  const [keepBtn, stopAndCloseBtn] = h.findAll(confirmBanner, (n) => n.tag === "button");
  expect(keepBtn.textContent).toBe("Seguir enviando");
  expect(stopAndCloseBtn.textContent).toBe("Detener y cerrar");
  expect(h.getFocused()).toBe(keepBtn);

  // Repeated Escape while focus is inside the banner retains the original trigger origin
  expect(h.attemptClose("cancel", keepBtn)).toBeFalse();
  expect(confirmBanner.hidden).toBeFalse();
  expect(h.getFocused()).toBe(keepBtn);

  // Clicking "Seguir enviando" hides banner and restores focus
  keepBtn.onclick?.();
  expect(confirmBanner.hidden).toBeTrue();
  expect(h.getFocused()).toBe(triggerOrigin);
  expect(h.detail.open).toBeTrue();

  // Clicking X is also intercepted; let the run finish normally and verify guard clears
  expect(h.attemptClose("dismiss", triggerOrigin)).toBeFalse();
  expect(confirmBanner.hidden).toBeFalse();
  firstRelease.resolve();
  await execPromise;

  expect(calls).toEqual(["astra/12", "astra/13"]);
  expect(confirmBanner.hidden).toBeTrue();
  expect(h.hasCloseGuard()).toBeFalse();
  expect(h.attemptClose("cancel")).toBeTrue();
  expect(h.detail.open).toBeFalse();
});

test("confirming inline close banner stops pending sends and closes #detail", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const firstReady = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const calls: string[] = [];

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/12") {
      firstReady.resolve();
      await firstRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  const execPromise = h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>;

  await firstReady.promise;
  expect(h.attemptClose("dismiss")).toBeFalse();
  const confirmBanner = h.findAll(root, (n) => n.className.includes("pause-confirm"))[0]!;
  const [, stopAndCloseBtn] = h.findAll(confirmBanner, (n) => n.tag === "button");
  stopAndCloseBtn.onclick?.();

  expect(h.detail.open).toBeFalse();
  expect(h.hasCloseGuard()).toBeFalse();
  firstRelease.resolve();
  await execPromise;

  // Only the in-flight request ran; PR #13 and #14 were never sent
  expect(calls).toEqual(["astra/12"]);
  expect(h.getRefreshed()).toBeGreaterThanOrEqual(1);
});

test("settling an aborted pass after 'Detener y cerrar' preserves a newer dialog's close guard", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const firstReady = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  const calls: string[] = [];

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/12") {
      firstReady.resolve();
      await firstRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  const execPromise = h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>;

  await firstReady.promise;
  expect(h.attemptClose("dismiss")).toBeFalse();
  const confirmBanner = h.findAll(root, (n) => n.className.includes("pause-confirm"))[0]!;
  const [, stopAndCloseBtn] = h.findAll(confirmBanner, (n) => n.tag === "button");
  stopAndCloseBtn.onclick?.();
  expect(h.detail.open).toBeFalse();
  expect(h.hasCloseGuard()).toBeFalse();

  // Another dialog (e.g. selectorDetail) opens and registers its own close guard before the old request finishes
  const otherPanel = h.makeNode("div", "selector-panel");
  h.showDetail("Selector de modelos", otherPanel);
  let otherGuardCalls = 0;
  h.setDetailBeforeClose(() => {
    otherGuardCalls++;
    return false;
  });
  expect(h.detail.open).toBeTrue();
  expect(h.hasCloseGuard()).toBeTrue();
  expect(root.isConnected).toBeFalse();

  // When the old in-flight request settles, it must not clear the newer dialog's close guard
  firstRelease.resolve();
  await execPromise;

  expect(calls).toEqual(["astra/12"]);
  expect(h.hasCloseGuard()).toBeTrue();
  expect(h.attemptClose("cancel")).toBeFalse();
  expect(otherGuardCalls).toBe(1);
  expect(h.detail.open).toBeTrue();
});

test("rate_limited defers remaining discards without extra REST calls while letting astra and propose finish with accurate counts", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const retryAt = Date.now() + 10 * 60_000;
  const calls: string[] = [];

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "status/11") {
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-11",
        changes: [],
        blocks: [],
      });
    }
    if (key === "discard/12") {
      return Response.json({ csrf: data.csrf, result: "rate_limited", retryAt });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const pr11 = {
    ...data.rows.find((r) => r.num === 11)!,
    conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
  };
  const rows = [
    pr11,
    data.rows.find((r) => r.num === 12)!,
    data.rows.find((r) => r.num === 13)!,
    data.rows.find((r) => r.num === 14)!,
  ];
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  // Switch review group to discard, select all 4 PRs
  const groups = h.findAll(root, (n) => n.className === "unblock-group");
  const reviewSelect = h.findAll(groups[1]!, (n) => n.tag === "select")[0]!;
  reviewSelect.value = "discard";
  reviewSelect.onchange?.();
  for (const g of groups) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();

  // In confirmation view, switch PR #14 back to astra so batch has: status/11, discard/12, discard/13, astra/14
  const perPrSelects = h.findAll(root, (n) => n.tag === "select");
  expect(perPrSelects).toHaveLength(3);
  perPrSelects[2]!.value = "astra";
  perPrSelects[2]!.onchange?.();

  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  // discard/13 was NEVER sent; status/11 and astra/14 still ran and succeeded
  expect(calls).toEqual(["status/11", "discard/12", "astra/14"]);
  expect(h.getSyncedRetryAts()).toEqual([retryAt]);

  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  expect(progress.textContent).toContain("2 de 4 · 2 postergados");

  const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
  expect(rowsDom).toHaveLength(4);
  expect((rowsDom[0]!.children[1] as { textContent: string }).textContent).toBe("Propuesta lista");
  expect((rowsDom[1]!.children[1] as { textContent: string }).textContent).toContain(
    "No se cerró el PR.",
  );
  expect((rowsDom[2]!.children[1] as { textContent: string }).textContent).toContain(
    "Cierre postergado sin enviar.",
  );
  expect((rowsDom[3]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");
});

test("active GitHub REST cooldown renders githubRestCallout in picker and confirmation views before submission", () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = {
    ...panel.snapshot(panel.sessions.get(sid)!.csrf),
    githubRetryAt: Date.now() + 15 * 60_000,
  };
  const h = dialogHarness(async () => Response.json({}), data);
  const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  // Picker view shows github-limit-callout
  const pickerCallouts = h.findAll(root, (n) => n.className === "github-limit-callout");
  expect(pickerCallouts).toHaveLength(1);
  expect(pickerCallouts[0]!.textContent).toContain("Límite de consultas REST de GitHub activo");

  // Select PR #12 as discard and advance to confirmation
  const reviewSelect = h.findAll(root, (n) => n.tag === "select")[0]!;
  reviewSelect.value = "discard";
  reviewSelect.onchange?.();
  const [, box12] = h.findAll(root, (n) => n.tag === "input");
  box12.checked = true;
  box12.onchange?.();
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();

  // Confirmation view shows github-limit-callout for discard
  const confirmCallouts = h.findAll(root, (n) => n.className === "github-limit-callout");
  expect(confirmCallouts).toHaveLength(1);
  expect(confirmCallouts[0]!.textContent).toContain("acciones manuales de PR en GitHub");
});

test("applying conflict proposals updates only targeted rows in place and preserves first-pass outcomes and unselected proposals", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const applyReady = Promise.withResolvers<void>();
  const applyRelease = Promise.withResolvers<void>();
  const calls: string[] = [];

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "status/11" || key === "status/15") {
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-" + body.get("pr"),
        changes: [],
        blocks: [],
      });
    }
    if (key === "apply/11") {
      applyReady.resolve();
      await applyRelease.promise;
      return Response.json({ csrf: data.csrf, result: "applied" });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const pr11 = {
    ...data.rows.find((r) => r.num === 11)!,
    num: 11,
    conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
  };
  const pr15 = {
    ...pr11,
    num: 15,
    sha: sha(15),
    title: "PR 15",
  };
  const pr12 = data.rows.find((r) => r.num === 12)!;
  const pr13 = data.rows.find((r) => r.num === 13)!;

  h.client.unblockDialog([pr11, pr15, pr12, pr13]);
  const root = h.getPanel();

  // Select all 4 PRs (2 conflict proposals + 2 review blockers)
  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const resultsListBefore = h.findAll(root, (n) => n.className === "unblock-results")[0]!;
  const rowsBefore = h.findAll(resultsListBefore, (n) => n.className === "unblock-summary");
  expect(rowsBefore).toHaveLength(4);
  expect((rowsBefore[0]!.children[1] as { textContent: string }).textContent).toBe(
    "Propuesta lista",
  );
  expect((rowsBefore[1]!.children[1] as { textContent: string }).textContent).toBe(
    "Propuesta lista",
  );
  expect((rowsBefore[2]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");
  expect((rowsBefore[3]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");

  // Select ONLY PR #11's proposal (leave PR #15 unselected)
  const proposalBoxes = h.findAll(root, (n) => n.className === "unblock-proposal");
  expect(proposalBoxes).toHaveLength(2);
  const pr11Checkbox = h.findAll(proposalBoxes[0]!, (n) => n.tag === "input")[0]!;
  pr11Checkbox.checked = true;
  pr11Checkbox.onchange?.();

  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  const applyBtn = h.findAll(
    footer,
    (n) => n.tag === "button" && n.className.includes("primary"),
  )[0]!;
  expect(applyBtn.textContent).toBe("Aplicar a 1 PR");

  const pass2Promise = applyBtn.onclick?.() as unknown as Promise<void>;
  await applyReady.promise;

  // Close guard is active again during Pass 2
  expect(h.hasCloseGuard()).toBeTrue();
  expect(h.attemptClose("cancel")).toBeFalse();

  applyRelease.resolve();
  await pass2Promise;

  // Close guard cleared after Pass 2
  expect(h.hasCloseGuard()).toBeFalse();
  expect(calls).toEqual(["status/11", "status/15", "astra/12", "astra/13", "apply/11"]);

  // Same results list instance and all 4 first-pass rows preserved; only PR #11 updated in place
  const resultsListAfter = h.findAll(root, (n) => n.className === "unblock-results")[0]!;
  expect(resultsListAfter).toBe(resultsListBefore);
  const rowsAfter = h.findAll(resultsListAfter, (n) => n.className === "unblock-summary");
  expect(rowsAfter).toHaveLength(4);
  expect((rowsAfter[0]!.children[1] as { textContent: string }).textContent).toBe(
    "Rama actualizada",
  );
  expect((rowsAfter[1]!.children[1] as { textContent: string }).textContent).toBe(
    "Propuesta lista",
  );
  expect((rowsAfter[2]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");
  expect((rowsAfter[3]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");

  // Unselected proposal for PR #15 remains visible
  const remainingProposals = h.findAll(root, (n) => n.className === "unblock-proposal");
  expect(remainingProposals).toHaveLength(1);
  expect(remainingProposals[0]!.textContent).toContain("spoty-stats #15");
});

test("in-place retry after network abort retries only unsent PRs, skips completed and unconfirmed PRs, and keeps close guard active", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];
  const retryReady = Promise.withResolvers<void>();
  const retryRelease = Promise.withResolvers<void>();
  let failNetwork = true;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/13" && failNetwork) {
      failNetwork = false;
      throw Error("network down");
    }
    if (key === "astra/14") {
      retryReady.resolve();
      await retryRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
  const status12 = rowsDom[0]!.children[1] as { className: string; textContent: string };
  const status13 = rowsDom[1]!.children[1] as { className: string; textContent: string };
  const status14 = rowsDom[2]!.children[1] as { className: string; textContent: string };
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;

  expect(calls).toEqual(["astra/12", "astra/13"]);
  expect(status12.textContent).toBe("Astra en cola");
  expect(status13.textContent).toContain("Sin confirmación");
  expect(status13.textContent).toContain("Excluido del reintento automático");
  expect(status14.textContent).toBe("Sin enviar · listo para reintentar");
  expect(progress.textContent).toBe(
    "Envío interrumpido por un error de red (1 de 3). Revisá el PR sin confirmación en GitHub; 1 PR quedó sin enviar y podés reintentarlo ahora.",
  );

  const footerButtons = h.findAll(footer, (n) => n.tag === "button");
  expect(footerButtons.map((b) => b.textContent)).toEqual(["Cerrar", "Reintentar pendientes (1)"]);
  const retryBtn = footerButtons[1]!;
  expect(retryBtn.className).toContain("primary");

  // Trigger in-place retry
  const retryPromise = retryBtn.onclick?.() as unknown as Promise<void>;
  await retryReady.promise;
  expect(h.hasCloseGuard()).toBeTrue();
  expect(h.attemptClose("cancel")).toBeFalse();
  // Completed and unconfirmed rows are preserved untouched while retrying PR #14
  expect(status12.textContent).toBe("Astra en cola");
  expect(status13.textContent).toContain("Sin confirmación");

  retryRelease.resolve();
  await retryPromise;

  expect(h.hasCloseGuard()).toBeFalse();
  expect(calls).toEqual(["astra/12", "astra/13", "astra/14"]);
  expect(status12.textContent).toBe("Astra en cola");
  expect(status13.textContent).toContain("Sin confirmación");
  expect(status14.textContent).toBe("Astra en cola");
  expect(progress.textContent).toContain("2 de 3");
  expect(progress.textContent).toContain("Revisá el PR sin confirmación en GitHub");
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
});

test("in-place retry after manual stop retries queued PRs while skipping completed and pending-stopped PRs", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  panel.conflicts.client = () => async () => {
    throw Error("unexpected");
  };
  panel.conflicts.prepare = async () => ({
    model: "test",
    branch: "stitch/test",
    base: sha(1),
    baseTree: sha(2),
    changes: [],
    blocks: [],
  });
  const calls: string[] = [];
  const secondReady = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/12") {
      secondReady.resolve();
      await secondRelease.promise;
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [11, 12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  const execPromise = h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>;

  await secondReady.promise;
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  h.findAll(footer, (n) => n.tag === "button")[0]!.onclick?.();
  secondRelease.resolve();
  await execPromise;

  expect(calls).toEqual(["propose/11", "astra/12"]);
  const [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryBtn.textContent).toBe("Reintentar pendientes (1)");

  await (retryBtn.onclick?.() as unknown as Promise<void>);

  expect(calls).toEqual(["propose/11", "astra/12", "astra/13"]);
  const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
  expect((rowsDom[0]!.children[1] as { textContent: string }).textContent).toContain("Detenido");
  expect((rowsDom[1]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");
  expect((rowsDom[2]!.children[1] as { textContent: string }).textContent).toBe("Astra en cola");
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
});

test("a retry keeps the confirmed repository and head when two repos share a PR number", async () => {
  const { row } = fixture();
  const first = row(12);
  const second = { ...first, repo: "other", sha: sha(77) };
  const calls: string[][] = [];
  const h = dialogHarness(
    async (_path, { body }) => {
      calls.push(["repo", "pr", "sha"].map((key) => body.get(key) ?? ""));
      return calls.length === 1
        ? new Response("stale", { status: 409 })
        : Response.json({ result: "queued" });
    },
    { csrf: "initial" },
  );
  h.client.unblockDialog([first, second]);
  const panel = h.getPanel();
  const select = () => {
    for (const input of h.findAll(panel, (n) => n.tag === "input")) {
      input.checked = true;
      input.onchange?.();
    }
  };
  const primary = () =>
    h.findAll(panel, (n) => n.tag === "button" && n.className.includes("primary"))[0];
  select();
  primary().onclick?.();
  select();
  await primary().onclick?.();
  const retry = h.findAll(
    panel,
    (n) => n.tag === "button" && n.textContent === "Reintentar pendientes (1)",
  )[0];
  await retry.onclick?.();
  expect(calls).toEqual([
    [first.repo, "12", first.sha],
    [second.repo, "12", second.sha],
    [first.repo, "12", first.sha],
  ]);
});

test("in-place retry after per-PR server error retries failed PR without closing the dialog", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];
  let fail12 = true;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "astra/12" && fail12) {
      fail12 = false;
      return new Response("stale", { status: 409 });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  expect(calls).toEqual(["astra/12", "astra/13"]);
  expect(progress.textContent).toContain("1 de 2 · 1 con error");
  expect(progress.textContent).toContain("Podés reintentar 1 PR pendiente desde acá.");
  const footerButtons = h.findAll(footer, (n) => n.tag === "button");
  expect(footerButtons.map((b) => b.textContent)).toEqual(["Cerrar", "Reintentar pendientes (1)"]);

  await (footerButtons[1]!.onclick?.() as unknown as Promise<void>);

  expect(calls).toEqual(["astra/12", "astra/13", "astra/12"]);
  expect(progress.textContent).toContain("2 de 2");
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
  expect(h.getRefreshed()).toBe(0);
});

test("rate-limited discard PRs show githubRestCallout, block retry while cooldown is active, and keep summary aligned with retry button before and after expiration", async () => {
  // Case 1: 2 rate-limited discards + 1 failed non-discard PR; retry non-discard immediately, then wait for cooldown expiry
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const clock = createFakeClock(1_700_000_000_000);
    const retryAt = clock.now() + 10 * 60_000;
    const calls: string[] = [];
    let fail14 = true;
    let rateLimit12 = true;

    const send = async (path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "discard/12" && rateLimit12) {
        rateLimit12 = false;
        return Response.json({ csrf: data.csrf, result: "rate_limited", retryAt });
      }
      if (key === "astra/14" && fail14) {
        fail14 = false;
        return new Response("stale", { status: 409 });
      }
      return panel.handle(
        new Request(origin + path, {
          method: "POST",
          body,
          headers: { cookie: "__Host-stitch=" + sid, origin },
        }),
      );
    };

    const h = dialogHarness(send, data, clock);
    const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
    h.client.unblockDialog(rows);
    const root = h.getPanel();

    const reviewSelect = h.findAll(root, (n) => n.tag === "select")[0]!;
    reviewSelect.value = "discard";
    reviewSelect.onchange?.();
    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();

    // Keep #12 and #13 as discard, switch #14 to astra
    const perPrSelects = h.findAll(root, (n) => n.tag === "select");
    perPrSelects[2]!.value = "astra";
    perPrSelects[2]!.onchange?.();

    for (const consent of h.findAll(root, (n) => n.tag === "input")) {
      consent.checked = true;
      consent.onchange?.();
    }
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    // #12 and #13 are rate-limited discards, #14 failed with 409 (non-discard -> immediately retryable)
    expect(calls).toEqual(["discard/12", "astra/14"]);
    const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
    const callouts = h.findAll(root, (n) => n.className === "github-limit-callout");
    expect(callouts).toHaveLength(1);
    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
    const [, retryNonDiscardBtn] = h.findAll(footer, (n) => n.tag === "button");
    expect(retryNonDiscardBtn.textContent).toBe("Reintentar pendientes (1)");
    expect(retryNonDiscardBtn.disabled).toBeFalse();
    expect(progress.textContent).toBe(
      "0 de 3 · 1 con error · 2 postergados · Podés reintentar 1 PR pendiente ahora; 2 cierres quedan en pausa por la cuota de GitHub.",
    );

    // Clicking retry runs ONLY astra/14 and does NOT resubmit rate-limited discards
    await (retryNonDiscardBtn.onclick?.() as unknown as Promise<void>);
    expect(calls).toEqual(["discard/12", "astra/14", "astra/14"]);

    // Now only the 2 rate-limited discards remain; callout stays visible, retry is disabled, and summary does not offer immediate retry
    expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(1);
    const [, retryDiscardsBtn] = h.findAll(footer, (n) => n.tag === "button");
    expect(retryDiscardsBtn.textContent).toBe("Reintentar pendientes (2)");
    expect(retryDiscardsBtn.disabled).toBeTrue();
    expect(progress.textContent).toBe(
      "1 de 3 · 2 postergados · Podrás reintentar 2 cierres pendientes cuando finalice el límite de GitHub.",
    );

    // Defensive guard: invoking onclick while cooldown is still active does not send requests
    retryDiscardsBtn.onclick?.();
    expect(calls).toEqual(["discard/12", "astra/14", "astra/14"]);

    // Advance fake clock past cooldown expiration: button enables and summary updates to match
    clock.advanceBy(10 * 60_000 + 50);
    expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
    expect(retryDiscardsBtn.textContent).toBe("Reintentar pendientes (2)");
    expect(retryDiscardsBtn.disabled).toBeFalse();
    expect(progress.textContent).toBe(
      "1 de 3 · 2 postergados · Podés reintentar 2 PRs pendientes desde acá.",
    );

    await (retryDiscardsBtn.onclick?.() as unknown as Promise<void>);
    expect(calls).toEqual(["discard/12", "astra/14", "astra/14", "discard/12", "discard/13"]);
    expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
    ]);
  }

  // Case 2: 2 rate-limited discards + 1 failed non-discard PR; wait for cooldown expiry without retrying first
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const clock = createFakeClock(1_700_000_000_000);
    const retryAt = clock.now() + 5 * 60_000;
    const calls: string[] = [];
    let fail14 = true;
    let rateLimit12 = true;

    const send = async (path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "discard/12" && rateLimit12) {
        rateLimit12 = false;
        return Response.json({ csrf: data.csrf, result: "rate_limited", retryAt });
      }
      if (key === "astra/14" && fail14) {
        fail14 = false;
        return new Response("stale", { status: 409 });
      }
      return panel.handle(
        new Request(origin + path, {
          method: "POST",
          body,
          headers: { cookie: "__Host-stitch=" + sid, origin },
        }),
      );
    };

    const h = dialogHarness(send, data, clock);
    const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
    h.client.unblockDialog(rows);
    const root = h.getPanel();

    const reviewSelect = h.findAll(root, (n) => n.tag === "select")[0]!;
    reviewSelect.value = "discard";
    reviewSelect.onchange?.();
    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();

    const perPrSelects = h.findAll(root, (n) => n.tag === "select");
    perPrSelects[2]!.value = "astra";
    perPrSelects[2]!.onchange?.();

    for (const consent of h.findAll(root, (n) => n.tag === "input")) {
      consent.checked = true;
      consent.onchange?.();
    }
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
    const [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");

    // Before cooldown expiry: button offers 1 available PR and summary matches (1 now, 2 paused)
    expect(retryBtn.textContent).toBe("Reintentar pendientes (1)");
    expect(retryBtn.disabled).toBeFalse();
    expect(progress.textContent).toBe(
      "0 de 3 · 1 con error · 2 postergados · Podés reintentar 1 PR pendiente ahora; 2 cierres quedan en pausa por la cuota de GitHub.",
    );

    // After cooldown expiry: button expands to 3 PRs and summary updates to offer all 3 PRs
    clock.advanceBy(5 * 60_000 + 50);
    expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
    expect(retryBtn.textContent).toBe("Reintentar pendientes (3)");
    expect(retryBtn.disabled).toBeFalse();
    expect(progress.textContent).toBe(
      "0 de 3 · 1 con error · 2 postergados · Podés reintentar 3 PRs pendientes desde acá.",
    );

    await (retryBtn.onclick?.() as unknown as Promise<void>);
    expect(calls).toEqual(["discard/12", "astra/14", "discard/12", "discard/13", "astra/14"]);
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
    ]);
  }
});

test("mixed pass with conflict proposals and failed PRs preserves remainingProposals before and after retry", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const calls: string[] = [];
  let fail12 = true;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "status/11") {
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-11",
        changes: [],
        blocks: [],
      });
    }
    if (key === "apply/11") {
      return Response.json({ csrf: data.csrf, result: "applied" });
    }
    if (key === "astra/12" && fail12) {
      fail12 = false;
      return new Response("stale", { status: 409 });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data);
  const pr11 = {
    ...data.rows.find((r) => r.num === 11)!,
    conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
  };
  const pr12 = data.rows.find((r) => r.num === 12)!;
  h.client.unblockDialog([pr11, pr12]);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(1);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Reintentar pendientes (1)",
    "Aplicar propuestas",
  ]);

  // Retry failed PR #12 first
  const [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");
  await (retryBtn.onclick?.() as unknown as Promise<void>);

  expect(calls).toEqual(["status/11", "astra/12", "astra/12"]);
  // Proposal for PR #11 is still present and selectable after retry
  const proposalsAfterRetry = h.findAll(root, (n) => n.className === "unblock-proposal");
  expect(proposalsAfterRetry).toHaveLength(1);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Aplicar propuestas",
  ]);

  const proposalCheckbox = h.findAll(proposalsAfterRetry[0]!, (n) => n.tag === "input")[0]!;
  expect(proposalCheckbox.disabled).toBeFalse();
  proposalCheckbox.checked = true;
  proposalCheckbox.onchange?.();
  const applyBtn = h.findAll(
    footer,
    (n) => n.tag === "button" && n.className.includes("primary"),
  )[0]!;
  expect(applyBtn.textContent).toBe("Aplicar a 1 PR");
  await (applyBtn.onclick?.() as unknown as Promise<void>);

  expect(calls).toEqual(["status/11", "astra/12", "astra/12", "apply/11"]);
  expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(0);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
});

test("unknown and unconfirmed outcomes are excluded from one-click retry and noted in the recovery summary", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);

  const send = async (_path: string, { body }: { body: URLSearchParams }) => {
    if (body.get("pr") === "12") return Response.json({ csrf: data.csrf, result: "unconfirmed" });
    return Response.json({ csrf: data.csrf, result: "unknown" });
  };

  const h = dialogHarness(send, data);
  const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  expect(progress.textContent).toContain("Revisá los 2 PRs sin confirmación en GitHub");
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
});

test("extended GitHub REST cooldown reschedules refresh timer and automatically re-enables retry after extension", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const clock = createFakeClock(1_700_000_000_000);
  const initialRetryAt = clock.now() + 60_000;
  const extendedRetryAt = clock.now() + 180_000;
  const calls: string[] = [];
  let rateLimitFirst = true;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "discard/12" && rateLimitFirst) {
      rateLimitFirst = false;
      return Response.json({ csrf: data.csrf, result: "rate_limited", retryAt: initialRetryAt });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data, clock);
  const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  const reviewSelect = h.findAll(root, (n) => n.tag === "select")[0]!;
  reviewSelect.value = "discard";
  reviewSelect.onchange?.();
  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("discard"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  expect(calls).toEqual(["discard/12"]);
  expect(clock.pendingCount()).toBe(1);
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")[0]!.textContent).toContain(
    String(initialRetryAt),
  );
  let [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryBtn.textContent).toBe("Reintentar pendientes (2)");
  expect(retryBtn.disabled).toBeTrue();

  // GitHub extends the rate-limit cooldown before the initial timer fires
  data.githubRetryAt = extendedRetryAt;
  clock.advanceBy(60_050);

  // Still paused until the extended expiration, callout updated, and a new timer is scheduled
  expect(clock.pendingCount()).toBe(1);
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")[0]!.textContent).toContain(
    String(extendedRetryAt),
  );
  [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryBtn.disabled).toBeTrue();

  // Advancing past the extended expiration automatically clears the callout and re-enables retry
  clock.advanceBy(120_000);

  expect(clock.pendingCount()).toBe(0);
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
  [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryBtn.textContent).toBe("Reintentar pendientes (2)");
  expect(retryBtn.disabled).toBeFalse();

  await (retryBtn.onclick?.() as unknown as Promise<void>);
  expect(calls).toEqual(["discard/12", "discard/12", "discard/13"]);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
});

test("GitHub REST cooldown expiration updates retry controls without rebuilding proposals or clearing user selection", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const clock = createFakeClock(1_700_000_000_000);
  const retryAt = clock.now() + 60_000;
  const calls: string[] = [];
  let rateLimitFirst = true;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "status/11") {
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-11",
        changes: [],
        blocks: [],
      });
    }
    if (key === "apply/11") {
      return Response.json({ csrf: data.csrf, result: "applied" });
    }
    if (key === "discard/12" && rateLimitFirst) {
      rateLimitFirst = false;
      return Response.json({ csrf: data.csrf, result: "rate_limited", retryAt });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data, clock);
  const pr11 = {
    ...data.rows.find((r) => r.num === 11)!,
    conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
  };
  const rows = [pr11, data.rows.find((r) => r.num === 12)!, data.rows.find((r) => r.num === 13)!];
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  const reviewSelect = h.findAll(root, (n) => n.tag === "select")[0]!;
  reviewSelect.value = "discard";
  reviewSelect.onchange?.();
  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  expect(calls).toEqual(["status/11", "discard/12"]);
  expect(clock.pendingCount()).toBe(1);
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(1);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Reintentar pendientes (2)",
    "Aplicar propuestas",
  ]);
  let [, retryBtn, applyBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryBtn.disabled).toBeTrue();
  expect(applyBtn.disabled).toBeTrue();

  // User selects the ready conflict proposal while GitHub cooldown is still active
  const proposalsSection = h.findAll(root, (n) => n.className === "unblock-proposals")[0]!;
  const [selectAllBefore, proposalCheckboxBefore] = h.findAll(
    proposalsSection,
    (n) => n.tag === "input",
  );
  proposalCheckboxBefore.checked = true;
  proposalCheckboxBefore.onchange?.();
  expect(selectAllBefore.checked).toBeTrue();
  expect(applyBtn.disabled).toBeFalse();
  expect(applyBtn.textContent).toBe("Aplicar a 1 PR");

  // Cooldown expires: retry controls unlock without rebuilding proposals or losing selection
  clock.advanceBy(60_050);

  expect(clock.pendingCount()).toBe(0);
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
  [, retryBtn, applyBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryBtn.textContent).toBe("Reintentar pendientes (2)");
  expect(retryBtn.disabled).toBeFalse();

  const [selectAllAfter, proposalCheckboxAfter] = h.findAll(
    proposalsSection,
    (n) => n.tag === "input",
  );
  expect(proposalCheckboxAfter).toBe(proposalCheckboxBefore);
  expect(proposalCheckboxAfter.checked).toBeTrue();
  expect(selectAllAfter.checked).toBeTrue();
  expect(applyBtn.disabled).toBeFalse();
  expect(applyBtn.textContent).toBe("Aplicar a 1 PR");

  // Applying the preserved selection still submits apply/11 cleanly
  await (applyBtn.onclick?.() as unknown as Promise<void>);
  expect(calls).toEqual(["status/11", "discard/12", "apply/11"]);
  expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(0);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
    "Reintentar pendientes (2)",
  ]);
});

test("network abort after a prior per-PR error counts only unsent PRs as unsent while retrying both failed and unsent PRs", async () => {
  // Case 1: PR #12 returns 409 error, PR #13 throws network error (unconfirmed), PR #14 stays unsent
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const calls: string[] = [];
    let fail12 = true;
    let failNetwork13 = true;

    const send = async (path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "astra/12" && fail12) {
        fail12 = false;
        return new Response("stale", { status: 409 });
      }
      if (key === "astra/13" && failNetwork13) {
        failNetwork13 = false;
        throw Error("network reset");
      }
      return panel.handle(
        new Request(origin + path, {
          method: "POST",
          body,
          headers: { cookie: "__Host-stitch=" + sid, origin },
        }),
      );
    };

    const h = dialogHarness(send, data);
    const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
    h.client.unblockDialog(rows);
    const root = h.getPanel();

    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
    for (const consent of h.findAll(root, (n) => n.tag === "input")) {
      consent.checked = true;
      consent.onchange?.();
    }
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
    const rowsDom = h.findAll(root, (n) => n.className === "unblock-summary");
    const status12 = rowsDom[0]!.children[1] as { textContent: string };
    const status13 = rowsDom[1]!.children[1] as { textContent: string };
    const status14 = rowsDom[2]!.children[1] as { textContent: string };
    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;

    expect(calls).toEqual(["astra/12", "astra/13"]);
    expect(status12.textContent).toContain("Cambió el PR");
    expect(status13.textContent).toContain("Sin confirmación");
    expect(status14.textContent).toBe("Sin enviar · listo para reintentar");
    expect(progress.className).toBe("orange");
    expect(progress.getAttribute("role")).toBe("alert");
    expect(progress.textContent).toBe(
      "Envío interrumpido por un error de red (0 de 3 · 1 con error). Revisá el PR sin confirmación en GitHub; 1 PR quedó sin enviar y podés reintentar 2 PRs pendientes desde acá.",
    );

    const footerButtons = h.findAll(footer, (n) => n.tag === "button");
    expect(footerButtons.map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Reintentar pendientes (2)",
    ]);

    await (footerButtons[1]!.onclick?.() as unknown as Promise<void>);

    expect(calls).toEqual(["astra/12", "astra/13", "astra/12", "astra/14"]);
    expect(status12.textContent).toBe("Astra en cola");
    expect(status13.textContent).toContain("Sin confirmación");
    expect(status14.textContent).toBe("Astra en cola");
    expect(progress.textContent).toBe("2 de 3 · Revisá el PR sin confirmación en GitHub.");
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
    ]);
  }

  // Case 2: PR #12 returns 409 error, PR #13 throws network error (0 unsent PRs)
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const calls: string[] = [];
    let fail12 = true;
    let failNetwork13 = true;

    const send = async (path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "astra/12" && fail12) {
        fail12 = false;
        return new Response("stale", { status: 409 });
      }
      if (key === "astra/13" && failNetwork13) {
        failNetwork13 = false;
        throw Error("network reset");
      }
      return panel.handle(
        new Request(origin + path, {
          method: "POST",
          body,
          headers: { cookie: "__Host-stitch=" + sid, origin },
        }),
      );
    };

    const h = dialogHarness(send, data);
    const rows = [12, 13].map((n) => data.rows.find((r) => r.num === n)!);
    h.client.unblockDialog(rows);
    const root = h.getPanel();

    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
    for (const consent of h.findAll(root, (n) => n.tag === "input")) {
      consent.checked = true;
      consent.onchange?.();
    }
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;

    expect(calls).toEqual(["astra/12", "astra/13"]);
    expect(progress.textContent).not.toContain("sin enviar");
    expect(progress.textContent).toBe(
      "Envío interrumpido por un error de red (0 de 2 · 1 con error). Revisá el PR sin confirmación en GitHub; podés reintentar 1 PR pendiente desde acá.",
    );

    const footerButtons = h.findAll(footer, (n) => n.tag === "button");
    expect(footerButtons.map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Reintentar pendientes (1)",
    ]);

    await (footerButtons[1]!.onclick?.() as unknown as Promise<void>);

    expect(calls).toEqual(["astra/12", "astra/13", "astra/12"]);
    expect(progress.textContent).toBe("1 de 2 · Revisá el PR sin confirmación en GitHub.");
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
    ]);
  }
});

test("clicking retry after GitHub quota expires but before visual refresh submits only the PRs offered by the button", async () => {
  const { panel } = fixture();
  const sid = [...panel.sessions.keys()][0]!;
  const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
  const clock = createFakeClock(1_700_000_000_000);
  const retryAt = clock.now() + 5 * 60_000;
  const calls: string[] = [];
  let fail14 = true;
  let rateLimit12 = true;

  const send = async (path: string, { body }: { body: URLSearchParams }) => {
    const key = body.get("action") + "/" + body.get("pr");
    calls.push(key);
    if (key === "discard/12" && rateLimit12) {
      rateLimit12 = false;
      return Response.json({ csrf: data.csrf, result: "rate_limited", retryAt });
    }
    if (key === "astra/14" && fail14) {
      fail14 = false;
      return new Response("stale", { status: 409 });
    }
    return panel.handle(
      new Request(origin + path, {
        method: "POST",
        body,
        headers: { cookie: "__Host-stitch=" + sid, origin },
      }),
    );
  };

  const h = dialogHarness(send, data, clock);
  const rows = [12, 13, 14].map((n) => data.rows.find((r) => r.num === n)!);
  h.client.unblockDialog(rows);
  const root = h.getPanel();

  const reviewSelect = h.findAll(root, (n) => n.tag === "select")[0]!;
  reviewSelect.value = "discard";
  reviewSelect.onchange?.();
  for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
    const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
    for (const input of rowInputs) {
      input.checked = true;
      input.onchange?.();
    }
  }
  h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();

  // Keep #12 and #13 as discard, switch #14 to astra
  const perPrSelects = h.findAll(root, (n) => n.tag === "select");
  perPrSelects[2]!.value = "astra";
  perPrSelects[2]!.onchange?.();

  for (const consent of h.findAll(root, (n) => n.tag === "input")) {
    consent.checked = true;
    consent.onchange?.();
  }
  await (h
    .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
    .onclick?.() as unknown as Promise<void>);

  const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
  const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
  const [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");

  expect(calls).toEqual(["discard/12", "astra/14"]);
  expect(retryBtn.textContent).toBe("Reintentar pendientes (1)");
  expect(retryBtn.disabled).toBeFalse();
  expect(clock.pendingCount()).toBe(1);

  // Quota expires (Date.now() >= retryAt), but the +50ms UI refresh timer has not fired yet
  clock.advanceBy(5 * 60_000 + 25);
  expect(clock.pendingCount()).toBe(1);
  expect(retryBtn.textContent).toBe("Reintentar pendientes (1)");
  expect(retryBtn.disabled).toBeFalse();
  expect(progress.textContent).toBe(
    "0 de 3 · 1 con error · 2 postergados · Podés reintentar 1 PR pendiente ahora; 2 cierres quedan en pausa por la cuota de GitHub.",
  );
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(1);

  // Clicking the button while it still announces 1 PR must only submit astra/14, never the 2 discards
  await (retryBtn.onclick?.() as unknown as Promise<void>);
  expect(calls).toEqual(["discard/12", "astra/14", "astra/14"]);
  expect(calls.filter((c) => c.startsWith("discard/"))).toEqual(["discard/12"]);

  // Both discard PRs remain deferred (unclosed) and the refreshed footer explicitly offers them
  const resultStatuses = h
    .findAll(root, (n) => n.className === "unblock-summary")
    .map((row) => h.findAll(row, (n) => n.tag === "span").at(-1)?.textContent ?? "");
  expect(resultStatuses[0]).toContain("No se cerró el PR");
  expect(resultStatuses[1]).toContain("Cierre postergado sin enviar");
  expect(resultStatuses[2]).toBe("Astra en cola");
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
  const [, retryDiscardsBtn] = h.findAll(footer, (n) => n.tag === "button");
  expect(retryDiscardsBtn.textContent).toBe("Reintentar pendientes (2)");
  expect(retryDiscardsBtn.disabled).toBeFalse();
  expect(progress.textContent).toBe(
    "1 de 3 · 2 postergados · Podés reintentar 2 PRs pendientes desde acá.",
  );

  // If GitHub quota reactivates before clicking the refreshed discard retry button, no close is sent
  const nextRetryAt = clock.now() + 60_000;
  data.githubRetryAt = nextRetryAt;
  await (retryDiscardsBtn.onclick?.() as unknown as Promise<void>);
  expect(calls).toEqual(["discard/12", "astra/14", "astra/14"]);
  expect(retryDiscardsBtn.disabled).toBeTrue();
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(1);

  // Even after the second quota expires, clicking before the +50ms visual refresh stays blocked
  clock.advanceBy(60_000 + 25);
  expect(clock.pendingCount()).toBe(1);
  expect(retryDiscardsBtn.disabled).toBeTrue();
  await (retryDiscardsBtn.onclick?.() as unknown as Promise<void>);
  expect(calls).toEqual(["discard/12", "astra/14", "astra/14"]);

  // Once the visual refresh fires, the button unlocks and explicit click closes #12 and #13
  clock.advanceBy(25);
  expect(clock.pendingCount()).toBe(0);
  expect(retryDiscardsBtn.disabled).toBeFalse();
  expect(h.findAll(root, (n) => n.className === "github-limit-callout")).toHaveLength(0);
  await (retryDiscardsBtn.onclick?.() as unknown as Promise<void>);
  expect(calls).toEqual(["discard/12", "astra/14", "astra/14", "discard/12", "discard/13"]);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);
});

test("interrupted proposal apply batch excludes unsent proposals from general retry and applies only explicitly checked proposals", async () => {
  // Case 1: Manual stop during secondPass with a prior failed non-proposal PR in retryable
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const apply11Ready = Promise.withResolvers<void>();
    const apply11Release = Promise.withResolvers<void>();
    const calls: string[] = [];
    let fail14 = true;

    const send = async (path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "status/11" || key === "status/15" || key === "status/16") {
        return Response.json({
          csrf: data.csrf,
          result: "proposed",
          id: "prop-" + body.get("pr"),
          changes: [],
          blocks: [],
        });
      }
      if (key === "astra/14" && fail14) {
        fail14 = false;
        return new Response("stale", { status: 409 });
      }
      if (key === "apply/11") {
        apply11Ready.resolve();
        await apply11Release.promise;
        return Response.json({ csrf: data.csrf, result: "applied" });
      }
      if (key === "apply/15" || key === "apply/16") {
        return Response.json({ csrf: data.csrf, result: "applied" });
      }
      return panel.handle(
        new Request(origin + path, {
          method: "POST",
          body,
          headers: { cookie: "__Host-stitch=" + sid, origin },
        }),
      );
    };

    const h = dialogHarness(send, data);
    const pr11 = {
      ...data.rows.find((r) => r.num === 11)!,
      num: 11,
      conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
    };
    const pr15 = { ...pr11, num: 15, sha: sha(15), title: "PR 15" };
    const pr16 = { ...pr11, num: 16, sha: sha(16), title: "PR 16" };
    const pr14 = data.rows.find((r) => r.num === 14)!;

    h.client.unblockDialog([pr11, pr15, pr16, pr14]);
    const root = h.getPanel();

    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
    for (const consent of h.findAll(root, (n) => n.tag === "input")) {
      consent.checked = true;
      consent.onchange?.();
    }
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
    // Select all 3 proposals and start applying
    const selectAllProposals = h.findAll(
      h.findAll(root, (n) => n.className === "unblock-proposals")[0]!,
      (n) => n.tag === "input",
    )[0]!;
    selectAllProposals.checked = true;
    selectAllProposals.onchange?.();

    const applyAllBtn = h.findAll(
      footer,
      (n) => n.tag === "button" && n.className.includes("primary"),
    )[0]!;
    expect(applyAllBtn.textContent).toBe("Aplicar a 3 PRs");

    const pass2Promise = applyAllBtn.onclick?.() as unknown as Promise<void>;
    await apply11Ready.promise;

    // Interrupt while apply/11 is in flight so apply/15 and apply/16 stay unsent
    const stopBtn = h.findAll(footer, (n) => n.tag === "button")[0]!;
    stopBtn.onclick?.();
    apply11Release.resolve();
    await pass2Promise;

    // Unsent proposals #15 and #16 stay available for explicit selection and are NOT added to general retry
    const remaining = h.findAll(root, (n) => n.className === "unblock-proposal");
    expect(remaining).toHaveLength(2);
    expect(remaining.map((n) => n.textContent)).toEqual([
      expect.stringContaining("spoty-stats #15"),
      expect.stringContaining("spoty-stats #16"),
    ]);
    for (const box of remaining) {
      expect(h.findAll(box, (n) => n.tag === "input")[0]!.checked).toBeFalse();
    }
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Reintentar pendientes (1)",
      "Aplicar propuestas",
    ]);

    // Clicking general retry must only retry astra/14, never applying unchecked #15 or #16
    const [, retryBtn] = h.findAll(footer, (n) => n.tag === "button");
    await (retryBtn.onclick?.() as unknown as Promise<void>);
    expect(calls).toEqual([
      "status/11",
      "status/15",
      "status/16",
      "astra/14",
      "apply/11",
      "astra/14",
    ]);
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Aplicar propuestas",
    ]);

    // Explicitly check ONLY #15 (leaving #16 unchecked) and apply
    const remainingAfterRetry = h.findAll(root, (n) => n.className === "unblock-proposal");
    expect(remainingAfterRetry).toHaveLength(2);
    const pr15Checkbox = h.findAll(remainingAfterRetry[0]!, (n) => n.tag === "input")[0]!;
    pr15Checkbox.checked = true;
    pr15Checkbox.onchange?.();
    const applyOneBtn = h.findAll(
      footer,
      (n) => n.tag === "button" && n.className.includes("primary"),
    )[0]!;
    expect(applyOneBtn.textContent).toBe("Aplicar a 1 PR");
    await (applyOneBtn.onclick?.() as unknown as Promise<void>);

    expect(calls).toEqual([
      "status/11",
      "status/15",
      "status/16",
      "astra/14",
      "apply/11",
      "astra/14",
      "apply/15",
    ]);
    const stillUnchecked = h.findAll(root, (n) => n.className === "unblock-proposal");
    expect(stillUnchecked).toHaveLength(1);
    expect(stillUnchecked[0]!.textContent).toContain("spoty-stats #16");
  }

  // Case 2: Network abort during secondPass leaves unsent proposal selectable without a general retry button
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const calls: string[] = [];
    let failApply11 = true;

    const send = async (_path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "status/11" || key === "status/15") {
        return Response.json({
          csrf: data.csrf,
          result: "proposed",
          id: "prop-" + body.get("pr"),
          changes: [],
          blocks: [],
        });
      }
      if (key === "apply/11" && failApply11) {
        failApply11 = false;
        throw new Error("offline");
      }
      if (key === "apply/15") {
        return Response.json({ csrf: data.csrf, result: "applied" });
      }
      throw new Error("unexpected request " + key);
    };

    const h = dialogHarness(send, data);
    const pr11 = {
      ...data.rows.find((r) => r.num === 11)!,
      num: 11,
      conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
    };
    const pr15 = { ...pr11, num: 15, sha: sha(15), title: "PR 15" };

    h.client.unblockDialog([pr11, pr15]);
    const root = h.getPanel();

    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
    const selectAllProposals = h.findAll(
      h.findAll(root, (n) => n.className === "unblock-proposals")[0]!,
      (n) => n.tag === "input",
    )[0]!;
    selectAllProposals.checked = true;
    selectAllProposals.onchange?.();
    await (h
      .findAll(footer, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    // No general retry button is rendered for unsent proposal applications
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Aplicar propuestas",
    ]);
    const progress = h.findAll(root, (n) => n.tag === "p")[0]!;
    expect(progress.textContent).toBe(
      "Envío interrumpido por un error de red (0 de 2). Revisá el PR sin confirmación en GitHub antes de repetir.",
    );

    // Explicitly check ONLY #15 (leaving unconfirmed #11 unchecked) and apply
    const remaining = h.findAll(root, (n) => n.className === "unblock-proposal");
    expect(remaining).toHaveLength(2);
    const pr15Checkbox = h.findAll(remaining[1]!, (n) => n.tag === "input")[0]!;
    pr15Checkbox.checked = true;
    pr15Checkbox.onchange?.();
    await (h
      .findAll(footer, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    expect(calls).toEqual(["status/11", "status/15", "apply/11", "apply/15"]);
  }
});

test("terminal error on status-only conflict task is excluded from replay while unsent status tasks stay retryable", async () => {
  // Case 1: Preparing conflict proposal fails with terminal error -> excluded from Reintentar pendientes with guidance
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const calls: string[] = [];
    let statusPolls = 0;
    let fail14 = true;

    const send = async (path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "status/11") {
        statusPolls++;
        if (statusPolls === 1) {
          return Response.json({ csrf: data.csrf, result: "preparing" });
        }
        return Response.json({
          csrf: data.csrf,
          result: "error",
          error: "El conflicto supera el tamaño máximo.",
        });
      }
      if (key === "astra/14" && fail14) {
        fail14 = false;
        return new Response("stale", { status: 409 });
      }
      return panel.handle(
        new Request(origin + path, {
          method: "POST",
          body,
          headers: { cookie: "__Host-stitch=" + sid, origin },
        }),
      );
    };

    const clock = createFakeClock(1_700_000_000_000);
    const h = dialogHarness(send, data, clock);
    const pr11 = {
      ...data.rows.find((r) => r.num === 11)!,
      conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "preparing" },
    };
    const pr14 = data.rows.find((r) => r.num === 14)!;

    h.client.unblockDialog([pr11, pr14]);
    const root = h.getPanel();

    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
    for (const consent of h.findAll(root, (n) => n.tag === "input")) {
      consent.checked = true;
      consent.onchange?.();
    }
    const runPromise = h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>;

    // Allow initial status/11 (preparing) + astra/14 (409) to complete, then advance polling timer
    await new Promise((r) => setTimeout(r, 0));
    clock.advanceBy(1500);
    await runPromise;

    expect(calls).toEqual(["status/11", "astra/14", "status/11"]);
    const statusNodes = h.findAll(
      h.findAll(root, (n) => n.className === "unblock-results")[0]!,
      (n) => n.tag === "span" && n.className === "orange",
    );
    expect(statusNodes[0]!.textContent).toBe(
      "El conflicto supera el tamaño máximo. Pedí una nueva propuesta eligiendo modelo y autorizando la facturación por API.",
    );

    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
    const footerButtons = h.findAll(footer, (n) => n.tag === "button");
    expect(footerButtons.map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Reintentar pendientes (1)",
    ]);

    // Retrying submits ONLY astra/14 and never replays the failed status/11 task
    await (footerButtons[1]!.onclick?.() as unknown as Promise<void>);
    expect(calls).toEqual(["status/11", "astra/14", "status/11", "astra/14"]);
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
    ]);
  }

  // Case 2: Unsent status-only task (stopped before sending) stays retryable in place
  {
    const { panel } = fixture();
    const sid = [...panel.sessions.keys()][0]!;
    const data = panel.snapshot(panel.sessions.get(sid)!.csrf);
    const calls: string[] = [];
    let stopOnFirst = true;

    const send = async (_path: string, { body }: { body: URLSearchParams }) => {
      const key = body.get("action") + "/" + body.get("pr");
      calls.push(key);
      if (key === "status/11" && stopOnFirst) {
        stopOnFirst = false;
        const stopBtn = h.findAll(
          h.getPanel(),
          (n) => n.tag === "button" && n.textContent === "Detener",
        )[0];
        stopBtn?.onclick?.();
      }
      return Response.json({
        csrf: data.csrf,
        result: "proposed",
        id: "prop-" + body.get("pr"),
        changes: [],
        blocks: [],
      });
    };

    const h = dialogHarness(send, data);
    const pr11 = {
      ...data.rows.find((r) => r.num === 11)!,
      conflictFix: { ...data.rows.find((r) => r.num === 11)!.conflictFix!, result: "proposed" },
    };
    const pr15 = { ...pr11, num: 15, sha: sha(15), title: "PR 15" };

    h.client.unblockDialog([pr11, pr15]);
    const root = h.getPanel();

    for (const g of h.findAll(root, (n) => n.className === "unblock-group")) {
      const [, ...rowInputs] = h.findAll(g, (n) => n.tag === "input");
      for (const input of rowInputs) {
        input.checked = true;
        input.onchange?.();
      }
    }
    h.findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!.onclick?.();
    await (h
      .findAll(root, (n) => n.tag === "button" && n.className.includes("primary"))[0]!
      .onclick?.() as unknown as Promise<void>);

    expect(calls).toEqual(["status/11"]);
    const footer = h.findAll(root, (n) => n.className.includes("dialog-actions"))[0]!;
    const footerButtons = h.findAll(footer, (n) => n.tag === "button");
    expect(footerButtons.map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Reintentar pendientes (1)",
      "Aplicar propuestas",
    ]);

    // Retrying submits the unsent status/15 task and adds its proposal alongside #11
    await (footerButtons[1]!.onclick?.() as unknown as Promise<void>);
    expect(calls).toEqual(["status/11", "status/15"]);
    expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(2);
    expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      "Cerrar",
      "Aplicar propuestas",
    ]);
  }
});
