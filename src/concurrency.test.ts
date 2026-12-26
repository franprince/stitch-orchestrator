import { describe, expect, test } from "bun:test";
import {
  createAbortingLimiter,
  createLimiter,
  mapWithConcurrency,
  runOrderedWithConcurrency,
} from "./concurrency";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createLimiter", () => {
  test("clamps invalid and non-positive concurrency limits to 1", async () => {
    for (const raw of [0, -3, Number.NaN, 0.9]) {
      const limit = createLimiter(raw);
      let active = 0;
      let peak = 0;
      const results = await Promise.all(
        [1, 2, 3].map((n) =>
          limit(async () => {
            active++;
            peak = Math.max(peak, active);
            await Bun.sleep(5);
            active--;
            return n * 2;
          }),
        ),
      );
      expect(peak).toBe(1);
      expect(results).toEqual([2, 4, 6]);
    }
  });

  test("floors fractional limits and enforces FIFO queueing without aborting on errors", async () => {
    const limit = createLimiter(2.8);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    let active = 0;
    let peak = 0;

    const tasks = gates.map((gate, i) =>
      limit(async () => {
        started.push(i);
        active++;
        peak = Math.max(peak, active);
        try {
          await gate.promise;
          if (i === 0) throw Error("task-0 failed");
          return i;
        } finally {
          active--;
        }
      }),
    );

    await Bun.sleep(1);
    expect(started).toEqual([0, 1]);
    expect(peak).toBe(2);

    gates[0].resolve();
    await expect(tasks[0]).rejects.toThrow("task-0 failed");
    await Bun.sleep(1);
    expect(started).toEqual([0, 1, 2]);

    gates[1].resolve();
    await Bun.sleep(1);
    expect(started).toEqual([0, 1, 2, 3]);

    gates[2].resolve();
    gates[3].resolve();
    expect(await Promise.all([tasks[1], tasks[2], tasks[3]])).toEqual([1, 2, 3]);
    expect(peak).toBe(2);
  });
});

describe("createAbortingLimiter", () => {
  test("clamps invalid and non-positive concurrency limits to 1 and runs FIFO on success", async () => {
    for (const raw of [0, -2, Number.NaN, 1.9]) {
      const limiter = createAbortingLimiter(raw);
      const started: number[] = [];
      let active = 0;
      let peak = 0;
      const results = await Promise.all(
        [0, 1, 2].map((n) =>
          limiter.run(async () => {
            started.push(n);
            active++;
            peak = Math.max(peak, active);
            await Bun.sleep(5);
            active--;
            return n + 10;
          }),
        ),
      );
      expect(limiter.isAborted()).toBe(false);
      expect(peak).toBe(1);
      expect(started).toEqual([0, 1, 2]);
      expect(results).toEqual([10, 11, 12]);
    }
  });

  test("aborts on first rejection and rejects queued and future tasks with the first error", async () => {
    const limiter = createAbortingLimiter(2);
    const gate0 = deferred();
    const gate1 = deferred();
    const started: number[] = [];
    const boom = Error("first failure");

    const p0 = limiter.run(async () => {
      started.push(0);
      await gate0.promise;
      throw boom;
    });
    const p1 = limiter.run(async () => {
      started.push(1);
      await gate1.promise;
      return "ok-1";
    });
    const p2 = limiter.run(async () => {
      started.push(2);
      return "should-not-run-2";
    });
    const p3 = limiter.run(async () => {
      started.push(3);
      return "should-not-run-3";
    });

    await Bun.sleep(1);
    expect(started).toEqual([0, 1]);
    expect(limiter.isAborted()).toBe(false);

    const settled = Promise.allSettled([p0, p2, p3]);
    gate0.resolve();
    const [r0, r2, r3] = await settled;
    expect(r0).toEqual({ status: "rejected", reason: boom });
    expect(r2).toEqual({ status: "rejected", reason: boom });
    expect(r3).toEqual({ status: "rejected", reason: boom });
    expect(limiter.isAborted()).toBe(true);

    // Future tasks reject immediately with the original abort error without invoking fn.
    let futureRan = false;
    await expect(
      limiter.run(async () => {
        futureRan = true;
        return "future";
      }),
    ).rejects.toBe(boom);
    expect(futureRan).toBe(false);

    // Already in-flight task still settles without starting any queued tasks.
    gate1.resolve();
    expect(await p1).toBe("ok-1");
    expect(started).toEqual([0, 1]);
  });
});

