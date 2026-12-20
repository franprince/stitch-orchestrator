import { expect, test } from "bun:test";
import { Dashboard } from "./dashboard";
import { ownRepo } from "./loop-api";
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

test("bulk Codex requests use the filtered revisions and never enqueue merges or retries", async () => {
  const { panel, worker, client, calls, run, writes } = fixture();
  panel.repos = [...panel.repos, ownRepo];
  function save(num: number, changes = {}) {
    worker.q.db.run("INSERT OR REPLACE INTO metrics VALUES (?,?,?)", [
      ownRepo,
      num,
      JSON.stringify({
        repo: ownRepo,
        num,
        title: "Manual " + num,
        sha: sha(num),
        state: "OPEN",
        base: "develop",
        updated: "2026-12-18",
        ...changes,
      }),
    ]);
  }
  for (const num of [21, 22, 23, 24, 25]) save(num);
  save(26, { draft: true });
  save(27, { codexReview: "CLEAN" });
  save(28, { base: "main" });
  save(29, { rejected: true });
  save(30, { conflict: true });
  const params = new URLSearchParams({ repo: ownRepo, processing: "manual", pageSize: "1" });
  expect(panel.listPRs(params)).toMatchObject({ unblockCount: 5, unblockTargets: [] });
  params.set("targets", "1");
  const targets = () => panel.listPRs(params).unblockTargets.sort((a, b) => a.num - b.num);
  const rows = targets();
  expect(rows.map((r) => r.num)).toEqual([21, 22, 23, 24, 25]);
  expect(rows.every(client.canUnblock)).toBeTrue();
  const tasks = rows.map((r) => client.unblockTask(r, "discard"));
  expect(tasks.every((t) => t.action === "codex")).toBeTrue();

  const request = new URLSearchParams({ repo: ownRepo, pr: "21", sha: sha(21), action: "codex" });
  for (const confirm of ["", "close", "branch", "develop"]) {
    request.set("confirm", confirm);
    expect(await panel.orchestratorAction("review", request, () => true)).toEqual({
      result: "invalid",
    });
  }

  const posted: number[] = [];
  panel.codex.client = (num) => async (path, method, body) => {
    if (method === "POST") {
      expect(path).toBe("issues/" + num + "/comments");
      expect(body).toEqual({ body: "@codex review" });
      posted.push(num);
      if (num === 24) throw Error("lost reply");
      return { id: 100 + num, body: "@codex review" };
    }
    if (path !== "pulls/" + num) return [];
    return {
      number: num,
      state: "open",
      draft: false,
      labels: [],
      merged: false,
      base: { ref: "develop" },
      mergeable: num !== 22,
      head: { ref: "stitch/demo", sha: sha(num), repo: { full_name: fullName(ownRepo) } },
    };
  };
  save(23, { sha: sha(123) });
  const results = await run(tasks);
  expect(calls).toEqual(["codex/21", "codex/22", "codex/23", "codex/24", "codex/25"]);
  expect([...results.values()].map((s) => s.result)).toEqual([
    "sent",
    "blocked",
    "error",
    "unknown",
    "sent",
  ]);
  expect(posted).toEqual([21, 24, 25]);
  expect(targets().map((r) => r.num)).toEqual([22, 23]);
  await run([tasks[0], tasks[3]]);
  expect(posted).toEqual([21, 24, 25]);
  expect(writes).toEqual([]);
  expect(worker.requests.pending(ownRepo)).toEqual([]);
  expect(worker.all().some((b) => b.repo === ownRepo)).toBeFalse();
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
