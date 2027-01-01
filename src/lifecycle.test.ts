import { expect, test } from "bun:test";
import { ServiceLifecycle } from "./lifecycle";
import type { Board, LoopAPI } from "./loop-api";
import { Loops } from "./loops";
import { Metrics } from "./metrics";
import { Queue } from "./queue";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("ServiceLifecycle cancels pending timers, drains in-flight tasks and tracked promises, and blocks wake/start after shutdown", async () => {
  const lifecycle = new ServiceLifecycle();
  const events: string[] = [];
  const taskGate = deferred();
  const trackedGate = deferred();

  let taskRuns = 0;
  const task = lifecycle.schedule({
    name: "worker",
    intervalMs: 10,
    run: async () => {
      taskRuns++;
      events.push("task-start");
      await taskGate.promise;
      events.push("task-end");
      return 10;
    },
  });

  const started = task.start();
  const tracked = lifecycle.track(
    trackedGate.promise.then(() => {
      events.push("tracked-end");
    }),
  );

  // Trigger a wake while running, then start shutdown before the task finishes.
  task.wake();
  expect(task.isWakeRequested()).toBe(true);

  const shutdown = lifecycle.shutdown(500);
  expect(lifecycle.isStopping).toBe(true);

  // Further wake and start calls must be no-ops once shutdown begins.
  task.wake();
  await task.start();

  taskGate.resolve();
  trackedGate.resolve();
  const [drained] = await Promise.all([shutdown, started, tracked]);

  expect(drained).toBe(true);
  expect(taskRuns).toBe(1);
  expect(events).toEqual(["task-start", "task-end", "tracked-end"]);
});

test("ServiceLifecycle runs onShutdown hooks once across concurrent shutdown calls and stops Bun.serve", async () => {
  const lifecycle = new ServiceLifecycle();
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  let hookCalls = 0;
  lifecycle.onShutdown(() => {
    hookCalls++;
    return server.stop(false);
  });

  const response = await fetch(`http://127.0.0.1:${server.port}/`);
  expect(await response.text()).toBe("ok");

  const [first, second] = await Promise.all([lifecycle.shutdown(500), lifecycle.shutdown(500)]);
  expect(first).toBe(true);
  expect(second).toBe(true);
  expect(hookCalls).toBe(1);
});

test("ServiceLifecycle returns false when an in-flight task exceeds the shutdown timeout", async () => {
  const lifecycle = new ServiceLifecycle();
  const stuck = deferred();
  lifecycle.track(stuck.promise);

  const drained = await lifecycle.shutdown(25);
  expect(drained).toBe(false);
  stuck.resolve();
});

test("Loops.stop drains in-flight polling and ignores subsequent wake calls", async () => {
  const { db } = new Queue();
  const readGate = deferred<Board>();
  let reads = 0;
  const api: LoopAPI = {
    read: async () => {
      reads++;
      return readGate.promise;
    },
    check: async () => false,
    start: async () => {
      throw Error("unexpected");
    },
  };
  const loops = new Loops(db, ["nihongo-renshuu"], api, () => false);
  loops.poll();

  const manual = deferred();
  let refreshes = 0;
  loops.refreshGitHub = () => {
    refreshes++;
    return manual.promise;
  };
  loops.syncProjects(true);
  const stopping = loops.stop();
  loops.wake();

  readGate.resolve({
    workspace: "ws-1",
    goals: [],
    solutions: [],
    tasks: [],
  });
  expect(await Promise.race([stopping, Bun.sleep(5).then(() => "waiting")])).toBe("waiting");
  manual.resolve();
  await stopping;
  loops.syncProjects(true);
  await loops.tick();
  loops.wake();
  expect(refreshes).toBe(1);

  expect(reads).toBe(1);
});

test("Metrics.stop drains in-flight refresh and prevents further poll scheduling", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const fetchGate = deferred<Response>();
  let fetches = 0;
  const request = (async () => {
    fetches++;
    return fetchGate.promise;
  }) as unknown as typeof fetch;

  const polling = metrics.poll(["nihongo-renshuu"], () => false, request, "loop");
  const stopping = metrics.stop();
  fetchGate.resolve(
    Response.json({
      data: {
        repository: {
          nameWithOwner: "franprince/nihongo-renshuu",
          defaultBranchRef: { name: "develop" },
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    }),
  );
  await Promise.all([stopping, polling]);
  await metrics.poll(["nihongo-renshuu"], () => false, request, "loop");

  await metrics.refresh(["nihongo-renshuu"], () => false, request);
  expect(fetches).toBe(1);
});

test("startup work waits while the service is suspended and runs once after release", async () => {
  const lifecycle = new ServiceLifecycle();
  let held = true;
  let runs = 0;
  lifecycle.suspended = () => held;
  const load = lifecycle.once(async () => {
    runs++;
  });
  load();
  expect(runs).toBe(0);
  held = false;
  load();
  load();
  expect(runs).toBe(1);
  expect(lifecycle.busy).toBeTrue();
  expect(await lifecycle.shutdown()).toBeTrue();
  const late = lifecycle.once(async () => {
    runs++;
  });
  late();
  expect(runs).toBe(1);
});

test("shutdown waits for a review registered by an already running task", async () => {
  const lifecycle = new ServiceLifecycle();
  const review = deferred();
  const start = deferred();
  lifecycle.track(
    start.promise.then(() => {
      lifecycle.track(review.promise);
    }),
  );
  const shutdown = lifecycle.shutdown(500);
  start.resolve();
  expect(await Promise.race([shutdown, Bun.sleep(5).then(() => "waiting")])).toBe("waiting");
  review.resolve();
  expect(await shutdown).toBeTrue();
});

test("shutdown cancels an already scheduled next pass", async () => {
  const lifecycle = new ServiceLifecycle();
  let passes = 0;
  const task = lifecycle.schedule({
    name: "timer",
    intervalMs: 5,
    run: () => {
      passes++;
    },
  });
  await task.start();
  expect(await lifecycle.shutdown()).toBeTrue();
  await Bun.sleep(15);
  expect(passes).toBe(1);
});