describe("mapWithConcurrency", () => {
  test("returns an empty array for empty inputs without invoking callback", async () => {
    let calls = 0;
    const results = await mapWithConcurrency([], 4, async () => {
      calls++;
      return 1;
    });
    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });

  test("clamps invalid limits and preserves input order under out-of-order completion", async () => {
    const items = [10, 20, 30, 40, 50];
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency(items, 3.7, async (item, index) => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep((items.length - index) * 4);
      active--;
      return `${index}:${item}`;
    });
    expect(peak).toBe(3);
    expect(out).toEqual(["0:10", "1:20", "2:30", "3:40", "4:50"]);

    for (const raw of [0, -1, Number.NaN]) {
      let cur = 0;
      let max = 0;
      const sequential = await mapWithConcurrency([1, 2, 3], raw, async (n) => {
        cur++;
        max = Math.max(max, cur);
        await Bun.sleep(3);
        cur--;
        return n * 10;
      });
      expect(max).toBe(1);
      expect(sequential).toEqual([10, 20, 30]);
    }
  });

  test("propagates the first error fail-fast and stops claiming new items", async () => {
    const started: number[] = [];
    const first = Error("boom-1");
    const second = Error("boom-0");
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (n) => {
        started.push(n);
        if (n === 1) {
          await Bun.sleep(2);
          throw first;
        }
        if (n === 0) {
          await Bun.sleep(15);
          throw second;
        }
        await Bun.sleep(5);
        return n;
      }),
    ).rejects.toBe(first);
    expect(started).toEqual([0, 1]);
  });

  test("halts claiming new items when shouldStop returns true", async () => {
    let stop = false;
    const started: number[] = [];
    await mapWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      2,
      async (n) => {
        started.push(n);
        if (n === 1) stop = true;
        await Bun.sleep(5);
        return n;
      },
      () => stop,
    );
    expect(started).toEqual([0, 1]);
  });
});

