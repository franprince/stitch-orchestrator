import { expect, test } from "bun:test";
import { coordinateWork } from "./coordinate-work";
import { Dependencies } from "./dependabot";
import { registeredProject } from "./fixtures/project";
import { Loops } from "./loops";
import { pcWait } from "./pc-ci";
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
