import { expect, test } from "bun:test";
import { coordinateWork } from "./coordinate-work";
import { Dependencies } from "./dependabot";
import { registeredProject } from "./fixtures/project";
import { Loops } from "./loops";
import { pcWait } from "./pc-ci";
import {
  ensureBatchState,
  liveSelection,
  selectionAdvancing,
  selectionIdle,
  selectionStaleMs,
} from "./project-evidence";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { type Batch, Worker } from "./worker";

const repo = "bookmark-save";
const other = "nihongo-renshuu";
function setup(queue = new Queue()) {
  const worker = new Worker(queue);
  const releases = new Releases(queue.db);
  const dependencies = new Dependencies(queue.db, [repo, other]);
  const loops = new Loops(
    queue.db,
    [repo, other],
    {
      read: async (workspace) => ({ workspace, goals: [], tasks: [], solutions: [] }),
      check: async () => true,
      start: async () => {
        throw Error("Unexpected start");
      },
    },
    () => false,
  );
  coordinateWork(worker, releases, dependencies, loops);
  return { worker, releases, dependencies, loops };
}

test("all timers contend for one project while another repository stays available", () => {
  const { worker, releases, dependencies, loops } = setup();
  const finish = loops.turns.claim(repo, "loop");
  expect(finish).toBeDefined();
  expect(worker.turns.claim(repo, "batch")).toBeUndefined();
  expect(worker.turns.claim(repo, "repair")).toBeUndefined();
  expect(dependencies.turns.claim(repo, "dependency")).toBeUndefined();
  expect(releases.turns.claim(repo, "release")).toBeUndefined();
  expect(worker.turns.claim(other, "batch")).toBeDefined();
  finish?.();
  expect(worker.turns.claim(repo, "batch")).toBeDefined();
});

test("a multi-PR batch can resume through PC CI after restart and releases its turn on completion", () => {
  const queue = new Queue();
  const { worker } = setup(queue);
  const batch: Batch = {
    id: "combined",
    repo,
    base_sha: "a".repeat(40),
    started: Date.now(),
    attempt: 1,
    items: [11, 12].map((pr) => ({ pr, head_sha: "b".repeat(40), paths: [pr + ".ts"] })),
    state: "checking",
    session: "approved",
    reviewVerdict: "ok",
    pr: 13,
    head: "d".repeat(40),
    pc: { run: 14, attempt: 1, checkIds: [15] },
  };
  worker.save(batch, "checking");
  expect(worker.turns.claim(repo, "loop")).toBeUndefined();
  worker.save(batch, "waiting", pcWait);
  const next = setup(queue);
  expect(next.worker.projectCIWait(repo)?.pr).toBe(13);
  expect(next.loops.turns.claim(repo, "loop")).toBeUndefined();
  expect(next.worker.turns.claim(repo, "repair")).toBeUndefined();
  const finish = next.worker.turns.claim(repo, "batch");
  expect(finish).toBeDefined();
  expect(next.worker.findById(batch.id)?.items).toEqual(batch.items);
  next.worker.save(batch, "done");
  finish?.();
  expect(next.loops.turns.claim(repo, "loop")).toBeDefined();
});

test("an imported integration keeps its turn even when its PC request expires", () => {
  const queue = new Queue();
  const { worker, loops } = setup(queue);
  registeredProject(queue.db, repo);

  queue.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    repo,
    "w",
    JSON.stringify({ active: { pr: 178, members: [{ pr: 136 }, { pr: 147 }] } }),
  ]);
  expect(loops.occupied(repo)).toBeTrue();
  expect(worker.turns.claim(repo, "batch")).toBeUndefined();
  expect(worker.turns.claim(repo, "repair")).toBeUndefined();
  expect(worker.turns.claim(repo, "loop")).toBeDefined();
  expect(worker.turns.claim(other, "batch")).toBeDefined();
});

