import { expect, spyOn, test } from "bun:test";
import { coordinateWork } from "./coordinate-work";
import { Dashboard } from "./dashboard";
import type { ClassifiedRow } from "./dashboard-query";
import { Dependencies } from "./dependabot";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { registeredProject } from "./fixtures/project";
import { ownRepo, StitchLoops } from "./loop-api";
import { Loops } from "./loops";
import { GitHubLogin } from "./oauth";
import { pcWait } from "./pc-ci";
import { defersPR, prBlocks, retainsTurn, savePRBlock, uncertainWriteMs } from "./pr-blocks";
import { batchState, ensureBatchState } from "./project-evidence";
import { projectUsage, reserveProject } from "./project-planner";
import { fullName, Queue } from "./queue";
import { BATCH_REASON_CODES } from "./reasons";
import { Releases } from "./releases";
import { fingerprint, LoopEffects } from "./review/receipts";
import { blockedReview } from "./review/review-report";
import { type Batch, Worker } from "./worker";

const repo = "nihongo-renshuu";
const other = "spoty-stats";
const sha = (n: number) => n.toString(16).padStart(40, "0");

function fixture() {
  const worker = new ApprovedWorker(new Queue(), () => async () => {
    throw Error("Unexpected GitHub request");
  });
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo, other, ownRepo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [repo, other],
  );
  panel.lastTick = Date.now();
  function pr(number: number, path = "src/demo.ts", overrides = {}) {
    return {
      number,
      title: "PR " + number,
      state: "OPEN",
      isDraft: false,
      baseRefName: "develop",
      headRefName: "stitch/" + number,
      headRefOid: sha(number),
      updatedAt: "2026-12-16T02:00:00Z",
      additions: 42,
      deletions: 0,
      files: { totalCount: 1, nodes: [{ path, changeType: "MODIFIED" }] },
      labels: { nodes: [] },
      reviews: { totalCount: 0 },
      commits: { totalCount: 1 },
      ...overrides,
    };
  }
  async function sync(nodes: unknown[], project = repo) {
    const pullRequests = { nodes, pageInfo: { hasNextPage: false } };
    await panel.metrics.sync(project, (async () =>
      Response.json({
        data: { repository: { pullRequests } },
      })) as unknown as typeof fetch);
  }
  function save(num: number, state: string, fields: Partial<Batch> = {}) {
    worker.save(
      {
        id: "batch-" + num,
        repo,
        started: Date.now(),
        attempt: 1,
        state,
        base_sha: "base",
        items: [{ pr: num, head_sha: sha(num), paths: ["src/demo.ts"] }],
        ...fields,
      },
      state,
      fields.message,
    );
  }
  function row(num: number, project = repo) {
    return panel.prDetail(project, num)!.pr;
  }
  const status = (num: number, project = repo) => row(num, project).processing;
  return { panel, worker, pr, sync, save, row, status };
}

test("script metadata waits for the patch and only this head inherits a worker restriction", async () => {
  const { pr, sync, row, worker, status } = fixture();
  const path = "scripts/check-live-regions.ts";
  await sync([pr(271, path)]);
  expect(row(271).eligibility).toMatchObject({ status: "waiting", reason: "patch-review" });
  expect(status(271)?.status).not.toBe("manual");
  worker.recordEligibility(repo, 271, sha(271), {
    status: "excluded",
    source: "worker",
    reasons: ["restricted-paths"],
    restricted: 1,
    restriction: "El cambio modifica la ejecución.",
  });
  expect(status(271)).toMatchObject({
    status: "manual",
    reason: "El cambio modifica la ejecución.",
  });
  await sync([pr(271, path, { headRefOid: sha(272) })]);
  expect(row(271).eligibility).toMatchObject({ status: "waiting", reason: "patch-review" });
  expect(status(271)?.status).not.toBe("manual");
});

test("a verified numeric example keeps its scope decision through a long project wait", async () => {
  const { pr, sync, save, status, worker, row } = fixture();
  const template = "web/.env.example";
  const old = Date.now() - 600_000;
  for (const [num, verdict] of [
    [2, "backoff"],
    [3, "allow"],
    [4, "manual"],
    [5, "allow"],
    [6, "allow"],
  ] as const) {
    const id = sha(num);
    worker.q.db.run("INSERT INTO astra_scope VALUES(?,?,?,?)", [id, verdict, old, "a".repeat(64)]);
    worker.q.db.run("INSERT INTO astra_scope_details VALUES(?,?,?,?,?,?,?,?)", [
      id,
      repo,
      num,
      sha(num),
      sha(42),
      old,
      num === 4 ? "Fable" : "Astra",
      "scope",
    ]);
  }
  await sync([
    pr(1),
    pr(2, template),
    pr(3, template),
    pr(4, template),
    pr(5, template, { headRefOid: sha(99) }),
    pr(6, "web/.env"),
    pr(7, template),
  ]);
  save(1, "checking");
  expect(row(2).eligibility).toMatchObject({ status: "waiting", reason: "astra-backoff" });
  for (const num of [2, 3]) expect(status(num)?.status).toBe("eligible");
  for (const num of [4, 5, 6, 7]) expect(status(num)?.status).toBe("manual");
  expect(status(4)?.reason).toContain("Fable solicitó revisión manual");
});

test("an approved result waiting for GitHub reports validation, not another review", async () => {
  const { pr, sync, save, status } = fixture();
  await sync([pr(23)]);
  const message = "Esperando que GitHub actualice el merge de prueba.";
  save(23, "awaiting", { reviewVerdict: "ok", message });
  expect(status(23)).toEqual({ status: "active", reason: message });
});

test("an approved PC retry stays active on the exact head until the fallback ends", async () => {
  const { pr, sync, save, status, panel } = fixture();
  await sync([pr(344)]);
  const fields = {
    pr: 344,
    head: sha(344),
    session: "session",
    reviewVerdict: "ok" as const,
    pc: { run: 1, attempt: 1, checkIds: [3] },
    message: pcWait,
  };
  save(344, "waiting", fields);
  expect(status(344)).toMatchObject({
    status: "active",
    reason: expect.stringContaining("PC"),
  });
  expect(panel.snapshot("csrf").projectMap.items[0].waitingOnPC).toBeTrue();
  save(344, "waiting", { ...fields, message: "CI timeout" });
  expect(status(344)?.status).toBe("blocked");
  expect(panel.snapshot("csrf").projectMap.items).toEqual([]);
  expect(
    panel.listBatches(new URLSearchParams({ latest: "1" })).items[0].waitingOnPC,
  ).toBeUndefined();
});

test("an integration on backup CI queues its siblings without consuming a review slot", async () => {
  const { pr, sync, save, status, panel, worker } = fixture();
  await sync([pr(1), pr(2), pr(3)]);
  const fields = {
    pr: 435,
    head: sha(435),
    session: "verified",
    reviewVerdict: "ok" as const,
    pc: { run: 42, attempt: 1, checkIds: [7] },
    message: pcWait,
  };
  save(1, "waiting", fields);
  const snapshot = panel.snapshot("csrf");
  expect(snapshot.quota.activeRepos).toEqual([]);
  expect(snapshot.turns[0]).toMatchObject({
    status: "pc",
    eligible: 2,
    pcUntil: worker.projectCIWait(repo)?.until,
  });
  expect(status(2)).toMatchObject({
    status: "eligible",
    reason: expect.stringMatching(/PC.*#435/),
  });
  expect(worker.projectCIWait(repo)?.pr).toBe(435);
  expect(worker.projectCIWait(other)).toBeUndefined();
  save(1, "waiting", { ...fields, reviewVerdict: "unknown" });
  expect(worker.projectCIWait(repo)).toBeUndefined();
  save(1, "waiting", { ...fields, started: Date.now() - 7200001 });
  expect(worker.projectCIWait(repo)).toBeUndefined();
  save(1, "done", fields);
  expect(worker.projectCIWait(repo)).toBeUndefined();
});

test("free global slots do not let a project start a second batch or bypass PC CI", async () => {
  const { panel, pr, save, sync, status } = fixture();
  await sync([pr(1), pr(2), pr(3)]);
  await sync([pr(4), pr(5)], other);
  save(1, "checking");
  const start = Date.now() - 12 * 60_000;
  const fields = {
    repo: other,
    pr: 4,
    head: sha(4),
    session: "private-session",
    reviewVerdict: "ok" as const,
    pc: { run: 7, attempt: 1, checkIds: [1] },
    direct: {
      branch: "stitch/4",
      tree: sha(9),
      result: sha(4),
      ci: { start, after: 1 },
    },
    message: pcWait,
  };
  save(4, "waiting", fields);
  const snapshot = panel.snapshot("csrf");
  expect(snapshot.quota.activeRepos).toEqual([repo]);
  expect(snapshot.turns).toMatchObject([
    { repo, status: "active", batchId: "batch-1", eligible: 2 },
    { repo: other, status: "pc", batchId: "batch-4", eligible: 1 },
  ]);
  expect(snapshot.turns[1].reason).toMatch(/#4.*ART/);
  expect(snapshot.projectMap.items.map((b) => b.id)).toEqual(["batch-1", "batch-4"]);
  expect(status(5, other)?.status).toBe("eligible");
  expect(status(5, other)?.reason).toBe(snapshot.turns[1].reason);
  expect(JSON.stringify(snapshot.turns)).not.toContain(fields.session);
  fields.direct.ci.start -= 2 * 3600_000;
  save(4, "waiting", fields);
  expect(status(5, other)?.reason).not.toContain("PC");
  expect(panel.snapshot("csrf").projectMap.items.map((b) => b.id)).toEqual(["batch-1"]);
  expect(panel.snapshot("csrf").turns[1]).toMatchObject({
    status: "waiting",
    batchId: "batch-4",
    eligible: 1,
  });
});

test("current map selects four working projects before pagination, even under a flood of Loop PRs", async () => {
  const { panel, worker, pr, save, sync } = fixture();
  const app = "bookmark-save";
  const [coffee, video] = ["asaichi-coffee", "brave-video-downloader"];
  panel.repos.push(coffee, video);
  panel.batchRepos.push(coffee, video);
  new LoopEffects(worker.q.db);
  panel.loops = new Loops(
    worker.q.db,
    [app],
    new StitchLoops(
      "test",
      (r) => r,
      () => false,
    ),
    () => false,
    panel.metrics,
  );
  const numbers = Array.from({ length: 12 }, (_, n) => 100 + n);
  panel.loops.dashboardPRs = (r) => ({ linked: new Set(r === app ? numbers : []) });
  panel.loops.pendingReview = (_, n) => (n < 102 ? "codex-running" : "codex-queued");
  await sync(
    numbers.map((n) =>
      pr(n, "src/test.ts", { updatedAt: new Date(Date.now() - (120 - n) * 1000).toISOString() }),
    ),
    app,
  );
  const map = () => panel.snapshot("csrf").projectMap.items;
  expect(map()).toEqual([]);
  const started = Date.now() - 3600_000;
  save(1, "checking", { started });
  save(2, "awaiting", { started, repo: other });
  save(3, "merging", { started, repo: coffee });
  save(4, "closing", { started, repo: video });
  const snapshot = panel.snapshot("csrf");
  expect(snapshot.projectMap.items).toHaveLength(4);
  expect(snapshot.projectMap.items.some((b) => b.repo === app)).toBeFalse();
  expect(snapshot.projectMap.total).toBe(4);
  expect(panel.listBatches(new URLSearchParams("latest=1&stage=active")).total).toBe(4);
  expect(new Set(map().map((b) => b.repo))).toEqual(new Set([repo, other, coffee, video]));
  expect(map()).toHaveLength(4);
  expect(
    panel.listBatches(new URLSearchParams("map=current&repo=" + app)).items.map((b) => b.pr),
  ).toEqual([]);
  expect(panel.listBatches(new URLSearchParams("latest=1&q=108")).total).toBe(0);
  expect(panel.listPRs(new URLSearchParams("loose=1&repo=" + app)).total).toBe(12);
  save(4, "done", { repo: video });
  expect(map().map((b) => b.repo)).not.toContain(app);
  save(3, "requeued", { repo: coffee });
  expect(map().map((b) => b.repo)).not.toContain(coffee);
  worker.controls.change(
    new URLSearchParams("action=stop&scope=" + coffee + "&revision=0"),
    panel.batchRepos,
  );
  expect(map().map((b) => b.repo)).not.toContain(coffee);
  // A confirmed group takes precedence over newer individual review activity.
  const members = [102, 103].map((pr) => ({ pr, sha: sha(pr) }));
  const base = sha(1);
  const id = fingerprint("workspace", base, members).slice(0, 32);
  const active = { id, base, members, created: 1, pr: 104, head: sha(104) };
  worker.q.db.run("CREATE TABLE loop_imports(repo TEXT PRIMARY KEY,workspace TEXT UNIQUE)");
  worker.q.db.run("INSERT INTO loop_imports VALUES(?,?)", [app, "workspace"]);

  ensureBatchState(worker.q.db);
  worker.q.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    app,
    "workspace",
    JSON.stringify({ active }),
  ]);
  expect(map().filter((b) => b.repo === app)).toMatchObject([
    { id, pr: 104, loop: { kind: "group" } },
  ]);
  worker.controls.change(new URLSearchParams("action=stop&scope=*&revision=1"), panel.batchRepos);
  expect(map()).toEqual([]);
});

