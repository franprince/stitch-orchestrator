function clampConcurrency(concurrency: number): number {
  return Math.max(1, Math.floor(concurrency) || 1);
}

export function createLimiter(concurrency: number) {
  const limit = clampConcurrency(concurrency);
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = () => {
    if (active < limit) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => queue.push(resolve));
  };
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

export function createAbortingLimiter(concurrency: number) {
  const limit = clampConcurrency(concurrency);
  let active = 0;
  let aborted = false;
  let abortError: unknown;
  const queue: Array<{
    start: () => void;
    reject: (reason: unknown) => void;
  }> = [];

  const drain = () => {
    while (active < limit && queue.length > 0) {
      const task = queue.shift()!;
      if (aborted) {
        task.reject(abortError);
        continue;
      }
      active++;
      task.start();
    }
  };

  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      if (aborted) return Promise.reject(abortError);
      return new Promise<T>((resolve, reject) => {
        queue.push({
          start: () => {
            Promise.resolve()
              .then(fn)
              .then(
                (value) => {
                  active--;
                  resolve(value);
                  drain();
                },
                (err) => {
                  active--;
                  if (!aborted) {
                    aborted = true;
                    abortError = err;
                  }
                  reject(err);
                  while (queue.length > 0) queue.shift()!.reject(abortError);
                },
              );
          },
          reject,
        });
        drain();
      });
    },
    isAborted: () => aborted,
  };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<R[]> {
  if (!items.length) return [];
  const limit = clampConcurrency(concurrency);
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed && !shouldStop?.()) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (failed) throw firstError;
  return results;
}

export async function runWithConcurrency<const T extends readonly (() => Promise<unknown>)[]>(
  concurrency: number,
  tasks: T,
): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  return (await mapWithConcurrency(tasks, concurrency, (task) => task())) as {
    -readonly [K in keyof T]: Awaited<ReturnType<T[K]>>;
  };
}

export type OrderedOutcome = "continue" | "stop" | undefined;

export async function runOrderedWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  inspect: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  consume: (result: R, item: T, index: number) => OrderedOutcome | Promise<OrderedOutcome>,
  options?: {
    shouldStop?: () => boolean;
    shouldSkip?: (item: T, index: number) => boolean;
    maxAhead?: () => number;
  },
): Promise<void> {
  if (!items.length) return;
  const limit = clampConcurrency(concurrency);
  const controller = new AbortController();
  type Entry =
    { kind: "value"; value: R } | { kind: "error"; error: unknown } | { kind: "skipped" };
  const settled = new Array<Entry | undefined>(items.length);
  let next = 0;
  let commit = 0;
  let stopped = false;
  let hasError = false;
  let firstError: unknown;
  let draining = false;
  let drainRequested = false;
  let activeDrain: Promise<void> | undefined;
  const waiters: (() => void)[] = [];

  const wakeAll = () => {
    while (waiters.length > 0) waiters.shift()!();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    wakeAll();
  };

  const drainLoop = async () => {
    draining = true;
    try {
      while (!stopped) {
        drainRequested = false;
        let advanced = false;
        while (!stopped && commit < items.length) {
          if (options?.shouldStop?.()) {
            stop();
            return;
          }
          const entry = settled[commit];
          if (!entry) break;
          const i = commit++;
          advanced = true;
          if (entry.kind === "skipped" || options?.shouldSkip?.(items[i], i)) continue;
          if (entry.kind === "error") {
            hasError = true;
            firstError = entry.error;
            stop();
            return;
          }
          try {
            const outcome = await consume(entry.value, items[i], i);
            if (outcome === "stop" || options?.shouldStop?.()) {
              stop();
              return;
            }
          } catch (error) {
            hasError = true;
            firstError = error;
            stop();
            return;
          }
        }
        if (advanced && !stopped) wakeAll();
        if (commit >= items.length || (!drainRequested && !settled[commit])) break;
      }
    } finally {
      draining = false;
      activeDrain = undefined;
    }
  };

  const runDrain = () => {
    if (draining) {
      drainRequested = true;
      return activeDrain!;
    }
    const p = drainLoop();
    if (draining) activeDrain = p;
    return p;
  };

  const worker = async () => {
    while (!stopped) {
      if (options?.shouldStop?.()) {
        stop();
        return;
      }
      if (next >= items.length) return;
      const ahead = Math.max(
        limit,
        options?.maxAhead ? Math.floor(options.maxAhead()) || 0 : limit,
      );
      if (next - commit >= ahead) {
        if (!draining && settled[commit]) {
          await runDrain();
          continue;
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
        continue;
      }
      const i = next++;
      if (options?.shouldSkip?.(items[i], i)) {
        settled[i] = { kind: "skipped" };
        if (!draining) await runDrain();
        else drainRequested = true;
        continue;
      }
      try {
        const value = await inspect(items[i], i, controller.signal);
        settled[i] = { kind: "value", value };
      } catch (error) {
        settled[i] = { kind: "error", error };
      }
      if (!draining) await runDrain();
      else drainRequested = true;
    }
  };

  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (activeDrain) await activeDrain;
  if (!stopped) await runDrain();
  if (hasError) throw firstError;
}
