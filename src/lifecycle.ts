interface PeriodicTaskOptions {
  name: string;
  run: () => Promise<number | undefined> | Promise<void> | number | void;
  intervalMs: number;
}

interface PeriodicTaskHandle {
  start: () => Promise<void>;
  wake: () => void;
  isWakeRequested: () => boolean;
}

export class ServiceLifecycle {
  private stopping = false;
  suspended = () => false;
  get busy() {
    return this.stopping || this.active.size > 0;
  }
  private shutdownPromise?: Promise<boolean>;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private active = new Set<Promise<unknown>>();
  private hooks: Array<() => Promise<unknown> | unknown> = [];

  get isStopping(): boolean {
    return this.stopping;
  }

  onShutdown(hook: () => Promise<unknown> | unknown): void {
    this.hooks.push(hook);
  }

  track<T>(promise: Promise<T>): Promise<T> {
    this.active.add(promise);
    const cleanup = () => {
      this.active.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  // Startup work has no timer to retry it. Call again when the service resumes.
  once(run: () => Promise<unknown>): () => void {
    let pending = true;
    return () => {
      if (!pending || this.stopping || this.suspended()) return;
      pending = false;
      void this.track(run());
    };
  }

  schedule(options: PeriodicTaskOptions): PeriodicTaskHandle {
    let running = false;
    let wakeRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        this.timers.delete(timer);
        timer = undefined;
      }
    };

    const execute = async (): Promise<void> => {
      if (this.stopping || running) return;
      clearTimer();
      running = true;
      wakeRequested = false;
      let nextDelay = options.intervalMs;
      const runPromise = (async () => {
        try {
          if (this.suspended()) return;
          const result = await options.run();
          if (typeof result === "number" && Number.isFinite(result) && result >= 0) {
            nextDelay = result;
          }
        } catch (error) {
          console.error(
            `Periodic task ${options.name} failed`,
            error instanceof Error ? error.message : "unknown",
          );
        }
      })();
      this.track(runPromise);
      await runPromise;
      running = false;
      if (this.stopping) return;
      const delayMs = wakeRequested ? 0 : nextDelay;
      wakeRequested = false;
      timer = setTimeout(() => {
        this.timers.delete(timer!);
        timer = undefined;
        void execute();
      }, delayMs);
      this.timers.add(timer);
    };

    const wake = () => {
      if (this.stopping) return;
      if (running) {
        wakeRequested = true;
        return;
      }
      clearTimer();
      void execute();
    };

    return {
      start: () => execute(),
      wake,
      isWakeRequested: () => wakeRequested,
    };
  }

  shutdown(timeoutMs = 15_000): Promise<boolean> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();

    const hookPromises = this.hooks.map((hook) => Promise.resolve().then(() => hook()));
    // An in-flight tick or HTTP request can register a review while draining.
    const drain = Promise.allSettled(hookPromises).then(async () => {
      while (this.active.size) await Promise.allSettled(this.active);
      return true;
    });

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timeoutTimer = setTimeout(() => resolve(false), timeoutMs);
    });

    this.shutdownPromise = Promise.race([drain, timeout]).finally(() => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    });
    return this.shutdownPromise;
  }
}