test("14 eligible PRs on two busy projects cannot use the other two slots", async () => {
  const { panel, worker, pr, save, sync } = fixture();
  const free = ["asaichi-coffee", "brave-video-downloader"];
  panel.repos.push(...free);
  panel.batchRepos.push(...free);
  await sync(Array.from({ length: 9 }, (_, i) => pr(i + 1)));
  await sync(
    Array.from({ length: 7 }, (_, i) => pr(20 + i)),
    other,
  );
  save(1, "awaiting");
  save(20, "checking", { repo: other });
  const overview = () => panel.snapshot("csrf");
  expect(overview().quota).toMatchObject({
    parallelBatches: 4,
    activeRepos: [other, repo],
  });
  expect(overview().turns).toMatchObject([
    { repo, eligible: 8, status: "active", batchId: "batch-1" },
    { repo: other, eligible: 6, status: "active", batchId: "batch-20" },
    { repo: free[0], eligible: 0, status: "idle" },
    { repo: free[1], eligible: 0, status: "idle" },
  ]);
  const checked: { repo: string; status?: string }[] = [];
  worker.step = async () => {};
  worker.plan = async (r) => {
    checked.push({
      repo: r,
      status: overview().turns.find((t) => t.repo === r)?.status,
    });
    return undefined;
  };
  await worker.tick(panel.batchRepos);
  expect(checked).toEqual(free.map((repo) => ({ repo, status: "planning" })));
  expect(overview().turns[2].status).toBe("idle");
  worker.controls.change(
    new URLSearchParams("action=save&limit=10&revision=0&parallelBatches=2"),
    panel.batchRepos,
  );
  await sync([pr(40)], free[0]);
  expect(overview().turns[2]).toMatchObject({ eligible: 1, status: "full" });
});

test("distinguishes a pending evaluation from a cycle with no matching work", async () => {
  const { panel, worker, sync, pr, status } = fixture();
  await sync([pr(6)]);
  const turn = () => panel.snapshot("csrf").turns[0];
  expect(turn().status).toBe("pending");
  worker.client = () => async (path) => {
    if (path.startsWith("pulls?")) return [];
    throw Error(path);
  };
  await worker.tick([repo]);
  expect(turn().status).toBe("waiting");
  expect(turn().reason).toContain("cola automática");
  expect(status(6)?.reason).toBe(turn().reason);
});

test("private snapshot explains the current revision separately from GitHub state and review verdict", async () => {
  const { pr, sync, save, row, status, panel } = fixture();
  await sync([
    pr(270, "src/components/game/session-summary-card.tsx", {
      mergeable: "CONFLICTING",
    }),
    pr(271, ".github/workflows/check.yml"),
    pr(272, undefined, { state: "CLOSED" }),
    pr(273, undefined, { additions: 1350 }),
    pr(274, undefined, { state: "MERGED", mergedAt: "2026-12-16T02:00:00Z" }),
    pr(275, undefined, { isDraft: true }),
    pr(276, undefined, { baseRefName: "main" }),
    pr(277, undefined, { reviewDecision: "CHANGES_REQUESTED" }),
    pr(278, undefined, { state: "CLOSED" }),
    pr(279),
  ]);
  await sync([pr(270, "package.json")], ownRepo);
  save(278, "done");
  expect(status(270)?.status).toBe("eligible");
  expect(row(270).conflict).toBeTrue();
  expect(status(270, ownRepo)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("manual"),
  });
  expect(status(271)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("flujos"),
  });
  expect(row(271).reviewAction).toBeUndefined();
  expect(panel.requestReview(new URLSearchParams({ repo, pr: "271", sha: sha(271) }))).toBe(
    "stale",
  );
  expect(status(272)).toMatchObject({
    status: "closed",
    reason: expect.stringContaining("sin integrar"),
  });
  expect(status(273)?.status).toBe("eligible");
  expect(status(274)).toBeUndefined();
  expect(status(275)?.reason).toMatch(/borrador/i);
  expect(status(276)?.reason).toMatch(/main.*develop/);
  expect(status(277)?.reason).toMatch(/cambios/i);
  expect(status(278)).toBeUndefined();
  save(279, "checking");
  expect(status(279)).toMatchObject({
    status: "active",
    reason: expect.stringContaining("CI"),
  });
  expect(status(270)?.reason).toContain("integración de #279.");
  await sync([pr(279, "src/new.ts", { headRefOid: sha(900) })]);
  expect(status(279)?.status).not.toBe("active");
});

test("exhausted Loop credit keeps pending reviews out of En curso even with free batch slots", async () => {
  const { panel, worker, pr, sync, status, save } = fixture();
  const app = "sample-app";
  const projects = [app, ownRepo, repo];
  const google = new StitchLoops(
    "test",
    (r) => r,
    () => false,
  );
  const numbers = (r: string) =>
    r === app ? Array.from({ length: 27 }, (_, i) => i + 1) : r === ownRepo ? [142] : [71, 72];
  google.read = async (r) => ({
    workspace: r,
    goals: [],
    solutions: [],
    tasks: numbers(r).map((n) => ({
      id: String(n),
      pr: n,
      state: "COMPLETED",
      title: "Review",
      updated: 1,
      goals: [],
      insights: [],
    })),
  });
  const env = { OPENAI_API_KEY: "test" };
  const loops = new Loops(worker.q.db, projects, google, () => false, panel.metrics, 2, undefined, {
    repos: projects,
    env,
    cycle: { google, env, writer: (r) => r === repo },
  });
  panel.loops = loops;
  for (const r of projects)
    await sync(
      numbers(r).map((n) => pr(n)),
      r,
    );
  worker.q.db.run(
    "UPDATE metrics SET data=json_set(data,'$.codexReview','COMMENTED') WHERE repo=?",
    [ownRepo],
  );
  const started = Date.now() - 3_600_000;
  worker.q.db.run("INSERT INTO loop_model_calls(repo,purpose,started) VALUES(?,?,?)", [
    repo,
    "scope",
    started,
  ]);
  loops.saveLimit(5, 0, 1);
  await loops.tick();
  const counts = () => panel.listPRs(new URLSearchParams("processing=active")).processingCounts;
  expect(counts()).toMatchObject({ active: 0, blocked: 30, eligible: 0 });
  for (const [r, n] of [
    [app, 27],
    [ownRepo, 142],
    [repo, 71],
  ] as const) {
    const value = status(n, r);
    expect(value?.status).toBe("blocked");
    expect(value?.reason).toMatch(/Cupo de modelos.*ART/);
    expect(value?.until).toBe(started + 86_400_000);
  }
  save(72, "checking");
  expect(status(72)?.status).toBe("active");
  expect(status(72)?.reason).toContain("CI");
  loops.saveLimit(5, 1, 0);
  expect(status(1, app)?.reason).toContain("cero");
  expect(status(1, app)?.until).toBeUndefined();
  Object.assign(env, {
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_sample",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "test",
  });
  loops.saveLimit(5, 2, 1);
  expect(status(27, app)?.status).toBe("eligible");
  expect(status(27, app)?.reason).toContain("rutina de Claude");
  worker.q.db.run("INSERT INTO loop_effects VALUES('pc',?,'routine-review',?,?,1,'retry',?)", [
    app,
    app + "/27",
    Date.now(),
    JSON.stringify({ provider: "codex", pr: 27, sha: sha(27) }),
  ]);
  expect(status(27, app)).toMatchObject({
    status: "eligible",
    reason: expect.stringContaining("Codex"),
  });
  worker.q.db.run("UPDATE loop_effects SET state='sent' WHERE id='pc'");
  expect(status(27, app)).toMatchObject({
    status: "active",
    reason: expect.stringContaining("ChatGPT"),
  });
  worker.q.db.run("UPDATE loop_effects SET result=json_set(result,'$.failed',1) WHERE id='pc'");
  expect(status(27, app)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("No se repetirá"),
  });
  worker.q.db.run("UPDATE loop_model_calls SET started=0");
  loops.saveLimit(5, 3, 1);
  expect(status(71)?.status).toBe("eligible");
  expect(status(1, app)?.reason).not.toContain("Cupo de modelos");
});

test("a cached dashboard drops an unclaimed review exactly at expiry without another write", async () => {
  const { panel, worker, pr, sync, status } = fixture();
  const db = worker.q.db;
  const effects = new LoopEffects(db);
  const loops = new Loops(
    db,
    [repo],
    new StitchLoops(
      "test",
      (r) => r,
      () => false,
    ),
    () => false,
    panel.metrics,
  );
  panel.loops = loops;
  loops.dashboardPRs = () => ({ linked: new Set([1]) });
  loops.pendingReview = (r, n, h) => effects.codexState(r, n, h);
  await sync([pr(1)]);
  const now = Math.floor(Date.now() / 300000) * 300000 + 60000;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    panel.lastTick = now;
    db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'retry',?)", [
      "offer",
      repo,
      "routine-review",
      repo + "/1",
      now - 299999,
      JSON.stringify({ provider: "codex", pr: 1, sha: sha(1) }),
    ]);
    expect(status(1)?.reason).toContain("En cola para Codex");
    clock.mockReturnValue(now + 1);
    expect(status(1)?.reason).toContain("5 minutos");
  } finally {
    clock.mockRestore();
  }
});