test("a queued release can use develop while only a source awaits fresh review", () => {
  for (const mode of [
    "stale",
    "publishing",
    "pending",
    "unconfirmed",
    "active",
    "expired",
    "new",
  ]) {
    const { worker, releases } = setup();
    const batch: Batch = {
      id: "attempt",
      repo: other,
      base_sha: "a".repeat(40),
      state: "waiting",
      started: Date.now() - 3 * 3600000,
      items: [{ pr: 3, head_sha: "b".repeat(40), paths: ["src/ui/x.ts"] }],
      attempt: 1,
      session: "previous",
      recovery: [{ pr: 3, status: "waiting", reason: "waiting" }],
    };
    if (mode === "stale" || mode === "publishing" || mode === "pending") {
      batch.state = "recovering";
      batch.publishingSince = mode === "publishing" ? Date.now() : batch.started;
      batch.direct = {
        branch: "stitch/change",
        tree: "e".repeat(40),
        result: "b".repeat(40),
        ci: { start: batch.started, after: 1, pending: mode === "pending" },
      };
      batch.reviewVerdict = "ok";
      batch.head = "b".repeat(40);
      batch.pr = 3;
      worker.save(
        batch,
        "recovering",
        "Develop avanzó durante el CI. Se requiere otra revisión sobre la base actual.",
      );
    } else if (mode === "expired" || mode === "new") {
      if (mode === "new") batch.started = Date.now();
      worker.save(batch, "waiting", "No result after 1h", { code: "result_timeout" });
    } else if (mode === "active") worker.save(batch, "checking");
    else
      worker.save(
        { ...batch, selected: true, publication: "sending", session: undefined },
        "waiting",
        "No se pudo confirmar la publicación del lote.",
      );
    const done = releases.turns.claim(other, "release");
    expect(!!done, mode).toBe(mode === "stale" || mode === "expired");
    expect(worker.findById(batch.id)?.state).toBe(batch.state);
    done?.();
  }
});

test("each Loop poll records which projects it can no longer advance", async () => {
  const { db } = new Queue();
  registeredProject(db, repo);
  registeredProject(db, other, "o");
  ensureBatchState(db);
  const stale = Date.now() - selectionStaleMs;
  const later = Date.now() + selectionStaleMs + 60_000;
  for (const [name, workspace] of [
    [repo, "w"],
    [other, "o"],
  ]) {
    const turn = [{ pr: 8, sha: "a".repeat(40), since: Date.now() }];
    db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      name,
      workspace,
      JSON.stringify({ turn }),
    ]);
  }
  const selected = (name: string, now?: number) => liveSelection(db, name, now).map((m) => m.pr);
  const loops = new Loops(
    db,
    [repo, other],
    {
      read: async (workspace) => ({ workspace, goals: [], tasks: [], solutions: [] }),
      check: async () => true,
      start: async () => {
        throw Error("Unexpected start");
      },
    },
    () => false,
    undefined,
    4,
    undefined,
    { repos: [repo] },
  );
  selectionIdle(db, repo, stale);
  expect(selected(repo)).toEqual([]);
  await loops.tick();
  // Automation is enabled for the first project only.
  expect(selected(repo, later)).toEqual([8]);
  expect(selected(other)).toEqual([8]);
  expect(selected(other, later)).toEqual([]);

  // A Stitch backoff is temporary. It neither starts nor ends the count.
  selectionAdvancing(db, other);
  db.run("INSERT OR REPLACE INTO loop_backoff VALUES(1,?)", [Date.now() + 3_600_000]);
  await loops.tick();
  loops.trackSelections();
  expect(selected(repo, later)).toEqual([8]);
  expect(selected(other, later)).toEqual([8]);
});

test("PR435 a slow successful poll of a second project must not start the first project's idle timer", async () => {
  const { db } = new Queue();
  registeredProject(db, repo);
  registeredProject(db, other, "o");
  ensureBatchState(db);
  const realNow = Date.now;
  let now = Date.now();
  const turn = [{ pr: 8, sha: "a".repeat(40), since: now }];
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ turn })]);
  let reads = 0;
  const loops = new Loops(
    db,
    [repo, other],
    {
      read: async (workspace) => {
        if (++reads === 2) now += selectionStaleMs + 1;
        return { workspace, goals: [], tasks: [], solutions: [] };
      },
      check: async () => true,
      start: async () => {
        throw Error("Unexpected start");
      },
    },
    () => false,
    undefined,
    1,
    undefined,
    { repos: [repo, other] },
  );
  Date.now = () => now;
  try {
    await loops.tick();
    expect(reads).toBe(2);
    expect(liveSelection(db, repo, now + selectionStaleMs)).toEqual(turn);
  } finally {
    Date.now = realNow;
  }
});
