import { expect, test } from "bun:test";
import { Activity } from "./activity";
import { Queue } from "./queue";
import { type Batch, Worker } from "./worker";

test("live idle polls retain neither their own events nor unrelated concurrent work as progress", async () => {
  const activity = new Activity();
  const gate = Promise.withResolvers<void>();
  const pending = activity.poll("Inventario", () => gate.promise);
  expect(activity.snapshot().running.map((t) => t.description)).toEqual(["Inventario"]);
  expect(activity.snapshot().events).toEqual([]);
  await activity.run("Reintentar CI", async () => 1);
  gate.resolve();
  await pending;
  expect(activity.snapshot().running).toEqual([]);
  expect(activity.snapshot().events.map((e) => e.description)).toEqual([
    "Fin · Reintentar CI",
    "Inicio · Reintentar CI",
  ]);
  await expect(
    activity.poll("Inventario", async () => {
      throw Error("private");
    }),
  ).rejects.toThrow();
  expect(activity.snapshot().events[0].description).toBe("Error · Inventario");
  expect(activity.snapshot().running).toEqual([]);
});

test("an empty batch cycle leaves no scheduler events", async () => {
  const worker = new Worker(new Queue());
  for (let i = 0; i < 2; i++)
    await worker.activity.poll("Procesar lotes de integración", () => worker.tick([], []));
  expect(worker.activity.snapshot()).toEqual({ running: [], events: [] });
});

test("a batch keeps its checkpoints without repeating the same state in history", () => {
  const worker = new Worker(new Queue());
  const batch: Batch = {
    id: "id",
    repo: "spoty-stats",
    state: "awaiting",
    items: [],
    started: Date.now(),
    attempt: 1,
    base_sha: "base",
  };
  worker.save(batch, "checking");
  batch.pr = 42;
  worker.save(batch, "checking");
  expect(worker.findById(batch.id)?.pr).toBe(42);
  expect(worker.activity.snapshot().events).toHaveLength(1);
  worker.save(batch, "done");
  expect(worker.activity.snapshot().events).toHaveLength(2);
});