test("queued Loop reviews explain free batch slots and keep manual requests independent", async () => {
  const { panel, worker, pr, sync, save, status } = fixture();
  const loops = new Loops(
    worker.q.db,
    [repo],
    new StitchLoops(
      "test",
      (r) => r,
      () => false,
    ),
    () => false,
    panel.metrics,
  );
  panel.loops = loops;
  loops.dashboardPRs = () => ({ linked: new Set([1, 2, 3, 4, 5]) });
  loops.pendingReview = (_, n) => {
    if (n === 1) return "codex-queued";
    if (n === 2) return "routine";
    if (n === 3) return { reason: "Falta confirmar el CI." };
    if (n === 4) return "running";
    return "api";
  };
  await sync([pr(1), pr(2), pr(3), pr(4), pr(5)]);
  for (const n of [1, 3, 4])
    save(n, "recovering", {
      message: blockedReview,
      recovery: [{ pr: n, sha: sha(n), status: "queued", reason: "En cola." }],
    });
  const snapshot = () => panel.snapshot("csrf");
  expect(snapshot().quota.activeRepos).toEqual([]);
  expect(snapshot().turns[0]).toMatchObject({
    status: "waiting",
    eligible: 3,
    loopWaiting: 3,
    batchId: "batch-4",
  });
  expect(status(1)?.reason).toContain("Codex");
  expect(status(2)?.reason).toContain("rutina de Claude");
  expect(status(3)).toEqual({ status: "blocked", reason: "Falta confirmar el CI." });
  expect(status(4)?.status).toBe("active");
  expect(status(5)?.reason).toContain("API");
  const pending = loops.pendingReview;
  loops.pendingReview = (_, n) => (n === 1 ? "codex-expired" : "routine");
  panel.lastTick++;
  expect(status(1)?.reason).toContain("5 minutos");
  expect(status(1)?.reason).not.toContain("En cola");
  expect(status(2)?.reason).toContain("Pendiente de verificación");
  loops.pendingReview = pending;
  panel.lastTick++;

  worker.requests.enqueue({ repo, num: 1, sha: sha(1) });
  expect(status(1)?.reason).toContain("integración de #4.");
  expect(snapshot().turns[0]).toMatchObject({ status: "waiting", eligible: 3, loopWaiting: 2 });
  save(1, "checking");
  expect(status(1)?.status).toBe("active");
  expect(snapshot().turns[0]).toMatchObject({ status: "active", eligible: 2, loopWaiting: 2 });

  const wait = "Se espera una sincronización reciente de Stitch.";
  loops.dashboardPRs = () => ({ linked: new Set([1, 2, 3]), wait });
  await sync([pr(1), pr(2), pr(3)]);
  expect(status(1)?.status).toBe("active");
  expect(status(2)).toEqual({ status: "blocked", reason: wait });
  expect(status(3)).toEqual({ status: "blocked", reason: wait });
});

test("routine repairs stay visible while only completed tasks can enter integration", async () => {
  const { panel, worker, pr, sync, status, save, row } = fixture();
  const repos = [ownRepo, repo];
  const google = new StitchLoops(
    "test",
    (r) => r,
    () => false,
  );
  google.read = async (r) => ({
    workspace: r,
    goals: [],
    solutions: [],
    tasks: [1, 2, 3].map((n) => ({
      id: String(n),
      pr: n,
      title: "Repair",
      updated: 1,
      goals: [],
      insights: [],
      state: n === 2 ? "FAILED" : "ACTIVE",
      ambiguousPR: n === 3,
    })),
  });
  const env = { STITCH_LOOP_OPUS_REPOS: repos.join(",") };
  const loops = new Loops(
    worker.q.db,
    repos,
    google,
    () => false,
    panel.metrics,
    2,
    () => worker.all(),
    {
      repos,
      env,
      cycle: {
        google,
        env,
        writer: (r) => r === repo,
        client: () => async () => {
          throw Error("No GitHub response");
        },
      },
    },
  );
  panel.loops = loops;
  for (const r of repos) await sync([pr(1), pr(2), pr(3)], r);
  save(2, "waiting", {
    message: "Archivo inesperado o renombrado en el resultado.",
    recovery: [{ pr: 2, sha: sha(2), status: "waiting", reason: "Se espera una nueva revisión." }],
  });
  await loops.tick();
  for (const r of repos) {
    expect(status(1, r)).toMatchObject({
      status: "active",
      reason: expect.stringContaining("Stitch"),
    });
    expect(status(2, r)).toMatchObject({
      status: "eligible",
      reason: expect.stringContaining("rutina"),
    });
    expect(loops.loopPRs(r)).toBeUndefined();
    expect(loops.automaticPRs(r).size).toBe(0);
    expect(loops.allowsReview(r, 1, sha(1), sha(4))).toBeFalse();
    expect(loops.allowsReview(r, 2, sha(2), sha(4))).toBeFalse();
    expect(row(1, r).canMerge).toBeFalse();
  }
  expect(status(3, ownRepo)?.status).toBe("manual");
  panel.metrics.recordSync(ownRepo, "error");
  expect(status(1, ownRepo)?.status).toBe("blocked");
});

test("the Manual filter excludes an automated orchestrator Loop PR waiting for review", async () => {
  const { panel, worker, pr, sync, status } = fixture();
  const task = {
    id: "t",
    title: "Filters",
    goals: ["goal"],
    insights: ["idea"],
    updated: 1,
    state: "COMPLETED",
    pr: 95,
  };
  const loops = new Loops(
    worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: [
          task,
          { ...task, id: "other", pr: 94, ambiguousPR: true },
          { ...task, id: "failed", pr: 93, state: "FAILED" },
          { ...task, id: "protected", pr: 92 },
        ],
      }),
      check: async () => false,
      start: async () => {
        throw Error();
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [ownRepo] },
  );
  panel.loops = loops;
  await sync(
    [pr(95, "src/ui/loops.js"), pr(94), pr(93), pr(92, ".github/workflows/ci.yml"), pr(91)],
    ownRepo,
  );
  await loops.tick();
  expect(status(95, ownRepo)?.status).toBe("eligible");
  const manual = () => panel.listPRs(new URLSearchParams("loose=1&processing=manual"));
  expect(
    manual()
      .items.map((r) => r.num)
      .sort(),
  ).toEqual([91, 92, 93, 94]);
  for (const n of [94, 93, 92, 91]) expect(status(n, ownRepo)?.status).toBe("manual");
  const calls: string[] = [];
  panel.protectedReviews.client = (n) => async (path, method) => {
    expect(n).toBe(95);
    if (path === "branches/develop") return { commit: { sha: sha(100) } };
    if (path === "pulls/95")
      return {
        number: n,
        state: "open",
        draft: false,
        merged: false,
        labels: [],
        head: { sha: sha(n), ref: "stitch/95", repo: { full_name: fullName(ownRepo) } },
        base: { ref: "develop", sha: sha(100) },
        changed_files: 1,
        additions: 1,
        deletions: 0,
      };
    if (path.includes("/files?")) return [{ filename: "src/ui/loops.js", status: "modified" }];
    if (method === "POST") {
      calls.push(path);
      return { id: 123, body: "@codex review" };
    }
    return [];
  };
  await Promise.all([panel.advanceLoopPRs(), panel.advanceLoopPRs()]);
  await panel.advanceLoopPRs();
  expect(calls).toEqual(["issues/95/comments"]);
  expect(status(95, ownRepo)?.status).toBe("active");
  expect(manual().processingCounts).toMatchObject({ active: 1, manual: 4 });
  expect(worker.all()).toHaveLength(0);
  expect(
    panel.changeWorker(
      new URLSearchParams(
        "action=save&revision=0&limit=6&loopLimit=5&loopRevision=0&loopMode.stitch-orchestrator=manual",
      ),
    ),
  ).toBe("invalid");
  expect(status(95, ownRepo)?.status).toBe("active");
  expect(manual().total).toBe(4);
  panel.metrics.recordSync(ownRepo, "error");
  expect(loops.automaticPRs(ownRepo).size).toBe(0);
  expect(status(95, ownRepo)?.status).toBe("blocked");
  expect(manual().processingCounts).toMatchObject({ blocked: 1, manual: 4 });
  await panel.advanceLoopPRs();
  expect(calls).toHaveLength(1);
});

test("manual projects explain the next step on the current revision", async () => {
  const { pr, sync, status } = fixture();
  const approved = {
    reviewDecision: "APPROVED",
    reviews: {
      totalCount: 1,
      nodes: [
        {
          state: "APPROVED",
          author: { login: "chatgpt-codex-connector", __typename: "Bot" },
          commit: { oid: sha(3) },
        },
      ],
    },
  };
  await sync(
    [
      pr(1, undefined, { mergeable: "CONFLICTING" }),
      pr(2, undefined, { isDraft: true }),
      pr(3, undefined, approved),
      pr(4, undefined, { baseRefName: "main" }),
    ],
    ownRepo,
  );
  expect(status(1, ownRepo)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("conflictos"),
  });
  expect(status(2, ownRepo)?.reason).toContain("borrador");
  expect(status(3, ownRepo)?.reason).toContain("confirmar");
  expect(status(4, ownRepo)?.reason).toContain("main");
});

test("inspection and the actual failed attempt take precedence over a generic wait", async () => {
  const { pr, sync, save, status, worker } = fixture();
  await sync([pr(267), pr(228), pr(226), pr(260), pr(9), pr(10)]);
  save(267, "waiting", {
    message: "La sesión de Claude no coincide.",
    recovery: [{ pr: 267, status: "waiting", reason: "Se espera una nueva revisión." }],
  });
  save(228, "waiting", { message: "CI timeout", pr: 278 });
  save(226, "waiting", {
    message: blockedReview,
    recovery: [
      {
        pr: 226,
        sha: sha(226),
        status: "waiting",
        reason: "Opus ya bloqueó este PR por separado.",
      },
    ],
  });
  save(260, "hold", {
    recovery: [
      {
        pr: 260,
        sha: sha(260),
        status: "sensitive",
        reason: "Requiere inspección de datos.",
      },
    ],
  });
  save(9, "recovering", {
    message: blockedReview,
    recovery: [{ pr: 9, sha: sha(9), status: "queued", reason: "Revisión individual." }],
  });
  expect(status(9)?.reason).toContain("reservado");
  worker.controls.change(new URLSearchParams("action=save&limit=100&revision=0"), [repo, other]);
  expect(status(267)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("sesión de Claude"),
  });
  expect(status(228)?.reason).toContain("CI");
  expect(status(226)?.reason).toContain("Opus");
  expect(status(260)).toMatchObject({
    status: "manual",
    reason: expect.stringContaining("inspección"),
  });
  expect(status(9)).toMatchObject({
    status: "eligible",
    reason: expect.stringContaining("individual"),
  });
  await sync([pr(267, undefined, { headRefOid: sha(990) })]);
  expect(status(267)?.reason).toContain("versión anterior");
  expect(status(267)?.reason).not.toContain("Claude");
  worker.requests.enqueue({ repo, num: 10, sha: sha(10) });
  expect(status(10)?.reason).toContain("integración de #9.");
  save(10, "recovering", {
    session: "cse_previous",
    reviewVerdict: "ok",
    message: "Inputs changed",
    recovery: [{ pr: 10, sha: sha(10), status: "queued", reason: "En cola." }],
  });
  expect(status(10)?.reason).toContain("revisarse junto");
  await sync([pr(11, undefined, { additions: 1400 })]);
  worker.requests.enqueue({ repo, num: 11, sha: sha(11) });
  expect(status(11)?.reason).toContain("integración de #10.");
});

