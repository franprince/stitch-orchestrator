import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type API, githubCli } from "./github";
import { builtins, fullName, type Pull, Queue, type Repo } from "./queue";
import { dispatch } from "./review/routine";
import { createSyncer, DEFAULT_SYNC_CONCURRENCY, parseSyncConcurrency } from "./sync";

const allRepos = Object.keys(builtins) as Repo[];
const spies: Array<{ mockRestore(): void }> = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePull(repo: Repo, num: number, shaChar: string, overrides: Partial<Pull> = {}): Pull {
  return {
    number: num,
    title: `${repo} PR #${num}`,
    draft: false,
    created_at: "2026-12-23T00:00:00Z",
    base: { ref: "develop" },
    head: {
      ref: `stitch/pr-${num}`,
      sha: shaChar.repeat(40),
      repo: { full_name: fullName(repo) },
    },
    ...overrides,
  };
}

describe("parseSyncConcurrency", () => {
  test("returns default for missing or invalid values and floors valid positive numbers", () => {
    expect(parseSyncConcurrency(undefined)).toBe(DEFAULT_SYNC_CONCURRENCY);
    expect(parseSyncConcurrency("")).toBe(DEFAULT_SYNC_CONCURRENCY);
    expect(parseSyncConcurrency("0")).toBe(DEFAULT_SYNC_CONCURRENCY);
    expect(parseSyncConcurrency("-3")).toBe(DEFAULT_SYNC_CONCURRENCY);
    expect(parseSyncConcurrency("abc")).toBe(DEFAULT_SYNC_CONCURRENCY);
    expect(parseSyncConcurrency("2")).toBe(2);
    expect(parseSyncConcurrency("3.9")).toBe(3);
  });

  test("README Operación documents SYNC_CONCURRENCY default, fallback, and CLI-only scope", () => {
    const root = join(import.meta.dir, "..");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const match = readme.match(/## Operación\n([\s\S]*?)\n## /);
    expect(match).not.toBeNull();
    const operation = match![1];

    expect(operation).toContain("SYNC_CONCURRENCY");
    expect(operation).toContain("bun run sync");
    expect(operation).toContain("bun run inspect");
    expect(operation).toContain(String(DEFAULT_SYNC_CONCURRENCY));
    expect(operation).toMatch(/paralelo/i);
    expect(operation).toMatch(/secuencial/i);
    expect(operation).toMatch(/inv[aá]lidos/i);
    expect(operation).toMatch(/solo afecta a la CLI.*no al worker/i);

    const mainSrc = readFileSync(join(root, "src/main.ts"), "utf8");
    const serviceSrc = readFileSync(join(root, "src/service.ts"), "utf8");
    const workerSrc = readFileSync(join(root, "src/worker.ts"), "utf8");
    expect(mainSrc).toContain("SYNC_CONCURRENCY");
    expect(serviceSrc).not.toContain("SYNC_CONCURRENCY");
    expect(workerSrc).not.toContain("SYNC_CONCURRENCY");
  });

  test("specs/INDEX.md links the bounded concurrent sync spec with matching default", () => {
    const root = join(import.meta.dir, "..");
    const specsDir = join(root, "specs");
    const index = readFileSync(join(specsDir, "INDEX.md"), "utf8");
    expect(index).not.toMatch(/^(<{7}|={7}|>{7})/m);

    const linkMatch = index.match(/\[[^\]]+\]\(([^)]*bounded-concurrent-sync\/spec\.md)\)/);
    expect(linkMatch).not.toBeNull();

    const slugCells = index
      .split("\n")
      .filter((line) => line.startsWith("| 20"))
      .map((line) => line.split("|")[2]?.trim() ?? "");
    const otherMaxSlugWidth = Math.max(
      ...slugCells
        .filter((cell) => !cell.includes("bounded-concurrent-sync/spec.md"))
        .map((cell) => cell.length),
    );
    expect(linkMatch![0].length).toBeLessThanOrEqual(otherMaxSlugWidth);

    const specRelPath = linkMatch![1];
    const specDir = join(specsDir, dirname(specRelPath));
    expect(existsSync(join(specDir, "spec.md"))).toBe(true);
    expect(existsSync(join(specDir, "implementation_plan.md"))).toBe(true);
    expect(existsSync(join(specDir, "tasks.md"))).toBe(true);

    const spec = readFileSync(join(specDir, "spec.md"), "utf8");
    const defaultMatch = spec.match(/DEFAULT_SYNC_CONCURRENCY\s*=\s*(\d+)/);
    expect(defaultMatch).not.toBeNull();
    expect(Number(defaultMatch![1])).toBe(DEFAULT_SYNC_CONCURRENCY);

    expect(spec).toContain("SYNC_CONCURRENCY");
    expect(spec).toContain("in-memory");
    expect(spec).not.toContain("sync_order");
    expect(spec).not.toContain("beginSync");
    expect(spec).toMatch(/failure|isolation/i);
    expect(spec).toMatch(/order|sequence/i);

    const readme = readFileSync(join(root, "README.md"), "utf8");
    const readmeDefaultMatch = readme.match(/valor por defecto `(\d+)`/);
    expect(readmeDefaultMatch).not.toBeNull();
    expect(Number(readmeDefaultMatch![1])).toBe(DEFAULT_SYNC_CONCURRENCY);
  });
});

