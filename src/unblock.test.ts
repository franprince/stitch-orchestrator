import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { GitHubLogin } from "./oauth";
import { fullName, Queue } from "./queue";
import { Releases } from "./releases";
import { blockedReview } from "./review-report";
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
  function save(num: number, conflict = false) {
    worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES (?,?,?)", [
      repo,
      num,
      JSON.stringify({
        repo,
        num,
        sha: sha(num),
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

function dialogHarness(
  send: (path: string, init: { body: URLSearchParams }) => Promise<Response>,
  data: { csrf: string },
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
    close: () => void;
  };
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
      close() {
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
  const client = new Function(
    "data",
    "fetch",
    "setTimeout",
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
    queueMicrotask,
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
    (_title: string, panel: MockNode) => {
      shownPanel = panel;
    },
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
  return {
    client,
    detail,
    getPanel: () => shownPanel!,
    getRefreshed: () => refreshed,
    findAll,
  };
}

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

  // Footer swapped to Cerrar
  const footerButtons = h.findAll(footer, (n) => n.tag === "button");
  expect(footerButtons.map((b) => b.textContent)).toEqual(["Cerrar"]);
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
    "Envío interrumpido por un error de red (1 de 3). Revisá el panel y GitHub antes de repetir los pendientes.",
  );
  expect(status11.textContent).toBe("Propuesta lista");
  expect(status12.textContent).toContain("Sin confirmación");
  expect(status13.textContent).toContain("Sin enviar");
  expect(h.findAll(root, (n) => n.className === "unblock-proposal")).toHaveLength(1);
  expect(h.findAll(footer, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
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
    "Envío interrumpido por un error de red (0 de 2). Revisá el panel y GitHub antes de repetir los pendientes.",
  );
  expect(hAbort.findAll(abortFooter, (n) => n.tag === "button").map((b) => b.textContent)).toEqual([
    "Cerrar",
  ]);

  // Case 2: Normal per-PR stale 409 error -> still increments done and finishes batch (2 de 2)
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
  expect(staleProgress.textContent).toContain("2 de 2");
});