test("live pauses, review budgets and releases explain delays without hiding an active review", async () => {
  const { pr, sync, save, status, panel, worker } = fixture();
  await sync([pr(1), pr(2, ".github/workflows/check.yml")]);
  const change = (fields: string) =>
    worker.controls.change(
      new URLSearchParams(fields + "&revision=" + worker.controls.read().revision),
      panel.batchRepos,
    );
  change("action=pause");
  expect(status(1)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("pausa"),
  });
  expect(status(2)?.reason).toContain("flujos");
  save(8, "done", { repo: other });
  change("action=resume&limit=1");
  expect(status(1)?.reason).toContain("cupo");
  expect(panel.snapshot("csrf").turns[0].reason).toBe(status(1)?.reason);
  change("action=save&limit=10&cap." + repo + "=0");
  expect(status(1)?.reason).toContain("proyecto");
  change("action=save&limit=10&cap." + repo + "=");
  panel.releases.enqueue(repo, "test");
  panel.releases.save({ repo, version: "test", state: "checking", start: Date.now() }, "checking");
  expect(status(1)?.reason).toContain("release");
  expect(panel.snapshot("csrf").turns[0].reason).toBe(status(1)?.reason);
  panel.releases.save({ repo, version: "test", state: "checking", start: Date.now() }, "done");
  save(1, "awaiting");
  change("action=pause");
  expect(status(1)?.status).toBe("active");
  expect(panel.snapshot("csrf").turns[0].status).toBe("active");
  change("action=stop&scope=" + repo);
  expect(status(1)?.reason).toContain("pausa");
  expect(panel.snapshot("csrf").turns[0]).toMatchObject({
    status: "blocked",
    batchId: "batch-1",
    reason: expect.stringContaining("pausa"),
  });
});

test("the dashboard explains the planner's actual skips without another GitHub round trip", async () => {
  const { worker, sync, pr, status, panel } = fixture();
  const one = pr(1),
    two = pr(2),
    three = pr(3);
  await sync([one, two, three]);
  const pulls = [one, two, three].map((p) => ({
    state: "open",
    number: p.number,
    draft: false,
    title: p.title,
    created_at: new Date().toISOString(),
    base: { ref: "develop" },
    head: {
      sha: p.headRefOid,
      ref: p.headRefName,
      repo: { full_name: fullName(repo) },
    },
    changed_files: 1,
    additions: 42,
    deletions: 0,
  }));
  let integration = false,
    checks = 0;
  worker.client = () => async (path, method) => {
    if (method) throw Error("Unexpected write");
    checks++;
    if (path.startsWith("pulls?"))
      return integration
        ? [
            ...pulls,
            {
              number: 90,
              base: { ref: "develop" },
              head: {
                ref: "claude/stitch-blocking",
                repo: { full_name: fullName(repo) },
              },
            },
          ]
        : pulls;
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: path.includes(sha(3))
          ? [
              {
                event: "pull_request",
                head_sha: sha(3),
                head_branch: "stitch/3",
                path: ".github/workflows/ci.yml",
                status: "in_progress",
              },
            ]
          : [],
      };
    if (path === "branches/develop") return { commit: { sha: sha(44) } };
    if (path.includes("/files?")) return [{ filename: "src/demo.ts", patch: "+" }];
    if (path.startsWith("pulls/")) return pulls[Number(path.split("/")[1]) - 1];
    throw Error(path);
  };
  expect(await worker.plan(repo)).toBeUndefined();
  const after = checks;
  expect(status(1)?.reason).toMatch(/compatible.*hasta/);
  expect(status(2)?.reason).toContain("archivos");
  expect(panel.snapshot("csrf").turns[0]).toMatchObject({
    status: "waiting",
    eligible: 2,
    reason: expect.stringMatching(/#1.*compatible.*ART/),
  });
  expect(status(3)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("CI"),
  });
  expect(checks).toBe(after);
  await sync([pr(3, undefined, { headRefOid: sha(999) })]);
  expect(status(3)?.reason).not.toContain("CI");
  integration = true;
  expect(await worker.plan(repo)).toBeUndefined();
  expect(status(1)?.reason).toContain("#90");
  expect(panel.snapshot("csrf").turns[0]).toMatchObject({
    status: "blocked",
    eligible: 0,
    reason: expect.stringContaining("#90"),
  });
  integration = false;
  await worker.plan(repo);
  expect(status(1)?.reason).not.toContain("#90");
});

test("previousAttempt resolves every BatchReasonCode in es-AR and preserves legacy English fallbacks", async () => {
  const { pr, sync, worker, status } = fixture();
  const prNodes = [...BATCH_REASON_CODES.map((_, idx) => pr(500 + idx)), pr(700), pr(701), pr(702)];
  await sync(prNodes);

  for (let i = 0; i < BATCH_REASON_CODES.length; i++) {
    const code = BATCH_REASON_CODES[i];
    const num = 500 + i;
    worker.save(
      {
        id: "batch-code-" + num,
        repo,
        started: Date.now(),
        attempt: 1,
        state: "hold",
        base_sha: "base",
        items: [{ pr: num, head_sha: sha(num), paths: ["src/demo.ts"] }],
      },
      "hold",
      "Raw English fallback message",
      {
        code,
        params: {
          path: "src/demo.ts",
          paths: ["src/demo.ts"],
          limit: 2500,
          next: "abc1234",
          detail: "lint falló",
        },
      },
    );
    const proc = status(num);
    expect(proc).toBeDefined();
    expect(["blocked", "manual"]).toContain(proc!.status);
    expect(proc!.reason).not.toBe("Raw English fallback message");
    expect(proc!.reason).not.toMatch(/\b(Candidate changed|Externally merged)\b/);
    expect(proc!.reason.length).toBeGreaterThan(15);
  }

  // Explicit checks for candidate_changed and externally_merged
  const candidateIdx = BATCH_REASON_CODES.indexOf("candidate_changed");
  const mergedIdx = BATCH_REASON_CODES.indexOf("externally_merged");
  expect(status(500 + candidateIdx)?.reason).toContain("fuera del orquestador");
  expect(status(500 + mergedIdx)?.reason).toContain("fusionó manualmente");

  // Historical records without structured reason still translate legacy English messages
  worker.save(
    {
      id: "batch-legacy-700",
      repo,
      started: Date.now(),
      attempt: 1,
      state: "hold",
      base_sha: "base",
      items: [{ pr: 700, head_sha: sha(700), paths: ["src/demo.ts"] }],
    },
    "hold",
    "Candidate changed",
  );
  worker.save(
    {
      id: "batch-legacy-701",
      repo,
      started: Date.now(),
      attempt: 1,
      state: "hold",
      base_sha: "base",
      items: [{ pr: 701, head_sha: sha(701), paths: ["src/demo.ts"] }],
    },
    "hold",
    "Externally merged",
  );
  worker.save(
    {
      id: "batch-legacy-702",
      repo,
      started: Date.now(),
      attempt: 1,
      state: "hold",
      base_sha: "base",
      items: [{ pr: 702, head_sha: sha(702), paths: ["src/demo.ts"] }],
    },
    "hold",
    "CI failed twice · test-job",
  );
  expect(status(700)?.reason).toContain("fuera del orquestador");
  expect(status(700)?.reason).not.toContain("Candidate changed");
  expect(status(701)?.reason).toContain("fusionó manualmente");
  expect(status(701)?.reason).not.toContain("Externally merged");
  expect(status(702)?.reason).toContain("dos intentos consecutivos: test-job");
});

test("blocked Loop PR commits fall back to manual mode, stay blocked from auto-merge, allow manual review/merge, and reset on a new SHA", async () => {
  const { panel, worker, pr, sync, status } = fixture();
  const cases = [
    { num: 801, result: "sensitive", snippet: "evaluación del diff" },
    { num: 802, result: "protected", snippet: "biome.json" },
    { num: 803, result: "inconclusive", snippet: "segunda opinión" },
    { num: 804, result: "unconfigured", snippet: "Falta una clave" },
    { num: 805, result: "blocked", snippet: "controles de GitHub" },
    { num: 807, result: "refused", snippet: "controles de GitHub" },
    { num: 808, result: "unknown", snippet: "controles de GitHub" },
  ] as const;
  const loops = new Loops(
    worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: cases.map((c) => ({
          id: "t-" + c.num,
          title: "Loop " + c.num,
          goals: ["goal"],
          insights: ["idea"],
          updated: 1,
          state: "COMPLETED",
          pr: c.num,
        })),
      }),
      check: async () => false,
      start: async () => {
        throw Error();
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [ownRepo] },
  );
  panel.loops = loops;
  await sync(
    cases.map((c) => pr(c.num, "src/ui/loops.js")),
    ownRepo,
  );
  await loops.tick();

  const advanceCalls: string[] = [];
  const resultsByNum = new Map<number, string>(cases.map((c) => [c.num, c.result]));
  panel.protectedReviews.advance = async (row) => {
    advanceCalls.push(`${row.num}:${row.sha}`);
    return resultsByNum.get(row.num) ?? "waiting";
  };

  let now = Date.now();
  for (let i = 0; i < cases.length; i++) {
    await panel.advanceLoopPRs(now);
    now += 30_000;
  }
  expect(advanceCalls).toHaveLength(cases.length);

  const rowOf = (num: number) =>
    panel
      .listPRs(new URLSearchParams("repo=" + ownRepo + "&pageSize=50"))
      .items.find((r) => r.num === num);

  for (const c of cases) {
    const row = rowOf(c.num);
    expect(row?.loopPR).toBe(true);
    expect(row?.loopManual).toBe(true);
    expect(row?.processing).toMatchObject({
      status: "manual",
      reason: expect.stringContaining(c.snippet),
    });
    expect(row?.reviewAction).toMatchObject({ kind: "codex", status: "ready" });
    expect(row?.canMerge).toBe(false);
  }

  // Subsequent advanceLoopPRs ticks must not re-advance or auto-merge handed-off commits.
  const approvedReview = (num: number, head = sha(num)) => ({
    reviewDecision: "APPROVED",
    reviews: {
      totalCount: 1,
      nodes: [
        {
          state: "APPROVED",
          author: { login: "chatgpt-codex-connector", __typename: "Bot" },
          commit: { oid: head },
        },
      ],
    },
  });
  await sync(
    [
      pr(801, "src/ui/loops.js", approvedReview(801)),
      pr(802, "src/ui/loops.js", { ...approvedReview(802), reviewDecision: "REVIEW_REQUIRED" }),
    ],
    ownRepo,
  );
  expect(rowOf(801)?.canMerge).toBe(true);
  // Existing safety gates remain enforced (REVIEW_REQUIRED blocks manual merge).
  expect(rowOf(802)?.canMerge).toBe(false);

  advanceCalls.length = 0;
  await panel.advanceLoopPRs(now);
  now += 30_000;
  expect(advanceCalls).toEqual([]);
  expect(rowOf(801)?.loopManual).toBe(true);
  expect(rowOf(801)?.canMerge).toBe(true);

  // Manual Codex review via orchestratorAction succeeds on an eligible handed-off commit
  // and rejects a stale SHA.
  const sentReviews: Array<[number, string]> = [];
  panel.protectedReviews.send = async (num, head) => {
    sentReviews.push([num, head]);
    return { result: "sent", commentId: 42 };
  };
  expect(
    await panel.orchestratorAction(
      "review",
      new URLSearchParams({ repo: ownRepo, pr: "803", sha: sha(999) }),
      () => true,
    ),
  ).toEqual({ result: "stale" });
  expect(
    await panel.orchestratorAction(
      "review",
      new URLSearchParams({ repo: ownRepo, pr: "803", sha: sha(803) }),
      () => true,
    ),
  ).toEqual({ result: "sent", commentId: 42 });
  expect(sentReviews).toEqual([[803, sha(803)]]);

  // Manual merge via orchestratorAction succeeds on an eligible handed-off commit
  // and rejects a stale SHA.
  const mergedPRs: Array<[number, string]> = [];
  panel.protectedReviews.merge = async (num, head) => {
    mergedPRs.push([num, head]);
    return { result: "merged", commit: sha(777) };
  };
  expect(
    await panel.orchestratorAction(
      "merge",
      new URLSearchParams({ repo: ownRepo, pr: "801", sha: sha(999), confirm: "develop" }),
      () => true,
    ),
  ).toEqual({ result: "stale" });
  expect(
    await panel.orchestratorAction(
      "merge",
      new URLSearchParams({ repo: ownRepo, pr: "801", sha: sha(801), confirm: "develop" }),
      () => true,
    ),
  ).toEqual({ result: "merged", commit: sha(777) });
  expect(mergedPRs).toEqual([[801, sha(801)]]);

  // Pushing a new commit SHA clears the prior commit block and restores automatic Loop behavior.
  const nextSha = sha(950);
  await sync([pr(802, "src/ui/loops.js", { headRefOid: nextSha })], ownRepo);
  const resetRow = rowOf(802);
  expect(resetRow?.loopPR).toBe(true);
  expect(resetRow?.loopManual).toBeUndefined();
  expect(resetRow?.loopBlock).toBeUndefined();
  expect(resetRow?.reviewAction).toBeUndefined();
  expect(resetRow?.canMerge).toBe(false);
  expect(status(802, ownRepo)?.status).toBe("eligible");

  resultsByNum.set(802, "sent");
  await panel.advanceLoopPRs(now);
  expect(advanceCalls).toEqual([`802:${nextSha}`]);
  // Handed-off PR #804 (still on its blocked SHA) remains handed off after another PR sends.
  expect(rowOf(804)?.loopManual).toBe(true);
});