describe("bounded concurrent repository sync", () => {
  test("finishes four repos in less than half the time of sequential polling", async () => {
    const latencyMs = 45;
    const makeClient =
      (repo: Repo): API =>
      async () => {
        await Bun.sleep(latencyMs);
        return [makePull(repo, 1, "a")];
      };

    const sequentialQueue = new Queue();
    const sequentialSyncer = createSyncer(sequentialQueue, {
      concurrency: 1,
      client: makeClient,
    });
    const seqStart = performance.now();
    const seqResult = await sequentialSyncer.refresh(allRepos);
    const seqMs = performance.now() - seqStart;

    const concurrentQueue = new Queue();
    const concurrentSyncer = createSyncer(concurrentQueue, {
      concurrency: DEFAULT_SYNC_CONCURRENCY,
      client: makeClient,
    });
    const concStart = performance.now();
    const concResult = await concurrentSyncer.refresh(allRepos);
    const concMs = performance.now() - concStart;

    expect(seqResult.ok).toBe(true);
    expect(concResult.ok).toBe(true);
    expect(concurrentQueue.list()).toHaveLength(allRepos.length);
    expect(concurrentQueue.fresh(allRepos, 60_000)).toBe(true);
    expect(concMs).toBeLessThan(seqMs / 2);
  });

  test("enforces configured concurrency bounds during a poll cycle", async () => {
    const q = new Queue();
    const gates = new Map(allRepos.map((r) => [r, deferred<Pull[]>()]));
    const started: Repo[] = [];
    let active = 0;
    let peak = 0;

    const syncer = createSyncer(q, {
      concurrency: 2,
      client: (repo) => async () => {
        started.push(repo);
        active++;
        peak = Math.max(peak, active);
        try {
          return await gates.get(repo)!.promise;
        } finally {
          active--;
        }
      },
    });

    const refreshPromise = syncer.refresh(allRepos);
    await Bun.sleep(1);
    expect(started).toEqual([allRepos[0], allRepos[1]]);
    expect(peak).toBe(2);

    gates.get(allRepos[0])!.resolve([makePull(allRepos[0], 1, "a")]);
    await Bun.sleep(1);
    expect(started).toEqual([allRepos[0], allRepos[1], allRepos[2]]);
    expect(peak).toBe(2);

    gates.get(allRepos[1])!.resolve([makePull(allRepos[1], 2, "b")]);
    await Bun.sleep(1);
    expect(started).toEqual(allRepos);
    expect(peak).toBe(2);

    gates.get(allRepos[2])!.resolve([makePull(allRepos[2], 3, "c")]);
    gates.get(allRepos[3])!.resolve([makePull(allRepos[3], 4, "d")]);

    const result = await refreshPromise;
    expect(result.ok).toBe(true);
    expect(peak).toBe(2);
    expect(q.list()).toHaveLength(4);
  });

  test("shares the concurrency limiter across overlapping refreshes and individual syncs", async () => {
    const q = new Queue();
    const pending: Array<{ repo: Repo; call: number; gate: ReturnType<typeof deferred<Pull[]>> }> =
      [];
    let started = 0;
    let active = 0;
    let peak = 0;

    const syncer = createSyncer(q, {
      concurrency: 2,
      client: (repo) => async () => {
        const call = ++started;
        active++;
        peak = Math.max(peak, active);
        const gate = deferred<Pull[]>();
        pending.push({ repo, call, gate });
        try {
          return await gate.promise;
        } finally {
          active--;
        }
      },
    });

    const refresh1 = syncer.refresh(allRepos);
    await Bun.sleep(1);
    expect(active).toBe(2);
    expect(peak).toBe(2);

    // Individual sync while refresh1 is saturating the limiter must wait for a slot.
    const single = syncer.sync(allRepos[0]);
    await Bun.sleep(1);
    expect(active).toBe(2);
    expect(peak).toBe(2);

    // A second overlapping refresh must also share the same coordinator limiter.
    const refresh2 = syncer.refresh(allRepos);
    await Bun.sleep(1);
    expect(active).toBe(2);
    expect(peak).toBe(2);

    const totalExpected = allRepos.length * 2 + 1;
    let resolved = 0;
    while (resolved < totalExpected) {
      const next = pending.shift();
      expect(next).toBeDefined();
      next!.gate.resolve([makePull(next!.repo, next!.call, "a")]);
      resolved++;
      await Bun.sleep(1);
      expect(peak).toBeLessThanOrEqual(2);
    }

    const [res1, res2, singleRes] = await Promise.all([refresh1, refresh2, single]);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(singleRes.count).toBe(1);
    expect(started).toBe(totalExpected);
    expect(active).toBe(0);
    expect(peak).toBe(2);
    expect(q.list()).toHaveLength(allRepos.length);
  });

  test("isolates repo failures so other repos update and health flips unhealthy", async () => {
    const q = new Queue();
    const pollMs = 900_000;
    // Seed a prior healthy state across all four repositories.
    for (const r of allRepos) q.replace(r, [makePull(r, 1, "1")]);
    expect(q.fresh(allRepos, 2 * pollMs)).toBe(true);

    const errors: Array<{ repo: Repo; error: unknown }> = [];
    const failingRepo = allRepos[1];
    const syncer = createSyncer(q, {
      concurrency: DEFAULT_SYNC_CONCURRENCY,
      onError: (repo, error) => errors.push({ repo, error }),
      client: (repo) => async () => {
        await Bun.sleep(10);
        if (repo === failingRepo) throw Error("simulated GitHub timeout");
        return [makePull(repo, 2, "2")];
      },
    });

    const refreshResult = await syncer.refresh(allRepos);
    const healthy = refreshResult.ok && q.fresh(allRepos, 2 * pollMs);

    expect(refreshResult.ok).toBe(false);
    expect(healthy).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0].repo).toBe(failingRepo);

    const jobsByRepo = new Map(q.list().map((j) => [j.repo, j]));
    for (const r of allRepos) {
      if (r === failingRepo) {
        // Prior snapshot is preserved for the failed repo.
        expect(jobsByRepo.get(r)?.sha).toBe("1".repeat(40));
      } else {
        // Remaining three repositories updated to the new snapshot.
        expect(jobsByRepo.get(r)?.sha).toBe("2".repeat(40));
      }
    }
  });

  test("githubCli defaults to 30s timeout and aborts stalled refreshes safely", async () => {
    const timeoutSpy = spyOn(AbortSignal, "timeout");
    spies.push(timeoutSpy);

    const realSpawn = Bun.spawn;
    const cli: { spawn: (...args: Parameters<typeof realSpawn>) => ReturnType<typeof realSpawn> } =
      Bun;
    const spawnSpy = spyOn(cli, "spawn").mockImplementation((_args, opts) =>
      realSpawn(["echo", "[]"], opts),
    );
    spies.push(spawnSpy);

    expect(await githubCli(allRepos[0])("pulls?state=open")).toEqual([]);
    expect(timeoutSpy).toHaveBeenCalledWith(30000);
    spawnSpy.mockRestore();
    timeoutSpy.mockRestore();

    // Now simulate a hung CLI subprocess on one repo with a short test timeout.
    spies.push(
      spyOn(cli, "spawn").mockImplementation((_args, opts) => realSpawn(["sleep", "30"], opts)),
    );

    const q = new Queue();
    const stalledRepo = allRepos[0];
    const errors: Array<{ repo: Repo; message: string }> = [];
    const syncer = createSyncer(q, {
      concurrency: DEFAULT_SYNC_CONCURRENCY,
      onError: (repo, error) =>
        errors.push({ repo, message: error instanceof Error ? error.message : String(error) }),
      client: (repo) =>
        repo === stalledRepo
          ? githubCli(repo, 80)
          : async () => {
              await Bun.sleep(10);
              return [makePull(repo, 10, "e")];
            },
    });

    const start = performance.now();
    const result = await syncer.refresh(allRepos);
    const elapsed = performance.now() - start;

    expect(result.ok).toBe(false);
    expect(elapsed).toBeLessThan(2000);
    expect(errors).toEqual([
      { repo: stalledRepo, message: "GET pulls gh api killed or timed out" },
    ]);
    const expectedRepos = allRepos.filter((r) => r !== stalledRepo).sort();
    const syncedRepos = q
      .list()
      .map((j) => j.repo)
      .sort();
    expect(syncedRepos).toEqual(expectedRepos);
  });

  test("keeps pull-request pagination sequential within each synced repo", async () => {
    const q = new Queue();
    const pagesSeen = new Map<Repo, number[]>();
    const activePages = new Map<Repo, number>();
    const peakPages = new Map<Repo, number>();

    const filler = (repo: Repo): Pull => ({
      ...makePull(repo, 999, "f"),
      head: { ref: "feat/not-stitch", sha: "f".repeat(40), repo: { full_name: fullName(repo) } },
    });

    const syncer = createSyncer(q, {
      concurrency: DEFAULT_SYNC_CONCURRENCY,
      client: (repo) => async (path) => {
        const page = Number(new URL("https://api.github.com/" + path).searchParams.get("page"));
        const cur = (activePages.get(repo) ?? 0) + 1;
        activePages.set(repo, cur);
        peakPages.set(repo, Math.max(peakPages.get(repo) ?? 0, cur));
        pagesSeen.set(repo, [...(pagesSeen.get(repo) ?? []), page]);

        await Bun.sleep(10);
        activePages.set(repo, (activePages.get(repo) ?? 1) - 1);

        if (repo === allRepos[0]) {
          if (page === 1) return Array.from({ length: 100 }, () => filler(repo));
          if (page === 2) return [makePull(repo, 1, "a"), ...Array(99).fill(filler(repo))];
          return [makePull(repo, 2, "b")];
        }
        if (repo === allRepos[1]) {
          if (page === 1) return Array.from({ length: 100 }, () => filler(repo));
          return [makePull(repo, 3, "c")];
        }
        return [makePull(repo, 4, "d")];
      },
    });

    const result = await syncer.refresh(allRepos);
    expect(result.ok).toBe(true);
    for (const r of allRepos) {
      expect(peakPages.get(r)).toBe(1);
    }
    expect(pagesSeen.get(allRepos[0])).toEqual([1, 2, 3]);
    expect(pagesSeen.get(allRepos[1])).toEqual([1, 2]);
    expect(pagesSeen.get(allRepos[2])).toEqual([1]);
    expect(pagesSeen.get(allRepos[3])).toEqual([1]);
    expect(q.list()).toHaveLength(5);
  });

  test("serializes commits and prevents stale overwrites on overlapping syncs", async () => {
    const q = new Queue();
    const target = allRepos[0];
    const slowGate = deferred<Pull[]>();
    const fastGate = deferred<Pull[]>();
    let targetCalls = 0;

    const syncer = createSyncer(q, {
      concurrency: DEFAULT_SYNC_CONCURRENCY,
      client: (repo) => async () => {
        if (repo !== target) return [makePull(repo, 1, "a")];
        targetCalls++;
        return targetCalls === 1 ? slowGate.promise : fastGate.promise;
      },
    });

    const bgRefresh = syncer.refresh(allRepos);
    await Bun.sleep(1);

    // On-demand sync starts while background refresh is still in flight.
    const onDemand = syncer.sync(target);
    await Bun.sleep(1);

    // On-demand sync finishes first with fresh SHA.
    fastGate.resolve([makePull(target, 1, "2")]);
    const onDemandRes = await onDemand;
    expect(onDemandRes.committed).toBe(true);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("2".repeat(40));

    // Background refresh finishes later with stale SHA and must NOT overwrite fresh data.
    slowGate.resolve([makePull(target, 1, "1")]);
    const bgRes = await bgRefresh;
    expect(bgRes.ok).toBe(true);
    expect(bgRes.results.find((r) => r.repo === target)?.committed).toBe(false);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("2".repeat(40));

    // Manual dispatch still works on the fresh snapshot under the global single-session lock.
    const mockFetch = (async () =>
      Response.json({ claude_code_session_id: "cse_sync_1" })) as unknown as typeof fetch;
    const session = await dispatch(q, target, 1, "2".repeat(40), "trig_test", "tok", mockFetch);
    expect(session).toBe("cse_sync_1");
    expect(() => q.claim(allRepos[1], 1, "a".repeat(40))).toThrow();
  });

  test("a failed newer sync does not prevent an older in-flight sync from committing", async () => {
    const q = new Queue();
    const target = allRepos[0];
    const olderGate = deferred<Pull[]>();
    const newerGate = deferred<Pull[]>();
    let calls = 0;

    const syncer = createSyncer(q, {
      client: () => async () => {
        calls++;
        return calls === 1 ? olderGate.promise : newerGate.promise;
      },
    });

    const older = syncer.sync(target);
    await Bun.sleep(1);
    const newer = syncer.sync(target);
    await Bun.sleep(1);

    newerGate.reject(Error("network glitch"));
    await expect(newer).rejects.toThrow("network glitch");

    olderGate.resolve([makePull(target, 7, "7")]);
    const res = await older;
    expect(res.committed).toBe(true);
    expect(q.list()).toHaveLength(1);
    expect(q.list()[0].sha).toBe("7".repeat(40));
  });

  test("handles concurrent multi-connection SQLite commits without SQLITE_BUSY", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stitch-sync-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "queue.sqlite");

    const bgQueue = new Queue(dbPath);
    const cliQueue = new Queue(dbPath);
    try {
      const firstHalf = allRepos.slice(0, 2);
      const secondHalf = allRepos.slice(2);

      const bgSyncer = createSyncer(bgQueue, {
        concurrency: DEFAULT_SYNC_CONCURRENCY,
        client: (repo) => async () => {
          await Bun.sleep(5);
          return [makePull(repo, 1, "a")];
        },
      });

      const cliSyncer = createSyncer(cliQueue, {
        concurrency: DEFAULT_SYNC_CONCURRENCY,
        client: (repo) => async () => {
          await Bun.sleep(5);
          return [makePull(repo, 2, "b")];
        },
      });

      const [bgResult, cliResult] = await Promise.all([
        bgSyncer.refresh(firstHalf),
        cliSyncer.refresh(secondHalf),
      ]);
      expect(bgResult.ok).toBe(true);
      expect(cliResult.ok).toBe(true);

      // Both connections observe all synced repositories and zero SQLITE_BUSY errors occurred.
      expect(bgQueue.list()).toHaveLength(allRepos.length);
      expect(cliQueue.list()).toHaveLength(allRepos.length);
      for (const r of firstHalf) {
        expect(cliQueue.list().find((j) => j.repo === r)?.sha).toBe("a".repeat(40));
      }
      for (const r of secondHalf) {
        expect(bgQueue.list().find((j) => j.repo === r)?.sha).toBe("b".repeat(40));
      }
    } finally {
      bgQueue.db.close();
      cliQueue.db.close();
    }
  });

  test("orders same-millisecond overlapping syncs in memory in one coordinator", async () => {
    const q = new Queue();
    const target = allRepos[0];
    const fixedNow = 1_800_000_000_000;
    spies.push(spyOn(Date, "now").mockReturnValue(fixedNow));

    const gates = [deferred<Pull[]>(), deferred<Pull[]>(), deferred<Pull[]>(), deferred<Pull[]>()];
    let call = 0;
    const syncer = createSyncer(q, {
      concurrency: DEFAULT_SYNC_CONCURRENCY,
      client: () => async () => gates[call++].promise,
    });

    // Reverse order within the same millisecond: newer finishes first, older finishes second.
    const olderSync = syncer.sync(target);
    await Bun.sleep(1);
    const newerSync = syncer.sync(target);
    await Bun.sleep(1);

    gates[1].resolve([makePull(target, 10, "b")]);
    expect((await newerSync).committed).toBe(true);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("b".repeat(40));

    gates[0].resolve([makePull(target, 10, "a")]);
    expect((await olderSync).committed).toBe(false);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("b".repeat(40));

    // Normal order within the same millisecond must still let the newer sync prevail.
    const first = syncer.sync(target);
    await Bun.sleep(1);
    const second = syncer.sync(target);
    await Bun.sleep(1);

    gates[2].resolve([makePull(target, 11, "c")]);
    expect((await first).committed).toBe(true);
    gates[3].resolve([makePull(target, 11, "d")]);
    expect((await second).committed).toBe(true);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("d".repeat(40));
  });

  test("commits a newer sync even when the system clock steps backward", async () => {
    const q = new Queue();
    const target = allRepos[0];
    let clock = 1_800_000_010_000;
    spies.push(spyOn(Date, "now").mockImplementation(() => clock));
    let call = 0;

    const syncer = createSyncer(q, {
      client: () => async () => {
        call++;
        return [makePull(target, call, call === 1 ? "1" : "2")];
      },
    });

    const first = await syncer.sync(target);
    expect(first.committed).toBe(true);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("1".repeat(40));

    // Clock steps backward before the second sync starts.
    clock = 1_800_000_005_000;
    const second = await syncer.sync(target);
    expect(second.committed).toBe(true);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("2".repeat(40));
  });

  test("preserves Queue schema and write count without extra ordering tables", async () => {
    const q = new Queue();
    const target = allRepos[0];
    const tables = () =>
      q.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
    const totalChanges = () =>
      q.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;

    expect(tables()).toEqual(["jobs", "syncs"]);

    const olderGate = deferred<Pull[]>();
    const newerGate = deferred<Pull[]>();
    let calls = 0;
    const syncer = createSyncer(q, {
      client: () => async () => {
        calls++;
        return calls === 1 ? olderGate.promise : newerGate.promise;
      },
    });

    const beforeSync = totalChanges();
    const older = syncer.sync(target);
    await Bun.sleep(1);
    const newer = syncer.sync(target);
    await Bun.sleep(1);

    newerGate.resolve([makePull(target, 30, "b")]);
    expect((await newer).committed).toBe(true);
    // 0 deactivated rows + 1 inserted job + 1 syncs upsert = 2 changes (no extra ordering table).
    expect(totalChanges() - beforeSync).toBe(2);

    olderGate.resolve([makePull(target, 30, "a")]);
    expect((await older).committed).toBe(false);
    expect(totalChanges() - beforeSync).toBe(2);
    expect(tables()).toEqual(["jobs", "syncs"]);
    expect(q.list().find((j) => j.repo === target)?.sha).toBe("b".repeat(40));
  });
});
