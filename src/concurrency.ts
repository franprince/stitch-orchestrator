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