test("transient Loop PR waits stay active without triggering manual fallback", async () => {
  const { panel, worker, pr, sync } = fixture();
  const loops = new Loops(
    worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: [
          {
            id: "t-refreshing",
            title: "Refreshing",
            goals: ["goal"],
            insights: ["idea"],
            updated: 1,
            state: "COMPLETED",
            pr: 811,
          },
          {
            id: "t-updated",
            title: "Updated",
            goals: ["goal"],
            insights: ["idea"],
            updated: 1,
            state: "COMPLETED",
            pr: 812,
          },
          {
            id: "t-error",
            title: "Transient error",
            goals: ["goal"],
            insights: ["idea"],
            updated: 1,
            state: "COMPLETED",
            pr: 813,
          },
        ],
      }),
      check: async () => false,
      start: async () => {
        throw Error();
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [ownRepo] },
  );
  panel.loops = loops;
  const approved = (num: number) => ({
    reviewDecision: "APPROVED",
    reviews: {
      totalCount: 1,
      nodes: [
        {
          state: "APPROVED",
          author: { login: "chatgpt-codex-connector", __typename: "Bot" },
          commit: { oid: sha(num) },
        },
      ],
    },
  });
  await sync(
    [
      pr(811, "src/ui/loops.js", approved(811)),
      pr(812, "src/ui/loops.js", approved(812)),
      pr(813, "src/ui/loops.js", approved(813)),
    ],
    ownRepo,
  );
  await loops.tick();

  panel.protectedReviews.advance = async (row) => {
    if (row.num === 811) return "refreshing";
    if (row.num === 812) return "updated";
    throw new Error("temporary network failure");
  };
  const now = Date.now();
  await panel.advanceLoopPRs(now);
  await panel.advanceLoopPRs(now + 30_000);

  const rowOf = (num: number) =>
    panel
      .listPRs(new URLSearchParams("repo=" + ownRepo + "&pageSize=50"))
      .items.find((r) => r.num === num);

  for (const num of [811, 812, 813]) {
    const row = rowOf(num);
    expect(row?.loopPR).toBe(true);
    expect(row?.loopManual).toBeUndefined();
    expect(row?.processing?.status).toBe("active");
    expect(row?.canMerge).toBe(false);
    expect(row?.reviewAction).toBeUndefined();
  }
  expect(
    await panel.orchestratorAction(
      "merge",
      new URLSearchParams({ repo: ownRepo, pr: "811", sha: sha(811), confirm: "develop" }),
      () => true,
    ),
  ).toEqual({ result: "stale" });
  expect(
    await panel.orchestratorAction(
      "review",
      new URLSearchParams({ repo: ownRepo, pr: "813", sha: sha(813) }),
      () => true,
    ),
  ).toEqual({ result: "stale" });

  // Global pause (codexPaused) must stay blocked without manual fallback.
  worker.controls.change(new URLSearchParams("action=pause&revision=0"), panel.batchRepos);
  expect(rowOf(811)?.loopManual).toBeUndefined();
  expect(rowOf(811)?.processing).toMatchObject({
    status: "blocked",
    reason: "Las revisiones están en pausa.",
  });
  expect(rowOf(811)?.canMerge).toBe(false);
  worker.controls.change(new URLSearchParams("action=resume&revision=1&limit=6"), panel.batchRepos);

  // Sync error wait (project?.wait) must stay blocked without manual fallback.
  panel.metrics.recordSync(ownRepo, "error");
  expect(rowOf(811)?.loopManual).toBeUndefined();
  expect(rowOf(811)?.processing?.status).toBe("blocked");
  expect(rowOf(811)?.canMerge).toBe(false);
});

async function linkedPRs(nums: number[]) {
  const { panel, worker, pr, sync, status } = fixture();
  panel.loops = new Loops(
    worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: nums.map((n) => ({
          id: String(n),
          title: "Task",
          goals: [],
          insights: [],
          updated: 1,
          state: "COMPLETED",
          pr: n,
        })),
      }),
      check: async () => false,
      start: async () => {
        throw Error("unexpected");
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [ownRepo] },
  );
  await sync(
    nums.map((n) => pr(n)),
    ownRepo,
  );
  await panel.loops.tick();
  return { panel, status, worker, sync, pr };
}

test("a protected handoff clears only its exact individual selection and survives a restart", async () => {
  const { panel, worker, sync, pr } = await linkedPRs([315, 156, 169]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  const now = Date.now();
  const first = { pr: 315, sha: sha(315) };
  const waiting = { member: { pr: 156, sha: sha(156) }, since: now, base: sha(1) };
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    ownRepo,
    "w",
    JSON.stringify({ separate: [first], since: now, waiting }),
  ]);
  db.run(
    "CREATE TABLE IF NOT EXISTS loop_approvals(key TEXT PRIMARY KEY,base TEXT,task TEXT,at INTEGER)",
  );
  for (const n of [315, 156])
    db.run("INSERT INTO loop_approvals VALUES(?,?,?,?)", [
      ownRepo + "/" + n + "/" + sha(n),
      sha(1),
      "t",
      now,
    ]);
  const visits: number[] = [];
  panel.protectedReviews.advance = async (row) => {
    visits.push(row.num);
    return "protected";
  };
  const open = [
    pr(169, undefined, { createdAt: "2026-12-22T00:00:00Z" }),
    pr(156, undefined, { createdAt: "2026-12-21T00:00:00Z" }),
    pr(315, undefined, { createdAt: "2026-12-20T00:00:00Z" }),
  ];
  await sync(open, ownRepo);
  await panel.advanceLoopPRs(now);
  expect(visits).toEqual([315]);
  expect(batchState(db, ownRepo, "w")).toMatchObject({ separate: [], waiting });
  expect(db.query("SELECT key FROM loop_approvals").values()).toEqual([
    [ownRepo + "/156/" + sha(156)],
  ]);
  const restart = new Dashboard(
    worker,
    new Releases(db),
    [ownRepo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [],
  );
  restart.loops = panel.loops;
  restart.lastTick = now;
  restart.protectedReviews.advance = panel.protectedReviews.advance;
  await restart.advanceLoopPRs(now + 30000);
  expect(visits).toEqual([315, 156]);
  expect(batchState(db, ownRepo, "w")?.waiting).toBeUndefined();
  expect(restart.prDetail(ownRepo, 315)?.pr.loopManual).toBeTrue();
  expect(restart.snapshot("").oldestPR[ownRepo]).toMatchObject({
    num: 315,
    createdAt: "2026-12-20T00:00:00Z",
    reason: expect.stringContaining("biome.json"),
  });
  await sync([...open.slice(0, 2), { ...open[2], headRefOid: sha(877) }], ownRepo);
  await restart.advanceLoopPRs(now + 60000);
  expect(visits).toEqual([315, 156, 315]);
});
test("temporary scope and CI waits automatically advance the unchanged Loop head", async () => {
  for (const reason of ["unavailable", "backoff", "checking", "ci_failed"] as const) {
    const { panel, status } = await linkedPRs([22]);
    let calls = 0;
    panel.protectedReviews.advance = async () => (++calls === 1 ? reason : "sent");
    const now = Date.now();
    await panel.advanceLoopPRs(now);
    expect(status(22, ownRepo)?.status).toBe(reason === "ci_failed" ? "blocked" : "active");
    await panel.advanceLoopPRs(now + 30_000);
    expect(calls).toBe(1);
    await panel.advanceLoopPRs(now + 300_000);
    expect(calls).toBe(2);
    expect(status(22, ownRepo)?.status).toBe("eligible");
  }
});
test("Loop review sweeps rotate through live heads and ignore repeated worker wakes", async () => {
  const nums = [22, 23, 24, 25, 26];
  const { panel } = await linkedPRs(nums);
  const checked: number[] = [];
  panel.protectedReviews.advance = async (row) => {
    checked.push(row.num);
    return "waiting";
  };
  const now = Date.now();
  await panel.advanceLoopPRs(now);
  await panel.advanceLoopPRs(now + 100);
  expect(checked).toHaveLength(1);
  await panel.advanceLoopPRs(now + 30_000);
  await panel.advanceLoopPRs(now + 60_000);
  await panel.advanceLoopPRs(now + 90_000);
  await panel.advanceLoopPRs(now + 120_000);
  expect(checked).toHaveLength(5);
  expect(new Set(checked.slice(0, 5))).toEqual(new Set(nums));
});