describe("runOrderedWithConcurrency", () => {
  test("starts next item immediately without chunk barriers and consumes in deterministic index order", async () => {
    const items = [0, 1, 2, 3, 4, 5];
    const started: number[] = [];
    const consumed: number[] = [];
    let active = 0;
    let peak = 0;

    await runOrderedWithConcurrency(
      items,
      3,
      async (item) => {
        started.push(item);
        active++;
        peak = Math.max(peak, active);
        const delay = item === 0 ? 35 : (items.length - item) * 2;
        await Bun.sleep(delay);
        active--;
        return item * 10;
      },
      (value) => {
        consumed.push(value);
        return "continue";
      },
      { maxAhead: () => items.length },
    );

    expect(peak).toBe(3);
    expect(consumed).toEqual([0, 10, 20, 30, 40, 50]);
    expect(started.slice(0, 3)).toEqual([0, 1, 2]);
  });

  test("stops scheduling and aborts in-flight signal when consume returns stop", async () => {
    const started: number[] = [];
    const consumed: number[] = [];
    let sawAbort = false;

    await runOrderedWithConcurrency(
      [0, 1, 2, 3, 4, 5, 6, 7],
      3,
      async (n, _index, signal) => {
        started.push(n);
        await Bun.sleep(n === 0 ? 5 : 25);
        if (signal.aborted) sawAbort = true;
        return n;
      },
      (n) => {
        consumed.push(n);
        return n === 0 ? "stop" : "continue";
      },
    );

    expect(consumed).toEqual([0]);
    expect(started).toEqual([0, 1, 2]);
    expect(sawAbort).toBe(true);
  });

  test("ignores lower-priority errors when an earlier item stops, and propagates errors ahead of stop", async () => {
    const consumed: number[] = [];
    await runOrderedWithConcurrency(
      [0, 1, 2],
      3,
      async (n) => {
        if (n === 1) throw Error("lower-priority boom");
        await Bun.sleep(10);
        return n;
      },
      (n) => {
        consumed.push(n);
        return n === 0 ? "stop" : "continue";
      },
    );
    expect(consumed).toEqual([0]);

    await expect(
      runOrderedWithConcurrency(
        [0, 1, 2],
        3,
        async (n) => {
          if (n === 1) throw Error("needed-item boom");
          await Bun.sleep(5);
          return n;
        },
        (n) => (n === 2 ? "stop" : "continue"),
      ),
    ).rejects.toThrow("needed-item boom");
  });

  test("does not deadlock when 5 items settle in the same tick with index 0 last and more items remain", async () => {
    const items = [0, 1, 2, 3, 4, 5];
    const gates = items.map(() => deferred<void>());
    const consumed: number[] = [];

    const run = runOrderedWithConcurrency(
      items,
      5,
      async (n) => {
        await gates[n].promise;
        return n;
      },
      (n) => {
        consumed.push(n);
        return "continue";
      },
    );

    // Wait a tick for the 5 workers to claim indices 0..4 and suspend on their gates.
    await Promise.resolve();
    gates[5].resolve();
    // Resolve 1..4 before 0 in the same turn so index 0 settles while the
    // initial drain from index 1 has already exited its loop.
    gates[1].resolve();
    gates[2].resolve();
    gates[3].resolve();
    gates[4].resolve();
    gates[0].resolve();

    const status = await Promise.race([run.then(() => "done"), Bun.sleep(250).then(() => "hung")]);
    expect(status).toBe("done");
    expect(consumed).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("re-evaluates shouldSkip before propagating speculative errors and still propagates non-skipped errors", async () => {
    type Candidate = { id: number; isolated: boolean };
    const gate0 = deferred<void>();
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    let firstSelected = false;
    const consumed: number[] = [];
    const started: number[] = [];

    const run = runOrderedWithConcurrency<Candidate, number>(
      [
        { id: 0, isolated: false },
        { id: 1, isolated: true },
        { id: 2, isolated: false },
      ],
      3,
      async (item) => {
        started.push(item.id);
        if (item.id === 0) await gate0.promise;
        if (item.id === 1) {
          await gate1.promise;
          throw Error("speculative isolated boom");
        }
        if (item.id === 2) await gate2.promise;
        return item.id;
      },
      (id) => {
        consumed.push(id);
        if (id === 0) firstSelected = true;
        return "continue";
      },
      { shouldSkip: (item) => firstSelected && item.isolated },
    );

    // Wait for all 3 candidates to be dispatched speculatively while firstSelected is false.
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);

    // Item 1 fails speculatively before item 0 completes and enables skipping isolated items.
    gate1.resolve();
    await Promise.resolve();
    gate0.resolve();
    gate2.resolve();

    await run;
    expect(consumed).toEqual([0, 2]);

    // Non-skipped errors must still propagate even after an earlier item enabled shouldSkip.
    const g0 = deferred<void>();
    const g1 = deferred<void>();
    const g2 = deferred<void>();
    let selected = false;
    const consumed2: number[] = [];

    const failingRun = runOrderedWithConcurrency<Candidate, number>(
      [
        { id: 0, isolated: false },
        { id: 1, isolated: true },
        { id: 2, isolated: false },
      ],
      3,
      async (item) => {
        if (item.id === 0) await g0.promise;
        if (item.id === 1) {
          await g1.promise;
          throw Error("skipped isolated boom");
        }
        if (item.id === 2) {
          await g2.promise;
          throw Error("non-skipped boom");
        }
        return item.id;
      },
      (id) => {
        consumed2.push(id);
        if (id === 0) selected = true;
        return "continue";
      },
      { shouldSkip: (item) => selected && item.isolated },
    );

    await Promise.resolve();
    g1.resolve();
    g2.resolve();
    await Promise.resolve();
    g0.resolve();

    await expect(failingRun).rejects.toThrow("non-skipped boom");
    expect(consumed2).toEqual([0]);
  });
});