test("all open develop PRs hydrate persisted Astra verdicts after pr_eligibility expires without masking GraphQL exclusions", async () => {
  const { panel, worker, pr, sync, row, status } = fixture();
  const db = worker.q.db;
  const old = Date.now() - 600_000;
  const fresh = Date.now() - 10_000;
  const saveDecision = (
    num: number,
    verdict: string,
    updated = old,
    model = "Astra",
    reason = "verdict " + num,
  ) => {
    const id = "scope-" + num;
    db.run("INSERT INTO astra_scope VALUES(?,?,?,?)", [id, verdict, updated, "a".repeat(64)]);
    db.run("INSERT INTO astra_scope_details VALUES(?,?,?,?,?,?,?,?)", [
      id,
      repo,
      num,
      sha(num),
      sha(999),
      updated,
      model,
      reason,
    ]);
  };
  const saveExpiredEligibility = (num: number) => {
    db.run("INSERT INTO pr_eligibility VALUES(?,?,?,?,?)", [
      repo,
      num,
      sha(num),
      JSON.stringify({ status: "eligible", source: "worker" }),
      old,
    ]);
  };

  saveDecision(101, "manual", old, "Fable", "Altera autorización");
  saveDecision(102, "error", old, "Astra", "Provider 500");
  saveDecision(103, "sent", old, "Astra", "Timed out");
  saveDecision(104, "sent", fresh, "Astra", "Still running");
  saveDecision(105, "backoff", old, "Astra", "429");
  saveDecision(106, "unconfirmed", old, "Astra", "Unconfirmed");
  saveDecision(107, "uncertain", old, "Astra", "Uncertain");
  saveDecision(108, "allow", old, "Astra", "Safe change");
  saveDecision(109, "allow", old, "Astra", "Safe change");
  saveDecision(110, "allow", old, "Astra", "Safe change");
  saveDecision(111, "allow", old, "Astra", "Safe change");
  db.run("INSERT INTO pr_eligibility VALUES(?,?,?,?,?)", [
    repo,
    110,
    sha(110),
    JSON.stringify({ status: "excluded", source: "worker", reasons: ["too-many-lines"] }),
    fresh,
  ]);
  for (const num of [101, 102, 103, 105, 106, 107, 108]) saveExpiredEligibility(num);

  await sync([
    pr(101),
    pr(102),
    pr(103),
    pr(104),
    pr(105),
    pr(106),
    pr(107),
    pr(108),
    // Only the previous line-only exclusion is obsolete.
    pr(109, "web/.env"),
    pr(110, "src/demo.ts", { additions: 5000, deletions: 0 }),
    pr(111, "src/demo.ts", {
      files: { totalCount: 1, nodes: [{ path: "src/demo.ts", changeType: "RENAMED" }] },
    }),
  ]);

  expect(row(101).eligibility).toEqual({
    status: "excluded",
    source: "worker",
    reasons: ["astra-manual"],
    astraReason: "Altera autorización",
    astraModel: "Fable",
  });
  expect(status(101)).toEqual({
    status: "manual",
    reason: "Fable solicitó revisión manual: Altera autorización",
  });

  for (const num of [102, 103]) {
    expect(row(num).eligibility).toEqual({
      status: "excluded",
      source: "worker",
      reasons: ["astra-error"],
    });
    expect(status(num)?.status).toBe("blocked");
    expect(status(num)?.reason).toContain("error del proveedor");
  }

  // Fresh sent row is not converted to astra-error.
  expect(row(104).eligibility).toMatchObject({ status: "eligible", source: "preliminary" });
  expect(status(104)?.status).toBe("eligible");

  expect(row(105).eligibility).toEqual({
    status: "waiting",
    source: "worker",
    reason: "astra-backoff",
  });
  expect(row(106).eligibility).toEqual({
    status: "waiting",
    source: "worker",
    reason: "astra-unavailable",
  });
  expect(row(107).eligibility).toEqual({
    status: "waiting",
    source: "worker",
    reason: "astra-unavailable",
  });
  expect(row(108).eligibility).toEqual({ status: "eligible", source: "worker" });
  expect(status(108)?.status).toBe("eligible");

  // Permanent GraphQL exclusions remain excluded despite allow verdicts.
  expect(row(109).eligibility).toMatchObject({
    status: "excluded",
    source: "preliminary",
    reasons: ["restricted-paths"],
  });
  expect(status(109)?.status).toBe("manual");
  expect(row(110).eligibility).toEqual({ status: "eligible", source: "worker" });
  expect(row(110).preliminary?.individual).toBeTrue();
  expect(status(110)?.status).toBe("eligible");
  expect(status(110)?.reason).toContain("por separado");
  expect(row(111).eligibility).toMatchObject({
    status: "excluded",
    source: "preliminary",
    reasons: ["renamed-files"],
  });
  expect(status(111)?.status).toBe("manual");

  // The large PR joins 104–108. Protected paths and renames stay excluded.
  const turn = panel.snapshot("csrf").turns.find((t) => t.repo === repo);
  expect(turn?.eligible).toBe(6);
});

test("waiting PR on PC backup CI exposes the pause-aware ART deadline and falls back cleanly", async () => {
  const { pr, sync, save, status, worker, panel } = fixture();
  await sync([pr(344), pr(345)]);
  const started = Date.now() - 15 * 60_000;
  const fields = {
    started,
    pr: 344,
    head: sha(344),
    session: "session",
    reviewVerdict: "ok" as const,
    pc: { run: 1, attempt: 1, checkIds: [3] },
    message: pcWait,
  };
  save(344, "waiting", fields);

  const pc = worker.projectCIWait(repo);
  expect(pc).toBeDefined();
  const formatted = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    timeStyle: "short",
    hour12: false,
  }).format(pc!.until);

  const waiting = status(344);
  expect(waiting?.status).toBe("active");
  expect(waiting?.until).toBeDefined();
  expect(Math.abs(waiting!.until! - pc!.until)).toBeLessThan(1000);
  expect(waiting?.reason).toContain(`Hasta las ${formatted} ART como máximo.`);
  expect(status(345)?.reason).toContain(`hasta las ${formatted} ART como máximo.`);

  // Stopping the project still takes precedence over PC backup CI.
  worker.controls.change(
    new URLSearchParams("action=stop&scope=" + repo + "&revision=0"),
    panel.batchRepos,
  );
  expect(status(344)).toEqual({
    status: "blocked",
    reason: "El proyecto está en pausa.",
  });

  // Resuming and expiring the 2-hour window clears project.pc without formatting an invalid timestamp.
  worker.controls.change(
    new URLSearchParams(
      "action=start&scope=" + repo + "&revision=" + worker.controls.read().revision,
    ),
    panel.batchRepos,
  );
  save(344, "waiting", { ...fields, started: Date.now() - 7_210_000 });
  expect(worker.projectCIWait(repo)).toBeUndefined();
  const expired = status(344);
  expect(expired).toEqual({
    status: "active",
    reason:
      "CI de respaldo en la PC. Se comprueba el bloqueo de GitHub y se esperan los resultados del mismo commit.",
  });
  expect(expired?.until).toBeUndefined();
});

test("Astra error and ci_failed Loop blocks preserve blocked status while disabling manual merge", async () => {
  const { panel, worker, pr, sync } = fixture();
  const cases = [
    {
      num: 821,
      result: "error",
      expectedStatus: "blocked",
      delay: 5 * 60_000,
      failed: true,
      showRetry: false,
    },
    {
      num: 822,
      result: "ci_failed",
      expectedStatus: "blocked",
      delay: 5 * 60_000,
      failed: true,
      showRetry: true,
    },
    {
      num: 823,
      result: "refreshing",
      expectedStatus: "active",
      delay: 30_000,
      failed: false,
      showRetry: true,
    },
    {
      num: 824,
      result: "updated",
      expectedStatus: "active",
      delay: 30_000,
      failed: false,
      showRetry: true,
    },
    {
      num: 825,
      result: "unavailable",
      expectedStatus: "active",
      delay: 5 * 60_000,
      failed: false,
      showRetry: true,
    },
    {
      num: 826,
      result: "backoff",
      expectedStatus: "active",
      delay: 5 * 60_000,
      failed: false,
      showRetry: true,
    },
    {
      num: 827,
      result: "checking",
      expectedStatus: "active",
      delay: 60_000,
      failed: false,
      showRetry: true,
    },
  ] as const;

  panel.loops = new Loops(
    worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: cases.map((c) => ({
          id: "t-" + c.num,
          title: "Loop " + c.num,
          goals: ["goal"],
          insights: ["idea"],
          updated: 1,
          state: "COMPLETED",
          pr: c.num,
        })),
      }),
      check: async () => false,
      start: async () => {
        throw Error("unexpected");
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [ownRepo] },
  );

  const approved = (num: number) => ({
    reviewDecision: "APPROVED",
    reviews: {
      totalCount: 1,
      nodes: [
        {
          state: "APPROVED",
          author: { login: "chatgpt-codex-connector", __typename: "Bot" },
          commit: { oid: sha(num) },
        },
      ],
    },
  });
  await sync(
    cases.map((c) => pr(c.num, "src/ui/loops.js", approved(c.num))),
    ownRepo,
  );
  await panel.loops.tick();

  const resultsByNum = new Map<number, string>(cases.map((c) => [c.num, c.result]));
  const advanceTimestamps = new Map<number, number>();
  let currentNow = Date.now();
  panel.protectedReviews.advance = async (row) => {
    advanceTimestamps.set(row.num, currentNow);
    return resultsByNum.get(row.num) ?? "waiting";
  };

  for (let i = 0; i < cases.length; i++) {
    await panel.advanceLoopPRs(currentNow);
    currentNow += 30_000;
  }

  const rowOf = (num: number) =>
    panel
      .listPRs(new URLSearchParams("repo=" + ownRepo + "&pageSize=50"))
      .items.find((r) => r.num === num);

  for (const c of cases) {
    const row = rowOf(c.num);
    const seenAt = advanceTimestamps.get(c.num);
    expect(seenAt).toBeNumber();
    expect(row?.loopPR).toBe(true);
    expect(row?.loopManual).toBeUndefined();
    expect(row?.canMerge).toBe(false);
    expect(row?.loopRetryAt).toBe(c.showRetry ? seenAt! + c.delay : undefined);
    expect(row?.loopFailed).toBe(c.failed ? true : undefined);
    expect(row?.processing?.status).toBe(c.expectedStatus);
    expect(row?.processing?.until).toBe(c.showRetry ? seenAt! + c.delay : undefined);
  }

  const errorRow = rowOf(821);
  expect(errorRow?.processing?.reason).toBe(
    "No se pudo confirmar la evaluación de Astra para este commit. Podés reintentarla manualmente.",
  );
  expect(errorRow?.processing?.reason).not.toContain("reintentará automáticamente");
  expect(
    await panel.orchestratorAction(
      "merge",
      new URLSearchParams({ repo: ownRepo, pr: "821", sha: sha(821), confirm: "develop" }),
      () => true,
    ),
  ).toEqual({ result: "stale" });

  // Internal re-check still runs once the 5-minute interval expires.
  let rechecked821 = 0;
  panel.protectedReviews.advance = async (row) => {
    if (row.num === 821) rechecked821++;
    return "sent";
  };
  const errorStart = advanceTimestamps.get(821)!;
  await panel.advanceLoopPRs(errorStart + 5 * 60_000);
  expect(rechecked821).toBe(1);
});

test("persisted Astra error stays blocked without retry timer, makes no new provider call after 5 minutes, and re-evaluates on manual retry", async () => {
  const num = 831;
  const head = sha(num);
  const base = "a".repeat(40);
  const path = "src/ui/loops.js";
  const file = {
    filename: path,
    status: "modified",
    patch: "@@ -1 +1 @@\n-old\n+new",
    additions: 1,
    deletions: 1,
  };
  const pull = {
    state: "open",
    number: num,
    title: "Loop PR " + num,
    created_at: "2026-01-01T00:00:00Z",
    draft: false,
    merged: false,
    labels: [],
    mergeable: true,
    mergeable_state: "clean",
    head: { ref: "stitch/" + num, repo: { full_name: fullName(ownRepo) }, sha: head },
    base: { ref: "develop", sha: base },
    changed_files: 1,
    additions: 1,
    deletions: 1,
  };
  let githubChecks = 0;
  const api = async (p: string) => {
    if (p === "pulls/" + num) {
      githubChecks++;
      return pull;
    }
    if (p === `pulls/${num}/files?per_page=100`) return [file];
    if (p === "branches/develop") return { commit: { sha: base } };
    if (p.startsWith("compare/"))
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        files: [file],
      };
    if (p.startsWith("actions/runs?")) return { workflow_runs: [] };
    throw Error("Unexpected GitHub call: " + p);
  };

  let modelCalls = 0;
  let modelReply = "not-valid-json";
  const request = (async (_url: unknown, opts: { body: string }) => {
    const body = JSON.parse(opts.body);
    modelCalls++;
    return Response.json({
      status: "completed",
      model: body.model,
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: modelReply }],
        },
      ],
    });
  }) as unknown as typeof fetch;

  const worker = new Worker(new Queue(), () => api, request, { OPENAI_API_KEY: "test-key" });
  const panel = new Dashboard(
    worker,
    new Releases(worker.q.db),
    [repo, other, ownRepo],
    [],
    new GitHubLogin({ client: "", key: "", owner: "" }),
    [repo, other],
  );
  panel.lastTick = Date.now();
  panel.protectedReviews.client = () => api;
  panel.loops = new Loops(
    worker.q.db,
    [ownRepo],
    {
      read: async () => ({
        workspace: "w",
        goals: [],
        solutions: [],
        tasks: [
          {
            id: "t-" + num,
            title: "Loop " + num,
            goals: ["goal"],
            insights: ["idea"],
            updated: 1,
            state: "COMPLETED",
            pr: num,
          },
        ],
      }),
      check: async () => false,
      start: async () => {
        throw Error("unexpected");
      },
    },
    () => false,
    panel.metrics,
    undefined,
    undefined,
    { repos: [ownRepo] },
  );

  await panel.metrics.sync(ownRepo, (async () =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: num,
                title: "PR " + num,
                state: "OPEN",
                isDraft: false,
                baseRefName: "develop",
                headRefName: "stitch/" + num,
                headRefOid: head,
                updatedAt: "2026-12-16T02:00:00Z",
                additions: 1,
                deletions: 1,
                files: { totalCount: 1, nodes: [{ path, changeType: "MODIFIED" }] },
                labels: { nodes: [] },
                reviewDecision: "APPROVED",
                reviews: {
                  totalCount: 1,
                  nodes: [
                    {
                      state: "APPROVED",
                      author: { login: "chatgpt-codex-connector", __typename: "Bot" },
                      commit: { oid: head },
                    },
                  ],
                },
                commits: { totalCount: 1 },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    })) as unknown as typeof fetch);
  await panel.loops.tick();

  const rowOf = () =>
    panel
      .listPRs(new URLSearchParams("repo=" + ownRepo + "&pageSize=50"))
      .items.find((r) => r.num === num);

  // First tick starts Astra scope evaluation; invalid response persists verdict='error'.
  const t0 = Date.now();
  const firstDone = new Promise<void>((resolve) => {
    worker.onWake = resolve;
  });
  await panel.advanceLoopPRs(t0);
  await firstDone;
  expect(modelCalls).toBe(1);
  expect(worker.scopeDecision(ownRepo, num, head)).toMatchObject({
    verdict: "error",
    model: "Astra",
    base,
  });

  // Next tick observes persisted 'error' and records a blocked state without retry timer.
  const t1 = t0 + 30_000;
  await panel.advanceLoopPRs(t1);
  expect(modelCalls).toBe(1);
  const blockedRow = rowOf();
  expect(blockedRow?.loopPR).toBe(true);
  expect(blockedRow?.loopManual).toBeUndefined();
  expect(blockedRow?.loopFailed).toBe(true);
  expect(blockedRow?.loopRetryAt).toBeUndefined();
  expect(blockedRow?.canMerge).toBe(false);
  expect(blockedRow?.processing).toEqual({
    status: "blocked",
    reason:
      "No se pudo confirmar la evaluación de Astra para este commit. Podés reintentarla manualmente.",
  });
  expect(
    await panel.orchestratorAction(
      "merge",
      new URLSearchParams({ repo: ownRepo, pr: String(num), sha: head, confirm: "develop" }),
      () => true,
    ),
  ).toEqual({ result: "stale" });

  // After 5 minutes, internal advanceLoopPRs re-checks GitHub, but persisted error makes no new provider call.
  const checksBefore = githubChecks;
  const t2 = t1 + 5 * 60_000;
  await panel.advanceLoopPRs(t2);
  expect(githubChecks).toBeGreaterThan(checksBefore);
  expect(modelCalls).toBe(1);
  expect(rowOf()?.loopRetryAt).toBeUndefined();
  expect(rowOf()?.processing?.until).toBeUndefined();
  expect(rowOf()?.canMerge).toBe(false);

  // Manual retry clears persisted error and loopBlock, allowing a fresh Astra evaluation.
  modelReply = JSON.stringify({ verdict: "allow", reason: "Cambio acotado en interfaz." });
  expect(panel.retryScope(new URLSearchParams({ repo: ownRepo, pr: String(num), sha: head }))).toBe(
    "retried",
  );
  const retryDone = new Promise<void>((resolve) => {
    worker.onWake = resolve;
  });
  await panel.advanceLoopPRs(t2 + 30_000);
  await retryDone;
  expect(modelCalls).toBe(2);
  expect(worker.scopeDecision(ownRepo, num, head)).toMatchObject({
    verdict: "allow",
    model: "Astra",
    base,
  });
});

test("Dashboard snapshot and default listPRs exclude persisted open integration PRs from queue counts while state=integration exposes them", async () => {
  const { panel, worker, pr, sync, save } = fixture();
  await sync([pr(1)], repo);
  save(1, "checking", { pr: 901, head: sha(901) });
  await sync([], other);

  const activeIntegration: ClassifiedRow = {
    repo,
    num: 901,
    title: "Integrar lote activo",
    sha: sha(901),
    base: "develop",
    updated: "2026-12-16T02:00:00Z",
    state: "OPEN",
    draft: false,
    modified: false,
    reviewed: false,
    rejected: false,
    githubReviewed: false,
    conflict: false,
    integrated: false,
    batchId: "batch-1",
    originBatchId: "batch-1",
    batch: undefined,
    preliminary: undefined,
    eligibility: undefined,
    canMerge: false,
    integration: true,
    processing: {
      status: "active",
      reason: "El worker comprueba el CI y el estado de la integración.",
    },
  };
  const driftedIntegration: ClassifiedRow = {
    ...activeIntegration,
    repo: other,
    num: 902,
    title: "Integración en borrador",
    sha: sha(902),
    draft: true,
    modified: true,
    batchId: undefined,
    originBatchId: "batch-old",
    processing: {
      status: "manual",
      reason: "La integración ya no coincide con los PRs registrados.",
    },
  };
  worker.q.db.run("INSERT OR REPLACE INTO open_integrations VALUES(?,?)", [
    repo,
    JSON.stringify([activeIntegration]),
  ]);
  worker.q.db.run("INSERT OR REPLACE INTO open_integrations VALUES(?,?)", [
    other,
    JSON.stringify([driftedIntegration]),
  ]);

  const snapshot = panel.snapshot("csrf");
  expect(snapshot.summary[repo]).toMatchObject({ open: 1, integrations: 1 });
  expect(snapshot.processingCounts[repo]).toEqual({
    "": 1,
    eligible: 0,
    active: 1,
    blocked: 0,
    manual: 0,
    closed: 0,
  });
  expect(snapshot.summary[other]).toMatchObject({ open: 0, integrations: 1 });
  expect(snapshot.processingCounts[other]).toEqual({
    "": 0,
    eligible: 0,
    active: 0,
    blocked: 0,
    manual: 0,
    closed: 0,
  });
  expect(snapshot.unmergedTotal).toBe(1);
  expect(snapshot.rows.map((r) => r.num)).toEqual([1]);

  const defaultList = panel.listPRs(new URLSearchParams("integrated=0&hideDiscarded=1"));
  expect(defaultList.items.map((r) => r.num)).toEqual([1]);
  expect(defaultList.unmergedTotal).toBe(1);
  expect(defaultList.processingCounts).toEqual(snapshot.processingCounts[""]);

  const integrationList = panel.listPRs(new URLSearchParams("state=integration"));
  expect(integrationList.items.map((r) => r.num)).toEqual([901, 902]);
  expect(integrationList.processingCounts).toEqual({
    "": 2,
    eligible: 0,
    active: 1,
    blocked: 0,
    manual: 1,
    closed: 0,
  });
});

test("the held sibling shows its repair requirement after a partial timeout retry", async () => {
  const { sync, pr, save, status } = fixture();
  await sync([pr(4)]);
  save(4, "waiting", {
    message: "No result after 1h",
    recovery: [
      {
        pr: 4,
        sha: sha(4),
        status: "waiting",
        timeoutRepair: true,
        reason: "Loop detectó un defecto.",
      },
    ],
  });
  expect(status(4)).toEqual({ status: "blocked", reason: "Loop detectó un defecto." });
});

test("the final writer yields on CI failure but keeps running checks and uncertain writes reserved", async () => {
  for (const outcome of [
    "ci_failed",
    "checking",
    "unknown",
    "updated",
    "waiting",
    "review_pending",
  ] as const) {
    const { panel, worker } = await linkedPRs([24]);
    const db = worker.q.db;
    registeredProject(db, ownRepo);
    const now = Date.now();
    const first = { pr: 24, sha: sha(24) };
    db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      ownRepo,
      "w",
      JSON.stringify({ separate: [first], since: now }),
    ]);
    panel.protectedReviews.advance = async () => outcome;
    await panel.advanceLoopPRs(now);
    expect(batchState(db, ownRepo, "w")?.separate, outcome).toEqual(
      outcome === "ci_failed" || outcome === "review_pending" ? [] : [first],
    );
  }
});

test("an uncertain protected write keeps the project for a bounded time", async () => {
  const { panel, worker } = await linkedPRs([24]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  const now = Date.now();
  const first = { pr: 24, sha: sha(24) };
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    ownRepo,
    "w",
    JSON.stringify({ separate: [first], since: now }),
  ]);
  panel.protectedReviews.advance = async () => "unknown";
  await panel.advanceLoopPRs(now);
  const block = prBlocks(db, ownRepo).get("24:" + sha(24));
  expect(block).toMatchObject({
    manual: true,
    retainTurn: true,
    retainUntil: now + uncertainWriteMs,
  });
  expect(batchState(db, ownRepo, "w")?.separate).toEqual([first]);
  expect(retainsTurn(block, now + uncertainWriteMs - 1)).toBeTrue();
  expect(retainsTurn(block, now + uncertainWriteMs)).toBeFalse();
  expect(defersPR(block, now + uncertainWriteMs)).toBeTrue();
});

test("a required GitHub review can complete on the same commit", async () => {
  const { panel, pr, sync } = await linkedPRs([32]);
  const now = Date.now();
  const visits: (string | undefined)[] = [];
  panel.protectedReviews.advance = async (row) => {
    visits.push(row.reviewDecision ?? undefined);
    return row.reviewDecision === "REVIEW_REQUIRED" ? "review_pending" : "checking";
  };
  await sync([pr(32, undefined, { reviewDecision: "REVIEW_REQUIRED" })], ownRepo);
  await panel.advanceLoopPRs(now);
  await sync(
    [pr(32, undefined, { reviewDecision: "APPROVED", updatedAt: "2026-12-17T02:00:00Z" })],
    ownRepo,
  );
  await panel.advanceLoopPRs(now + 60_001);
  expect(visits).toEqual(["REVIEW_REQUIRED", "APPROVED"]);
});

test("a temporary wait on a new head preserves the previous manual decision across migration", () => {
  const { db } = new Queue();
  db.run(
    "CREATE TABLE loop_pr_blocks(repo TEXT,pr INTEGER,sha TEXT,data TEXT,PRIMARY KEY(repo,pr))",
  );
  const manual = { reason: "protected", manual: true };
  db.run("INSERT INTO loop_pr_blocks VALUES(?,?,?,?)", [
    ownRepo,
    32,
    sha(1),
    JSON.stringify(manual),
  ]);
  savePRBlock(db, ownRepo, 32, sha(2), { reason: "retry", manual: false, retryAt: 100 }, 1);
  expect(prBlocks(db, ownRepo).get("32:" + sha(1))).toEqual(manual);
  expect(prBlocks(db, ownRepo).size).toBe(2);
  savePRBlock(db, ownRepo, 32, sha(1), undefined, 2);
  expect([...prBlocks(db, ownRepo).keys()]).toEqual(["32:" + sha(2)]);
});

test("a synchronization cooldown and an accepted update both keep the project's turn", async () => {
  for (const result of ["refreshing", "updated"] as const) {
    const { panel, worker } = await linkedPRs([319]);
    const db = worker.q.db;
    registeredProject(db, ownRepo);
    const now = Date.now();
    const selected = { pr: 319, sha: sha(319) };
    const waiting = { member: { pr: 156, sha: sha(156) }, since: now, base: sha(1) };
    db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      ownRepo,
      "w",
      JSON.stringify({ separate: [selected], since: now, waiting }),
    ]);
    db.run("INSERT INTO orchestrator_refreshes VALUES(?,?,?,?)", [
      156,
      sha(2),
      sha(1),
      now - 60000,
    ]);
    const seen: number[] = [];
    panel.protectedReviews.advance = async (row) => {
      seen.push(row.num);
      return result;
    };
    await panel.advanceLoopPRs(now);
    const state = batchState(db, ownRepo, "w");
    expect(state?.waiting).toEqual(waiting);
    expect(state?.separate).toEqual([selected]);
    const block = prBlocks(db, ownRepo).get("319:" + sha(319));
    expect(block?.retryAt).toBe(now + (result === "updated" ? 30000 : 240000));
    expect(seen).toEqual([319]);
  }
});

test("a direct retry keeps project priority until the worker observes an admission wait", async () => {
  const { pr, sync, save, status } = fixture();
  await sync([pr(1), pr(2)]);
  save(1, "retryQueued", {
    pr: 1,
    head: sha(1),
    direct: { branch: "stitch/1", result: sha(3), tree: sha(4) },
  });
  expect(status(2)?.status).toBe("eligible");
  expect(status(2)?.reason).toContain("integración de #1");
  save(1, "retryQueued", { pr: 10 });
  expect(status(2)?.reason).toContain("integración de #1");
});

test("live REST feedback owns the exact review and global turn despite stale clean metrics", async () => {
  const { panel, worker, sync, pr } = await linkedPRs([24]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  registeredProject(db, other, "peer");
  db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','CLEAN') WHERE repo=?", [ownRepo]);
  let running = true;
  panel.protectedReviews.client = (num) => async (path) => {
    if (path === "branches/develop") return { commit: { sha: sha(1) } };
    if (path === "pulls/24")
      return {
        number: num,
        state: "open",
        draft: false,
        merged: false,
        labels: [],
        head: { sha: sha(num), ref: "stitch/24", repo: { full_name: fullName(ownRepo) } },
        base: { ref: "develop", sha: sha(1) },
        changed_files: 1,
        additions: 1,
        deletions: 0,
      };
    if (path.includes("/files?")) return [{ filename: "src/demo.ts", status: "modified" }];
    if (path.startsWith("issues/24/comments?") && running)
      return [
        {
          id: 1,
          user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
          body:
            "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
            JSON.stringify({ code_review: { commit_sha: sha(num), status: "running" } }) +
            " -->",
        },
      ];
    return [];
  };
  const now = Date.now();
  await panel.advanceLoopPRs(now);
  expect(panel.reviewOwner()).toBe(24);
  expect(projectUsage(db).active).toMatchObject([{ repo: ownRepo, pr: 24 }]);
  expect(reserveProject(db, other, "batch", 1)).toBeUndefined();
  expect(projectUsage(db, now + 181000).active).toBeEmpty();
  running = false;
  await panel.advanceLoopPRs(now + 31000);
  expect(panel.reviewOwner()).toBeUndefined();
  expect(projectUsage(db).active).toBeEmpty();
  running = true;
  await panel.advanceLoopPRs(now + 62000);
  expect(panel.reviewOwner()).toBe(24);
  await sync(
    [pr(24, undefined, { headRefOid: sha(25), updatedAt: new Date().toISOString() })],
    ownRepo,
  );
  expect(panel.reviewOwner()).toBeUndefined();
  expect(projectUsage(db).active).toBeEmpty();
});

test("a requested sync reaches the protected writer without a scope check or an admission", async () => {
  const { panel, worker } = await linkedPRs([24, 25]);
  registeredProject(worker.q.db, ownRepo);
  const loops = panel.loops!;
  loops.automaticPRs = () => new Set();
  let requested = true;
  loops.synchronizing = (_repo, num, head) => requested && num === 25 && head === sha(25);
  const calls: unknown[] = [];
  panel.protectedReviews.advance = async (row, current, scope) => {
    calls.push([row.num, current(sha(1)), scope]);
    requested = false;
    calls.push(current());
    return "updated";
  };
  const now = Date.now();
  await panel.advanceLoopPRs(now);
  expect(calls).toEqual([[25, true, undefined], false]);
  expect(prBlocks(worker.q.db, ownRepo).get("25:" + sha(25))?.retainTurn).toBeTrue();
  await panel.advanceLoopPRs(now + 60000);
  expect(calls).toHaveLength(2);
});

test("an idle sync scan keeps admission lookups bounded as closed PRs accumulate", async () => {
  const { panel, worker } = await linkedPRs([24]);
  registeredProject(worker.q.db, ownRepo);
  const db = worker.q.db;
  for (let n = 100; n < 400; n++) {
    db.run(
      "INSERT INTO metrics SELECT repo,?,json_set(data,'$.state','CLOSED','$.num',?) FROM metrics WHERE num=24 AND repo=?",
      [n, n, ownRepo],
    );
  }
  const loops = panel.loops!;
  let reads = 0;
  loops.automaticPRs = () => {
    reads++;
    return new Set();
  };
  await panel.advanceLoopPRs();
  expect(reads).toBeLessThanOrEqual(2);
});

test("the PR view names the saved selection even before a sibling receives a visit", async () => {
  const { panel, worker } = await linkedPRs([24, 25, 26]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  ensureBatchState(db);
  const turn = [24, 25].map((pr) => ({ pr, sha: sha(pr), since: Date.now() }));
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [ownRepo, "w", JSON.stringify({ turn })]);
  const waiting = panel.prDetail(ownRepo, 26)?.pr;
  expect(waiting?.processing?.reason).toContain("#24, #25");
  expect(waiting?.processing?.status).toBe("eligible");
});

for (const action of ["review", "merge"] as const)
  test("PR435 manual " + action + " for an unlinked PR waits for the saved selection", async () => {
    const { panel, worker, sync, pr } = await linkedPRs([24]);
    const db = worker.q.db;
    registeredProject(db, ownRepo);
    ensureBatchState(db);
    coordinateWork(worker, panel.releases, new Dependencies(db, [ownRepo]), panel.loops, () =>
      panel.reviewOwner(),
    );
    worker.turns.planner = { db, limit: () => 4 };
    const approval = {
      reviewDecision: "APPROVED",
      reviews: {
        totalCount: 1,
        nodes: [
          {
            state: "APPROVED",
            author: { login: "chatgpt-codex-connector", __typename: "Bot" },
            commit: { oid: sha(25) },
          },
        ],
      },
    };
    await sync([pr(24), pr(25, undefined, action === "merge" ? approval : {})], ownRepo);
    const selected = { pr: 24, sha: sha(24), since: Date.now() };
    db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      ownRepo,
      "w",
      JSON.stringify({ turn: [selected], selectedCount: 1 }),
    ]);
    savePRBlock(
      db,
      ownRepo,
      24,
      sha(24),
      { reason: "Checking CI", manual: false, retainTurn: true, retryAt: Date.now() + 60000 },
      Date.now(),
    );
    const writes: string[] = [];
    panel.protectedReviews.client =
      (num) =>
      async (path, method = "GET") => {
        if (method === "POST") {
          writes.push(path);
          return { id: 555, body: "@codex review" };
        }
        if (path === "pulls/25")
          return {
            number: num,
            state: "open",
            draft: false,
            merged: false,
            mergeable: true,
            mergeable_state: "clean",
            labels: [],
            head: { sha: sha(num), ref: "stitch/25", repo: { full_name: fullName(ownRepo) } },
            base: { ref: "develop", sha: sha(1) },
          };
        if (action === "merge" && path.includes("reviews?"))
          return [
            {
              id: 1,
              state: "APPROVED",
              user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
              commit_id: sha(num),
            },
          ];
        if (path.includes("comments?") || path.includes("reviews?")) return [];
        throw Error("unexpected request " + path);
      };
    panel.protectedReviews.mergePull = async (num) => {
      writes.push("pulls/" + num + "/merge");
      return { merged: true, sha: sha(77) };
    };
    const response = await panel.orchestratorAction(
      action,
      new URLSearchParams({ repo: ownRepo, pr: "25", sha: sha(25), confirm: "develop" }),
      () => true,
    );
    if (action === "merge")
      expect(response).toEqual({
        result: "turn_busy",
        reason: "En cola. El proyecto termina primero #24.",
      });
    expect(batchState(db, ownRepo, "w")?.turn).toEqual([selected]);
    expect(writes, JSON.stringify(response)).toEqual([]);
  });

test("PR435 an unconfirmed Codex post stops owning the project after fifteen minutes", async () => {
  const { panel, worker } = await linkedPRs([24, 25]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  ensureBatchState(db);
  coordinateWork(worker, panel.releases, new Dependencies(db, [ownRepo]), panel.loops, () =>
    panel.reviewOwner(),
  );
  worker.turns.planner = { db, limit: () => 4 };
  const now = Date.now();
  const first = { pr: 24, sha: sha(24) };
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    ownRepo,
    "w",
    JSON.stringify({ separate: [first], since: now }),
  ]);
  let posts = 0;
  panel.protectedReviews.client =
    (num) =>
    async (path, method = "GET") => {
      if (method === "POST" && path === "issues/24/comments") {
        posts++;
        throw Error("Connection lost");
      }
      if (path === "branches/develop") return { commit: { sha: sha(1) } };
      if (path === "pulls/24")
        return {
          number: num,
          state: "open",
          draft: false,
          merged: false,
          labels: [],
          head: { sha: sha(num), ref: "stitch/24", repo: { full_name: fullName(ownRepo) } },
          base: { ref: "develop", sha: sha(1) },
          changed_files: 1,
          additions: 1,
          deletions: 0,
        };
      if (path.includes("/files?")) return [{ filename: "src/demo.ts", status: "modified" }];
      return [];
    };
  await panel.advanceLoopPRs(now);
  expect(posts).toBe(1);
  const block = prBlocks(db, ownRepo).get("24:" + sha(24));
  expect(block).toMatchObject({ manual: true, retainUntil: now + uncertainWriteMs });
  expect(panel.reviewOwner()).toBe(24);
  const realNow = Date.now;
  Date.now = () => now + uncertainWriteMs + 60000;
  try {
    expect(defersPR(block, Date.now())).toBeTrue();
    expect({
      owner: panel.reviewOwner(),
      blocked: worker.turns.blocked(ownRepo, "loop"),
      reserved: projectUsage(db).reserved,
    }).toEqual({ owner: undefined, blocked: false, reserved: [] });
  } finally {
    Date.now = realNow;
  }
});

test("PR435 an unlinked PR names the PR that holds the selection", async () => {
  const { panel, worker, pr, sync } = await linkedPRs([24]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  ensureBatchState(db);
  await sync([pr(24), pr(25)], ownRepo);
  const turn = [{ pr: 24, sha: sha(24), since: Date.now() }];
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [ownRepo, "w", JSON.stringify({ turn })]);
  const waiting = panel.prDetail(ownRepo, 25)?.pr;
  expect(waiting?.processing?.reason).toContain("#24");
});

test("a changed selected head waits for revalidation without naming itself as a blocker", async () => {
  const { panel, worker } = await linkedPRs([24]);
  const db = worker.q.db;
  registeredProject(db, ownRepo);
  ensureBatchState(db);
  const turn = [{ pr: 24, sha: sha(23), since: Date.now() }];
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [ownRepo, "w", JSON.stringify({ turn })]);
  const waiting = panel.prDetail(ownRepo, 24)?.pr;
  expect(waiting?.processing?.reason).toContain("revalide el nuevo commit");
  expect(waiting?.canMerge).toBeFalse();
});
