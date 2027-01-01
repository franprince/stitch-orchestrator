import { expect, test } from "bun:test";
import { GITHUB_OWNER } from "./config";
import { registeredProject } from "./fixtures/project";
import { type API, batchPublisher } from "./github";
import { confirmChecks, pendingChecks } from "./loop-checks";
import { managedWorkflow } from "./managed-ci";
import { claimGroup, declineThermal, releaseGroup, requests } from "./pc-queue";
import { bookmarkGroupStatus } from "./pc-status";
import {
  type Approved,
  combinedTree,
  compatible,
  hasReviewTurn,
  ProjectBatch,
  separateMs,
} from "./project-batch";
import { recordSourceCheck } from "./project-evidence";
import { occupiedSlots, projectUsage, reserveProject } from "./project-planner";
import { absentSelection, publishSelection, unconfirmedSelection } from "./project-publication";
import { removeProjects } from "./project-registry";
import { fullName, Queue } from "./queue";
import { ReviewControls } from "./quota";
import { LoopEffects } from "./review/receipts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const base = sha(1),
  head = sha(98),
  repo = "bookmark-save",
  origin = { full_name: fullName(repo), private: true };
const workflow = Buffer.from(
  await Bun.file(new URL("./review/pc/stitch-ci.yml", import.meta.url)).text(),
).toString("base64");
function fixture() {
  const { db } = new Queue();
  const completed = new Date(Date.now() - 1000).toISOString();
  const effects = new LoopEffects(db);
  const calls: string[] = [];
  let branch = "";
  const config = {
    live: true,
    refused: false,
    attempt: 1,
    runner: "",
    changed: false,
    more: false,
    merge: true,
    base,
    job: "queued",
    step: "Run project checks",
    review: false,
    ready: true,
    badCommit: false,
    stale: new Set<number>(),
    onPull: undefined as ((n: number, pull: any) => void) | undefined,
  };
  let pullReads = 0;
  const heads = new Map([
    [8, sha(8)],
    [9, sha(9)],
  ]);
  const offers: Approved[] = [8, 9].map((n) => ({
    item: {
      pr: n,
      head_sha: sha(n),
      paths: ["src/" + n + ".ts"],
      lines: 10,
      branch: "stitch/source-" + n,
    },
    base,
    check: async () =>
      config.ready
        ? { mergeable: true, merge_commit_sha: sha(n + 10), head: { sha: sha(n) } }
        : undefined,
  }));
  const api: API = async (path, method = "GET", data: any) => {
    if (method !== "GET") calls.push(method + " " + path);
    if (path === "branches/develop") return { commit: { sha: config.base } };
    if (path === "git/commits/" + base) return { sha: base, tree: { sha: sha(2) } };
    for (const n of [8, 9]) {
      if (path === "git/commits/" + sha(n + 10))
        return {
          sha: sha(n + 10),
          parents: [
            { sha: config.stale.has(n) ? sha(22) : config.changed ? head : base },
            { sha: sha(n) },
          ],
          tree: { sha: sha(n + 20) },
        };
      if (path === "git/trees/" + sha(n + 20) + "?recursive=1") {
        const blob = { type: "blob", mode: "100644", path: "src/" + n + ".ts", sha: sha(n + 100) };
        return {
          sha: sha(n + 20),
          truncated: false,
          tree: config.more ? [blob, { ...blob, path: ".github/workflows/ci.yml" }] : [blob],
        };
      }
    }
    if (path === "git/trees/" + sha(2) + "?recursive=1")
      return { sha: sha(2), tree: [], truncated: false };
    if (path === "git/trees") {
      expect(data.tree.map((b: any) => b.path)).toEqual(["src/8.ts", "src/9.ts"]);
      expect(data.base_tree).toBe(sha(2));
      return { sha: sha(3) };
    }
    if (path === "git/commits") {
      expect(data.parents).toEqual([base, sha(8), sha(9)]);
      return {
        sha: head,
        tree: { sha: sha(3) },
        parents: (config.badCommit ? [...data.parents].reverse() : data.parents).map(
          (sha: string) => ({ sha }),
        ),
      };
    }
    if (path.startsWith("contents/"))
      return { type: "file", sha: sha(4), encoding: "base64", content: workflow };
    if (path === "git/refs") {
      expect(data.sha).toBe(head);
      expect(data.ref).toMatch(/^refs\/heads\/stitch\/integration-[a-f0-9]{32}$/);
      branch = data.ref.slice("refs/heads/".length);
      return { ref: data.ref, object: { sha: head } };
    }
    if (path === "git/ref/heads/" + branch) return { object: { sha: head } };
    if (path === "pulls" || path === "pulls/20") {
      if (method === "PATCH") return { state: "closed" };
      const pull = {
        number: 20,
        head: { ref: branch, sha: head, repo: { ...origin } },
        base: { ref: "develop", sha: base, repo: { ...origin } },
        user: { login: GITHUB_OWNER },
        merged: false,
        mergeable: true,
        mergeable_state: "clean",
        draft: false,
        state: "open",
        labels: [],
      };
      if (path === "pulls/20") {
        pullReads += 1;
        config.onPull?.(pullReads, pull);
      }
      return pull;
    }
    if (path.startsWith("actions/workflows?"))
      return { total_count: 1, workflows: [{ path: managedWorkflow, state: "active" }] };
    const run = {
      id: 40,
      path: managedWorkflow,
      event: "pull_request",
      head_repository: origin,
      head_sha: head,
      head_branch: branch,
      run_attempt: config.attempt,
      actor: { login: GITHUB_OWNER },
      triggering_actor: { login: GITHUB_OWNER },
      status: ["queued", "in_progress"].includes(config.job) ? config.job : "completed",
      conclusion: ["queued", "in_progress"].includes(config.job) ? null : config.job,
      pull_requests: [{ number: 20, head: { sha: head }, base: { ref: "develop", sha: base } }],
    };
    if (path.startsWith("actions/runs?")) return { total_count: 1, workflow_runs: [run] };
    if (path.startsWith("actions/runs/40/"))
      return {
        total_count: 1,
        jobs: [
          {
            id: 49 + config.attempt,
            runner_name: config.runner,
            completed_at: completed,
            run_id: 40,
            run_attempt: config.attempt,
            head_sha: head,
            name: "Stitch verify",
            status: run.status,
            conclusion: run.conclusion,
            check_run_url: "https://api.github.com/repos/" + fullName(repo) + "/check-runs/50",
            labels: config.refused ? ["ubuntu-24.04"] : ["stitch-direct-40"],
            runner_id: run.conclusion && !config.refused ? 23 : 0,
            steps:
              run.conclusion && !config.refused
                ? [
                    {
                      name: config.step,
                      conclusion: run.conclusion,
                      started_at: "2026-12-01T00:00:00Z",
                      completed_at: "2026-12-01T00:05:00Z",
                    },
                  ]
                : [],
          },
        ],
      };
    if (path.includes("check-runs?")) return { total_count: 0, check_runs: [] };
    if (path.includes("/reviews?") && config.review)
      return [{ id: 1, user: { login: "reviewer" }, state: "CHANGES_REQUESTED" }];
    if (path.includes("/reviews?") || path.includes("comments?") || path.includes("statuses?"))
      return [];
    if (path === "pulls/20/merge") {
      expect(data).toEqual({ sha: head, merge_method: "merge" });
      return { merged: true, sha: sha(100) };
    }
    throw Error("unexpected " + path);
  };
  const boot = (now = 1) =>
    new ProjectBatch(
      db,
      effects,
      repo,
      "w",
      5,
      () => config.live,
      () => api,
      () => Object.assign(api, { confirmGreen: async () => config.merge }),
      now,
    );
  const tick = async (n = 2, now = 1) => {
    const group = boot(now);
    for (const item of offers.slice(0, n)) group.offer(item);
    await group.advance(heads);
  };
  return { db, calls, config, heads, offers, boot, tick, api };
}
test("grouped GitHub trees preserve each screened blob before creation", async () => {
  const { api, offers } = fixture();
  const item = offers[0].item;
  const path = "scripts/calc.ts";
  item.paths = [path];
  let writes = 0;
  const changed: API = async (route, method, data) => {
    if (route === "git/trees") {
      writes++;
      return { sha: sha(3) };
    }
    const result = await api(route, method, data);
    if (route === "git/trees/" + sha(28) + "?recursive=1") result.tree[0].path = path;
    return result;
  };
  expect(compatible(offers, 2)).toEqual([offers[1]]);
  item.screenedBlobs = { [path]: sha(999) };
  expect(await combinedTree(changed, offers)).toBeUndefined();
  expect(writes).toBe(0);
  item.screenedBlobs = { [path]: sha(108) };
  expect(compatible(offers, 2)).toEqual(offers);
  expect(await combinedTree(changed, offers)).toBe(sha(3));
  expect(writes).toBe(1);
});

test("select compatible reviewed heads first; a restart dispatches the one combined job and merges only after real checks", async () => {
  const s = fixture();
  const [first, second] = s.offers;
  expect(
    compatible([first, { ...second, item: { ...second.item, paths: first.item.paths } }], 5),
  ).toEqual([first]);
  expect(compatible([first, { ...second, base: sha(99) }], 5)).toEqual([first]);
  expect(compatible(s.offers, 1)).toEqual([first]);
  await s.tick(1);
  expect(s.calls).toEqual([]);
  await s.tick();
  expect(s.calls).toEqual(["POST git/trees", "POST git/commits", "POST git/refs", "POST pulls"]);
  await s.tick();
  expect(s.db.query("SELECT pr,pc FROM loop_pc").get()).toEqual({
    pr: 20,
    pc: JSON.stringify({ run: 40, attempt: 1, checkIds: [50], direct: true }),
  });
  s.config.job = "success";
  await s.tick(1);
  s.config.review = true;
  await s.tick();
  s.config.review = false;
  s.config.ready = false;
  await s.tick();
  expect(s.calls).toHaveLength(4);
  s.config.ready = true;
  await s.tick();
  expect(s.calls.slice(4)).toEqual(["PUT pulls/20/merge"]);
});
test("stale members and failed jobs close only the owned integration, and a real failure splits the batch", async () => {
  for (const mode of ["changed", "base", "failure"]) {
    const s = fixture();
    await s.tick();
    await s.tick();
    if (mode === "changed") s.heads.set(8, sha(33));
    if (mode === "base") s.config.base = sha(44);
    if (mode === "failure") s.config.job = "failure";
    await s.tick();
    expect(s.calls.slice(4)).toEqual(["PATCH pulls/20"]);
    expect(!!s.boot().solo(8, sha(8))).toBe(mode === "failure");
    expect(!!s.boot().solo(9, sha(9))).toBeFalse();
  }
});
test("a failed dependency installation releases the group without crediting tests", async () => {
  const s = fixture();
  await s.tick();
  await s.tick();
  s.config.step = "Install media test dependencies";
  s.config.job = "failure";
  await s.tick();
  expect(s.calls.slice(4)).toEqual(["PATCH pulls/20"]);
  expect(s.boot().solo(8, sha(8))).toBeTrue();
});
test("a mismatch in the merge parents, extra files, pauses and missing approval prevent publication", async () => {
  for (const mode of ["changed", "more", "ready", "live"] as const) {
    const s = fixture();
    s.config[mode] = !s.config[mode];
    await s.tick();
    expect(s.calls).toEqual([]);
  }
  const s = fixture();
  await s.tick(1);
  await s.tick(1, 300001);
  expect(s.boot().solo(8, sha(8))).toBeTrue();
});
test("only a matching fresh offer can reuse time spent collecting before an interruption", async () => {
  for (const mode of ["same", "busy", "unmatched", "head", "base", "lost", "pair"]) {
    const s = fixture();
    const first = s.offers[0];
    if (mode === "lost") {
      const interrupted = s.boot();
      interrupted.offer(first);
      interrupted.rememberCollection();
    } else await s.tick(1);
    const later = 20 * 60000;
    if (mode === "busy" || mode === "unmatched")
      await s.boot(later).advance(s.heads, undefined, mode === "busy");
    const next = s.boot(later + 60000);
    const revision = mode === "head" ? sha(18) : sha(8);
    s.heads.set(8, revision);
    expect(next.readyToSelect).toBeFalse();
    next.offer({
      ...first,
      item: { ...first.item, head_sha: revision },
      base: mode === "base" ? sha(19) : base,
    });
    if (mode === "pair") next.offer(s.offers[1]);
    const ready = ["same", "busy", "lost", "pair"].includes(mode);
    expect(next.readyToSelect, mode).toBe(ready);
    await next.advance(s.heads);
    expect(s.boot().solo(8, revision), mode).toBe(ready && mode !== "pair");
    expect(s.boot().integrating, mode).toBe(mode === "pair");
    if (mode !== "pair") expect(s.calls).toEqual([]);
  }
});

test("the integration writer cannot update source refs, publish to another base or merge", () => {
  const api = batchPublisher(repo, "a".repeat(32));
  for (const path of ["git/refs", "pulls", "pulls/8/merge", "git/refs/heads/develop"])
    expect(() =>
      api(path, "POST", { ref: "refs/heads/develop", sha: head, base: "main" }),
    ).toThrow();
});

test("a large first candidate cannot displace two compatible smaller PRs", () => {
  const s = fixture();
  const first = s.offers[0];
  const big = { ...first, item: { ...first.item, pr: 10, head_sha: sha(10), lines: 1900 } };
  expect(compatible([big, ...s.offers], 4)).toEqual(s.offers);
});

test("an individual billing wait must yield before an independent group can start", async () => {
  const s = fixture();
  s.heads.set(10, sha(10));
  const waiting = s.boot();
  waiting.individual(10, sha(10));
  await waiting.advance(s.heads);
  expect(s.boot().solo(10, sha(10))).toBeTrue();
  await s.tick(1);
  expect(s.calls).toEqual([]);
  expect(s.boot().priority(8, sha(8))).toBeFalse();
  await s.tick();
  expect(s.calls).toEqual([]);
  s.boot().releasePassive(10, sha(10));
  await s.tick();
  expect(s.calls).toEqual(["POST git/trees", "POST git/commits", "POST git/refs", "POST pulls"]);
  expect(s.boot().solo(10, sha(10))).toBeFalse();
  await s.tick();
  s.config.job = "success";
  await s.tick();
  expect(s.calls.at(-1)).toBe("PUT pulls/20/merge");
  expect(s.boot().solo(10, sha(10))).toBeFalse();
});

test("live PC queue survives restarts past one hour, without extending a running job", async () => {
  const hour = 3600000;
  for (const outcome of ["success", "timeout", "stale", "failure", "ceiling"]) {
    const s = fixture();
    await s.tick();
    for (let i = 1; i <= (outcome === "ceiling" ? 48 : 3); i++) await s.tick(2, (i * hour) / 2);
    expect(s.calls).toHaveLength(4);
    if (outcome === "ceiling") await s.tick(2, 24 * hour + 2);
    else if (outcome === "timeout") {
      s.config.job = "in_progress";
      await s.tick(2, 2 * hour);
      await s.tick(2, 2.5 * hour + 1);
    } else {
      if (outcome === "stale") s.heads.set(8, sha(44));
      else s.config.job = outcome;
      await s.tick(2, 2 * hour);
    }
    expect(s.calls.slice(4)).toEqual([
      outcome === "success" ? "PUT pulls/20/merge" : "PATCH pulls/20",
    ]);
  }
});

test("an unstarted hosted attempt can wait for the PC but cannot authorize merge", async () => {
  const s = fixture();
  await s.tick();
  s.config.refused = true;
  s.config.job = "failure";
  for (const minute of [20, 40, 65]) await s.tick(2, minute * 60000);
  expect(s.calls).toHaveLength(4);
  expect(s.db.query("SELECT pc FROM loop_pc WHERE pr=20").get()).toEqual({
    pc: JSON.stringify({ run: 40, attempt: 1, checkIds: [50] }),
  });
  s.config.base = sha(44);
  await s.tick(2, 70 * 60000);
  expect(s.calls.slice(4)).toEqual(["PATCH pulls/20"]);
});

test("description reports distinct Argentine Spanish messages for waiting, active, and separate states", async () => {
  const s = fixture();
  // 1. waiting state (5-minute collection window)
  await s.tick(1, 60_000);
  expect(s.boot(180_000).activeMember(8)).toBeFalse();
  expect(s.boot(180_000).description(8)).toBe(
    "Reuniendo lote · faltan 3 min para integrar o verificar por separado.",
  );
  expect(s.boot(180_000).description(9)).toBeUndefined();

  // 2. active state (integration PR open)
  await s.tick(2, 180_000);
  expect(s.boot(180_000).activeMember(8)).toBeTrue();
  expect(s.boot(180_000).activeMember(9)).toBeTrue();
  expect(s.boot(180_000).activeMember(10)).toBeFalse();
  expect(s.boot(180_000).description(8)).toBe("Lote de 2 PRs. Verificando CI del PR #20.");
  expect(s.boot(180_000).description(9)).toBe("Lote de 2 PRs. Verificando CI del PR #20.");
  await s.tick(2, 180_000);

  // 3. separate state after failure split (45-minute solo fallback)
  s.config.job = "failure";
  await s.tick(2, 240_000);
  expect(s.boot(540_000).activeMember(8)).toBeFalse();
  expect(s.boot(540_000).activeMember(9)).toBeFalse();
  expect(s.boot(540_000).description(8)).toBe(
    "Respaldo individual en curso · quedan 40 min de ventana.",
  );
  expect(s.boot(540_000).description(9)).toBe("En cola de respaldo individual (puesto 2).");
});

test("a verified non-timeout releases the failed group on the next cycle without a rerun", async () => {
  const s = fixture();
  registeredProject(s.db, repo);
  new ReviewControls(s.db);
  await s.tick();
  await s.tick();
  s.config.runner = "stitch-abcdef1234567890";
  s.config.job = "failure";
  await s.tick();
  const [request] = requests(s.db, [repo]);
  if (!("thermalId" in request) || !request.thermalId) throw Error("No thermal inspection");
  expect(request.thermalId).toMatch(/^[a-f0-9]{64}$/);
  expect(s.calls).toHaveLength(4);
  expect(declineThermal(s.db, [repo], request.thermalId)).toBeTrue();
  expect(requests(s.db, [repo])).toEqual([]);
  expect(pendingChecks(s.db, [repo])).toEqual([]);
  await s.tick();
  expect(s.calls.slice(4)).toEqual(["PATCH pulls/20"]);
  expect(s.boot().solo(8, sha(8))).toBeTrue();
});

test("a direct PC timeout keeps the group intact until a real, separately verified retry succeeds", async () => {
  const s = fixture();
  await s.tick();
  await s.tick();
  s.config.runner = "stitch-abcdef1234567890";
  s.config.job = "failure";
  await s.tick();
  expect(s.calls).toHaveLength(4);
  s.config.attempt = 2;
  s.config.job = "queued";
  await s.tick();
  s.config.job = "success";
  await s.tick();
  expect(s.calls).toHaveLength(4);
  const [receipt] = pendingChecks(s.db, [repo]);
  expect(receipt).toMatchObject({ original: { thermal: { run: 40, job: 50 } }, run: 40, job: 51 });
  expect(confirmChecks(s.db, receipt.id)).toBeTrue();
  await s.tick();
  expect(s.calls.slice(4)).toEqual(["PUT pulls/20/merge"]);
});

test("integration commit validation failure throws Unexpected parents", async () => {
  const s = fixture();
  s.config.badCommit = true;
  await expect(s.tick()).rejects.toThrow("Unexpected parents");
  expect(s.calls).toEqual(["POST git/trees", "POST git/commits"]);
});

test("pre-merge re-check enforces head and base repository privacy", async () => {
  for (const field of ["head", "base"] as const) {
    const s = fixture();
    await s.tick();
    await s.tick();
    s.config.job = "success";
    let readsOnMergeTick = 0;
    s.config.onPull = (_n, pull) => {
      readsOnMergeTick += 1;
      if (readsOnMergeTick === 2) pull[field].repo.private = false;
    };
    await s.tick();
    expect(readsOnMergeTick).toBe(2);
    expect(s.calls).toHaveLength(4);
  }
});

test("combinedTree runs base and all 4 offer pipelines concurrently in 4 waves and preserves offer order", async () => {
  const { db } = new Queue();
  const effects = new LoopEffects(db);
  const nums = [11, 12, 13, 14];
  const heads = new Map(nums.map((n) => [n, sha(n)]));
  const postedTrees: any[] = [];
  const waveStarts: string[][] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => {
      release = r;
    });
    return { promise, release };
  };
  let currentWave: string[] = [];
  let pending: Array<() => void> = [];
  const flushWave = () => {
    if (!currentWave.length) return;
    waveStarts.push(currentWave);
    const resolvers = pending;
    currentWave = [];
    pending = [];
    for (const resolve of resolvers) resolve();
  };
  const step = async (label: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    currentWave.push(label);
    const g = gate();
    pending.push(g.release);
    await g.promise;
    inFlight--;
  };

  let checksDone = false;
  const offers: Approved[] = nums.map((n) => ({
    item: {
      pr: n,
      head_sha: sha(n),
      paths: ["src/" + n + ".ts"],
      lines: 10,
      branch: "stitch/source-" + n,
    },
    base,
    check: async () => {
      if (!checksDone) await step("check:" + n);
      return { mergeable: true, merge_commit_sha: sha(n + 100), head: { sha: sha(n) } };
    },
  }));

  const api: API = async (path, method = "GET", data: any) => {
    if (path === "branches/develop") return { commit: { sha: base } };
    if (path === "git/commits/" + base) {
      await step("base-commit");
      return { sha: base, tree: { sha: sha(2) } };
    }
    if (path === "git/trees/" + sha(2) + "?recursive=1") {
      await step("base-tree");
      return {
        sha: sha(2),
        truncated: false,
        tree: [{ type: "blob", mode: "100644", path: "src/existing.ts", sha: sha(900) }],
      };
    }
    for (const n of nums) {
      if (path === "git/commits/" + sha(n + 100)) {
        await step("merge-commit:" + n);
        return {
          sha: sha(n + 100),
          parents: [{ sha: base }, { sha: sha(n) }],
          tree: { sha: sha(n + 200) },
        };
      }
      if (path === "git/trees/" + sha(n + 200) + "?recursive=1") {
        await step("offer-tree:" + n);
        return {
          sha: sha(n + 200),
          truncated: false,
          tree: [
            { type: "blob", mode: "100644", path: "src/existing.ts", sha: sha(900) },
            { type: "blob", mode: "100644", path: "src/" + n + ".ts", sha: sha(n + 300) },
          ],
        };
      }
    }
    if (path === "git/trees" && method === "POST") {
      checksDone = true;
      await step("post-tree");
      postedTrees.push(data);
      return { sha: sha(3) };
    }
    if (path === "git/commits" && method === "POST") {
      return {
        sha: head,
        tree: { sha: sha(3) },
        parents: data.parents.map((s: string) => ({ sha: s })),
      };
    }
    if (path.startsWith("contents/"))
      return { type: "file", sha: sha(4), encoding: "base64", content: workflow };
    if (path === "git/refs" && method === "POST") return { ref: data.ref, object: { sha: head } };
    if (path.startsWith("git/ref/heads/")) return { object: { sha: head } };
    if (path === "pulls" && method === "POST")
      return {
        number: 20,
        head: { ref: data.head, sha: head, repo: origin },
        base: { ref: "develop", sha: base, repo: origin },
      };
    throw Error("unexpected " + method + " " + path);
  };

  const group = new ProjectBatch(
    db,
    effects,
    repo,
    "w-parallel",
    4,
    () => true,
    () => api,
    () => Object.assign(api, { confirmGreen: async () => true }),
    1,
  );
  for (const o of offers) group.offer(o);

  const run = group.advance(heads);
  const waitForPending = async (expected: number) => {
    for (let i = 0; i < 50 && pending.length < expected; i++) await Bun.sleep(1);
    expect(pending.length).toBe(expected);
  };

  // Wave 1: base commit + all 4 offer checks start concurrently.
  await waitForPending(5);
  flushWave();
  // Wave 2: base recursive tree + all 4 merge commits start concurrently.
  await waitForPending(5);
  flushWave();
  // Wave 3: all 4 offer recursive trees start concurrently.
  await waitForPending(4);
  flushWave();
  // Wave 4: POST git/trees after all concurrent reads and ordered diff application.
  await waitForPending(1);
  flushWave();

  await run;

  expect(maxInFlight).toBe(5);
  expect(waveStarts).toHaveLength(4);
  expect(waveStarts[0]).toEqual(["base-commit", "check:11", "check:12", "check:13", "check:14"]);
  expect(waveStarts[1].slice().sort()).toEqual([
    "base-tree",
    "merge-commit:11",
    "merge-commit:12",
    "merge-commit:13",
    "merge-commit:14",
  ]);
  expect(waveStarts[2].slice().sort()).toEqual([
    "offer-tree:11",
    "offer-tree:12",
    "offer-tree:13",
    "offer-tree:14",
  ]);
  expect(waveStarts[3]).toEqual(["post-tree"]);
  expect(postedTrees).toHaveLength(1);
  expect(postedTrees[0]).toEqual({
    base_tree: sha(2),
    tree: nums.map((n) => ({
      path: "src/" + n + ".ts",
      sha: sha(n + 300),
      mode: "100644",
      type: "blob",
    })),
  });
});

test("combinedTree rejects deletions, mode/type switches, overlapping paths, extra files, unchanged paths, and stale bases", async () => {
  type Case =
    | "delete-undeclared"
    | "delete-declared"
    | "mode-next"
    | "type-next"
    | "mode-old"
    | "overlap"
    | "extra-reviewable"
    | "unchanged-declared"
    | "stale-base";
  const cases: Case[] = [
    "delete-undeclared",
    "delete-declared",
    "mode-next",
    "type-next",
    "mode-old",
    "overlap",
    "extra-reviewable",
    "unchanged-declared",
    "stale-base",
  ];
  for (const mode of cases) {
    const { db } = new Queue();
    const effects = new LoopEffects(db);
    const calls: string[] = [];
    const heads = new Map([
      [8, sha(8)],
      [9, sha(9)],
    ]);
    const baseFiles = [
      { type: "blob", mode: "100644", path: "src/base.ts", sha: sha(500) },
      {
        type: "blob",
        mode: mode === "mode-old" ? "100755" : "100644",
        path: "src/8.ts",
        sha: sha(508),
      },
      { type: "blob", mode: "100644", path: "src/9.ts", sha: sha(509) },
    ];
    const offers: Approved[] = [8, 9].map((n) => ({
      item: {
        pr: n,
        head_sha: sha(n),
        paths: ["src/" + n + ".ts"],
        lines: 10,
        branch: "stitch/source-" + n,
      },
      base,
      check: async () => ({
        mergeable: true,
        merge_commit_sha: sha(n + 10),
        head: { sha: sha(n) },
      }),
    }));
    const api: API = async (path, method = "GET") => {
      if (method !== "GET") calls.push(method + " " + path);
      if (path === "branches/develop") return { commit: { sha: base } };
      if (path === "git/commits/" + base) return { sha: base, tree: { sha: sha(2) } };
      if (path === "git/trees/" + sha(2) + "?recursive=1")
        return { sha: sha(2), truncated: false, tree: baseFiles };
      for (const n of [8, 9]) {
        if (path === "git/commits/" + sha(n + 10))
          return {
            sha: sha(n + 10),
            parents: [{ sha: mode === "stale-base" && n === 9 ? sha(999) : base }, { sha: sha(n) }],
            tree: { sha: sha(n + 20) },
          };
        if (path === "git/trees/" + sha(n + 20) + "?recursive=1") {
          const files = baseFiles.map((f) => ({ ...f }));
          const target = files.find((f) => f.path === "src/" + n + ".ts")!;
          if (n === 8) {
            if (mode === "delete-undeclared") {
              target.sha = sha(801);
              return {
                sha: sha(n + 20),
                truncated: false,
                tree: files.filter((f) => f.path !== "src/base.ts"),
              };
            }
            if (mode === "delete-declared") {
              return {
                sha: sha(n + 20),
                truncated: false,
                tree: files.filter((f) => f.path !== "src/8.ts"),
              };
            }
            if (mode === "mode-next") {
              target.sha = sha(801);
              target.mode = "100755";
            } else if (mode === "type-next") {
              target.sha = sha(801);
              target.type = "commit";
            } else if (mode === "mode-old") {
              target.sha = sha(801);
              target.mode = "100644";
            } else if (mode === "extra-reviewable") {
              target.sha = sha(801);
              files.push({ type: "blob", mode: "100644", path: "src/extra.ts", sha: sha(802) });
            } else if (mode === "unchanged-declared") {
              // Leave src/8.ts identical to baseFiles
            } else {
              target.sha = sha(801);
            }
          } else {
            target.sha = sha(901);
            if (mode === "overlap") {
              files.find((f) => f.path === "src/8.ts")!.sha = sha(902);
            }
          }
          return { sha: sha(n + 20), truncated: false, tree: files };
        }
      }
      throw Error("unexpected " + method + " " + path);
    };
    const group = new ProjectBatch(
      db,
      effects,
      repo,
      "w-" + mode,
      4,
      () => true,
      () => api,
      () => Object.assign(api, { confirmGreen: async () => true }),
      1,
    );
    for (const o of offers) group.offer(o);
    await group.advance(heads);
    expect(calls).toEqual([]);
    // Rejection triggers done(true), splitting the batch so member 8 becomes solo.
    const next = new ProjectBatch(
      db,
      effects,
      repo,
      "w-" + mode,
      4,
      () => true,
      () => api,
      () => Object.assign(api, { confirmGreen: async () => true }),
      1,
    );
    expect(next.solo(8, sha(8))).toBeTrue();
  }
});

test("a worker update keeps the first individual turn for review, not approval, across restarts", async () => {
  const s = fixture();
  const now = Date.now();
  s.config.changed = true;
  await s.tick(2, now);
  expect(s.boot(now).solo(8, sha(8))).toBeTrue();
  await new LoopEffects(s.db).once(repo, "loop-update-branch", "w/pr/8", "update", async () =>
    sha(8),
  );
  s.heads.set(8, sha(38));
  await s.tick(0, now + 60000);
  const review = s.boot(now + 120000);
  expect(review.priority(8, sha(38))).toBeTrue();
  expect(review.solo(8, sha(38))).toBeFalse();
  expect(review.solo(9, sha(9))).toBeFalse();
  review.offer(s.offers[0]);
  await review.advance(s.heads);
  const ready = s.boot(now + 180000);
  expect(ready.solo(8, sha(38))).toBeFalse();
  ready.offer({ ...s.offers[0], item: { ...s.offers[0].item, head_sha: sha(38) } });
  await ready.advance(s.heads);
  expect(s.boot(now + 240000).solo(8, sha(38))).toBeTrue();
  expect(s.calls).toEqual([]);
});

test("a missing, uncertain, unrelated or expired update cannot reserve the next turn", async () => {
  for (const mode of ["missing", "unknown", "other", "expired", "pushed", "closed"]) {
    const s = fixture();
    const now = Date.now();
    s.config.changed = true;
    await s.tick(2, now);
    if (mode !== "missing") {
      await new LoopEffects(s.db).once(repo, "loop-update-branch", "w/pr/8", "update", async () => {
        if (mode === "unknown") throw Error("lost");
        return sha(mode === "other" ? 42 : 8);
      });
    }
    s.heads.set(8, sha(38));
    await s.tick(0, now + 60000);
    if (mode === "pushed") s.heads.set(8, sha(39));
    if (mode === "closed") s.heads.delete(8);
    const end = now + (mode === "expired" ? 16 : 2) * 60000;
    await s.tick(0, end);
    expect(s.boot(end).solo(9, sha(9)), mode).toBeTrue();
    expect(s.calls).toEqual([]);
  }
});

test("an unrelated failed combination cannot push an existing individual PR behind the split", async () => {
  const s = fixture();
  s.heads.set(10, sha(10));
  const waiting = s.boot();
  waiting.individual(10, sha(10));
  await waiting.advance(s.heads);
  s.config.changed = true;
  await s.tick();
  expect(s.boot().solo(10, sha(10))).toBeTrue();
  expect(s.calls).toEqual([]);
  s.heads.delete(10);
  await s.tick(0);
  expect(s.boot().solo(8, sha(8))).toBeFalse();
  await s.tick();
  expect(s.boot().solo(8, sha(8))).toBeTrue();
});

test("description and bookmarkGroupStatus distinguish pending review and its 15-minute deadline after a PR update", async () => {
  const s = fixture();
  const now = Date.now();
  s.config.changed = true;
  await s.tick(2, now);
  expect(s.boot(now).solo(8, sha(8))).toBeTrue();

  const effects = new LoopEffects(s.db);
  const receipt = await effects.once(repo, "loop-update-branch", "w/pr/8", "update", async () =>
    sha(8),
  );
  if (receipt.state !== "sent") throw Error("expected sent receipt");
  const reviewUntil = receipt.created + 15 * 60_000;
  s.heads.set(8, sha(38));
  await s.tick(0, receipt.created + 60_000);

  const checkAt = receipt.created + 3 * 60_000;
  const review = s.boot(checkAt);
  expect(review.priority(8, sha(38))).toBeTrue();
  expect(review.solo(8, sha(38))).toBeFalse();
  expect(review.description(8)).toBe(
    "Revisión pendiente tras actualizar · quedan 12 min de turno individual.",
  );
  expect(review.description(9)).toBe("En cola de respaldo individual (puesto 2).");
  expect(bookmarkGroupStatus(s.db, "w")).toEqual({
    separate: {
      members: [8, 9],
      since: receipt.created + 60_000,
      reviewUntil,
      until: reviewUntil,
    },
  });

  // Re-offering the updated head restores solo fallback with the 45-minute window.
  const approvedAt = receipt.created + 4 * 60_000;
  const ready = s.boot(approvedAt);
  ready.offer({ ...s.offers[0], item: { ...s.offers[0].item, head_sha: sha(38) } });
  await ready.advance(s.heads);

  const soloCheck = s.boot(approvedAt + 5 * 60_000);
  expect(soloCheck.solo(8, sha(38))).toBeTrue();
  expect(soloCheck.description(8)).toBe("Respaldo individual en curso · quedan 40 min de ventana.");
  expect(bookmarkGroupStatus(s.db, "w")).toEqual({
    separate: {
      members: [8, 9],
      since: approvedAt,
      until: approvedAt + 45 * 60_000,
    },
  });
});

test("description reports an expired individual turn once reviewUntil is reached before the next worker cycle", async () => {
  const s = fixture();
  const now = Date.now();
  s.config.changed = true;
  await s.tick(2, now);
  expect(s.boot(now).solo(8, sha(8))).toBeTrue();

  const effects = new LoopEffects(s.db);
  const receipt = await effects.once(repo, "loop-update-branch", "w/pr/8", "update", async () =>
    sha(8),
  );
  if (receipt.state !== "sent") throw Error("expected sent receipt");
  const reviewUntil = receipt.created + 15 * 60_000;
  s.heads.set(8, sha(38));
  await s.tick(0, receipt.created + 60_000);

  // Still reserved immediately before the deadline.
  expect(hasReviewTurn(s.db, repo, "w", reviewUntil - 1)).toBeTrue();
  expect(s.boot(reviewUntil - 1).description(8)).toBe(
    "Revisión pendiente tras actualizar · quedan 1 min de turno individual.",
  );

  // At and after expiration (before the next worker advance), allocation already treats the turn as expired.
  for (const at of [reviewUntil, reviewUntil + 60_000]) {
    expect(hasReviewTurn(s.db, repo, "w", at)).toBeFalse();
    const expired = s.boot(at);
    expect(expired.solo(8, sha(38))).toBeFalse();
    expect(expired.description(8)).toBe(
      "Revisión pendiente tras actualizar · turno individual vencido.",
    );
  }

  // On the next worker cycle at expiration, PR #8 drops its turn and PR #9 takes solo fallback.
  await s.tick(0, reviewUntil);
  const next = s.boot(reviewUntil);
  expect(next.description(8)).toBeUndefined();
  expect(next.solo(9, sha(9))).toBeTrue();
  expect(next.description(9)).toBe("Respaldo individual en curso · quedan 45 min de ventana.");
});

test("description contrasts expired 45-minute solo fallback and 15-minute review turn before the next worker cycle", async () => {
  const s = fixture();
  const now = Date.now() - separateMs - 2 * 60_000;
  s.config.changed = true;
  await s.tick(2, now);
  expect(s.boot(now).solo(8, sha(8))).toBeTrue();

  const soloUntil = now + separateMs;

  // Before the 45-minute boundary, allocation still considers the solo turn active.
  expect(hasReviewTurn(s.db, repo, "w", soloUntil - 1)).toBeTrue();
  expect(s.boot(soloUntil - 1).description(8)).toBe(
    "Respaldo individual en curso · quedan 1 min de ventana.",
  );

  // At and after the 45-minute boundary (before the next worker cycle), allocation already treats the turn as expired.
  for (const at of [soloUntil, soloUntil + 1, soloUntil + 60_000]) {
    expect(hasReviewTurn(s.db, repo, "w", at)).toBeFalse();
    const expired = s.boot(at);
    expect(expired.description(8)).toBe("Respaldo individual · ventana vencida.");
    expect(expired.description(9)).toBe("En cola de respaldo individual (puesto 2).");
  }

  // Next worker cycle drops expired PR #8 and hands solo fallback to PR #9.
  const handoffAt = soloUntil + 1;
  await s.tick(0, handoffAt);
  const handoff = s.boot(handoffAt);
  expect(handoff.description(8)).toBeUndefined();
  expect(handoff.solo(9, sha(9))).toBeTrue();
  expect(hasReviewTurn(s.db, repo, "w", handoffAt)).toBeTrue();
  expect(handoff.description(9)).toBe("Respaldo individual en curso · quedan 45 min de ventana.");

  // Contrast with a 15-minute pending-review turn on PR #9 after an update receipt.
  const effects = new LoopEffects(s.db);
  const receipt = await effects.once(repo, "loop-update-branch", "w/pr/9", "update", async () =>
    sha(9),
  );
  if (receipt.state !== "sent") throw Error("expected sent receipt");
  const reviewUntil = receipt.created + 15 * 60_000;
  s.heads.set(9, sha(39));
  await s.tick(0, receipt.created + 60_000);

  expect(hasReviewTurn(s.db, repo, "w", reviewUntil - 1)).toBeTrue();
  expect(s.boot(reviewUntil - 1).description(9)).toBe(
    "Revisión pendiente tras actualizar · quedan 1 min de turno individual.",
  );

  // At reviewUntil (before the next worker cycle), allocation already treats the review turn as expired.
  expect(hasReviewTurn(s.db, repo, "w", reviewUntil)).toBeFalse();
  expect(s.boot(reviewUntil).description(9)).toBe(
    "Revisión pendiente tras actualizar · turno individual vencido.",
  );

  // Next worker cycle drops the expired review turn.
  await s.tick(0, reviewUntil);
  expect(s.boot(reviewUntil).description(9)).toBeUndefined();
});

test("an outdated GitHub test merge refreshes only selected stale sources and cannot create an integration", async () => {
  for (const mode of ["one", "both", "failed", "paused", "wrong-parent", "individual", "invalid"]) {
    const s = fixture();
    const updates: number[] = [];
    for (const o of s.offers) {
      if (mode !== "one" || o.item.pr === 9) s.config.stale.add(o.item.pr);
      o.refresh = async (previous) => {
        expect(previous).toBe(sha(22));
        updates.push(o.item.pr);
        if (mode === "paused") s.config.live = false;
        return mode !== "failed";
      };
    }
    if (mode === "invalid") s.offers[1].check = async () => undefined;
    if (mode === "wrong-parent")
      s.offers[1].check = async () => ({
        mergeable: true,
        head: { sha: sha(81) },
        merge_commit_sha: sha(19),
      });
    if (mode === "individual") {
      s.heads.set(11, sha(11));
      const first = s.boot();
      first.individual(11, sha(11));
      await first.advance(s.heads);
    }
    await s.tick();
    expect(updates, mode).toEqual(
      mode === "one"
        ? [9]
        : mode === "both"
          ? [8, 9]
          : ["paused", "failed"].includes(mode)
            ? [8]
            : [],
    );
    expect(s.calls).toEqual([]);
    if (mode === "individual") expect(s.boot().solo(11, sha(11))).toBeTrue();
    if (mode === "both") {
      s.heads.set(8, sha(41));
      s.heads.set(9, sha(42));
      await s.tick(0);
      expect(s.calls).toEqual([]);
      expect(s.boot().solo(8, sha(8))).toBeFalse();
      expect(s.boot().solo(8, sha(41))).toBeFalse();
    }
  }
});

test("a single selected for the branch writer keeps its turn after a restart", async () => {
  const s = fixture();
  await s.tick(1);
  const next = s.boot(300001);
  next.offer(s.offers[0]);
  const admitted: number[] = [];
  await next.advance(s.heads, undefined, false, (items) =>
    admitted.push(...items.map((o) => o.item.pr)),
  );
  expect(admitted).toEqual([8]);
  expect(s.boot(300002).solo(8, sha(8))).toBeTrue();
});

test("CI writers accept the same exact combined tree and reject extra edits or changed reviews", async () => {
  for (const change of ["none", "extra", "feedback", "stale"]) {
    const s = fixture();
    s.config.more = change === "extra";
    s.config.review = change === "feedback";
    s.config.changed = change === "stale";
    const api: API = async (path, method, data) => {
      const offer = s.offers.find((o) => path === "pulls/" + o.item.pr);
      if (!offer) return s.api(path, method, data);
      const { item } = offer;
      return {
        ...((await offer.check()) as object),
        number: item.pr,
        state: "open",
        merged: false,
        labels: [],
        draft: false,
        head: { ref: item.branch, sha: item.head_sha, repo: origin },
        base: { ref: "develop", sha: base },
      };
    };
    const id = "d".repeat(32);
    const result = await publishSelection(
      api,
      {
        id,
        started: Date.now(),
        repo,
        state: "awaiting",
        attempt: 1,
        items: s.offers.map((o) => o.item),
        base_sha: base,
      },
      "stitch/integration-" + id,
      () => true,
    );
    if (change === "none") expect(result).toEqual({ head, pr: 20 });
    else {
      expect(result).toBeUndefined();
      expect(s.calls).not.toContain("POST git/refs");
    }
  }
});

test("an approved large source needs no collection window and keeps its turn ahead of newer pairs", async () => {
  const s = fixture();
  const older = {
    ...s.offers[0],
    createdAt: "2026-01-01T00:00:00Z",
    item: { ...s.offers[0].item, pr: 10, head_sha: sha(10), lines: 2534 },
  };
  s.heads.set(10, sha(10));
  const group = s.boot(1);
  for (const o of s.offers) group.offer({ ...o, createdAt: "2026-02-01T00:00:00Z" });
  group.offer(older);
  expect(group.readyToSelect).toBeTrue();
  await group.advance(s.heads);
  expect(s.boot().solo(10, sha(10))).toBeTrue();
  expect(s.calls).toEqual([]);
});

test("a blocked solo source cannot reclaim its turn while its successor collects a batch", async () => {
  const s = fixture();
  const [first, second] = s.offers;
  const older = { ...first, item: { ...first.item, lines: 1900 } };
  const initial = s.boot(1);
  initial.individual(8, sha(8));
  await initial.advance(s.heads);
  const blocked = s.boot(2);
  blocked.releasePassive(8, sha(8));
  blocked.offer(second);
  await blocked.advance(s.heads);
  for (const now of [3, 300003]) {
    const next = s.boot(now);
    next.offer(older);
    next.offer(second);
    await next.advance(s.heads);
  }
  expect(s.boot().solo(9, sha(9))).toBeTrue();
});

test("queued combined PC jobs keep the repository locked without taking a global turn", async () => {
  const s = fixture();
  registeredProject(s.db, repo);
  registeredProject(s.db, "peer", "other");
  new ReviewControls(s.db);
  s.db.run("UPDATE review_controls SET data=json_set(data,'$.parallelBatches',1)");
  await s.tick();
  await s.tick();
  const usage = projectUsage(s.db);
  expect(usage.locked).toContain(repo);
  expect(occupiedSlots(usage)).toBe(0);
  expect(reserveProject(s.db, repo, "batch", 1)).toBeUndefined();
  expect(reserveProject(s.db, repo, "task", 1)).toBeUndefined();
  const release = reserveProject(s.db, "peer", "batch", 1);
  expect(release).toBeFunction();
  expect(reserveProject(s.db, repo, "loop", 1)).toBeUndefined();
  expect(requests(s.db, [repo])).toEqual([]);
  release?.();
  expect(requests(s.db, [repo])).toMatchObject([{ pr: 20 }]);
  s.db.run("UPDATE loop_pc SET branch='stitch/unrelated' WHERE pr=20");
  expect(requests(s.db, [repo])).toEqual([]);
  expect(occupiedSlots(projectUsage(s.db))).toBe(1);
  s.config.job = "in_progress";
  await s.tick();
  expect(projectUsage(s.db).active).toMatchObject([{ repo, pr: 20 }]);
  expect(reserveProject(s.db, "peer", "batch", 1)).toBeUndefined();
});

async function pickupFixture() {
  const s = fixture();
  registeredProject(s.db, repo);
  registeredProject(s.db, "peer", "other");
  new ReviewControls(s.db);
  s.db.run("UPDATE review_controls SET data=json_set(data,'$.parallelBatches',1)");
  await s.tick();
  await s.tick();
  return s;
}

test("a PC pickup reserves the only turn until completion and rejects stale, duplicate or late pickups", async () => {
  const s = await pickupFixture();
  const id = requests(s.db, [repo])[0].groupOffer!;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  const peer = reserveProject(s.db, "peer", "batch", 1);
  expect(claimGroup(s.db, id, [repo])).toBeNull();
  peer!();
  s.db.run("UPDATE loop_pc SET branch='stitch/wrong' WHERE pr=20");
  expect(claimGroup(s.db, id, [repo])).toBeNull();
  await s.tick();
  const token = claimGroup(s.db, id, [repo])!;
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(claimGroup(s.db, id, [repo])).toBeNull();
  expect(requests(s.db, [repo])).toEqual([]);
  expect(projectUsage(s.db).reserved).toEqual([repo]);
  expect(reserveProject(s.db, "peer", "batch", 1)).toBeUndefined();
  expect(releaseGroup(s.db, id)).toBeFalse();
  s.db.run("UPDATE pc_group_claims SET expires=0");
  const next = claimGroup(s.db, id, [repo])!;
  expect(next).toBeTruthy();
  expect(releaseGroup(s.db, token)).toBeFalse();
  expect(occupiedSlots(projectUsage(s.db))).toBe(1);
  s.config.job = "in_progress";
  await s.tick();
  expect(occupiedSlots(projectUsage(s.db))).toBe(1);
  expect(projectUsage(s.db).active).toMatchObject([{ repo, pr: 20 }]);
  expect(releaseGroup(s.db, next)).toBeTrue();
  expect(reserveProject(s.db, "peer", "batch", 1)).toBeUndefined();
});

test("removing an import preserves its outstanding VM turn until release", async () => {
  const { db } = await pickupFixture();
  const token = claimGroup(db, requests(db, [repo])[0].groupOffer!, [repo])!;
  expect(removeProjects(db, [repo], new Set())).toBeTrue();
  expect(projectUsage(db)).toMatchObject({ active: [], reserved: [repo] });
  expect(reserveProject(db, "peer", "batch", 1)).toBeUndefined();
  expect(releaseGroup(db, token)).toBeTrue();
  expect(reserveProject(db, "peer", "batch", 1)).toBeFunction();
});

test("only a matching VM release signals the worker to refill a turn", async () => {
  const { db } = await pickupFixture();
  const id = requests(db, [repo])[0].groupOffer!;
  const token = claimGroup(db, id, [repo])!;
  const completed = () =>
    db.query<{ n: number }, []>("SELECT sum(completed) n FROM project_registry").get()!.n;
  expect(releaseGroup(db, id)).toBeFalse();
  expect(completed()).toBe(0);
  expect(releaseGroup(db, token)).toBeTrue();
  expect(releaseGroup(db, token)).toBeFalse();
  expect(completed()).toBe(1);
});

test("the entire selection must pass review before combined CI and a confirmed merge release the next PR", async () => {
  const s = fixture();
  const metadata =
    (n: number): API =>
    async (path) => {
      if (path === "pulls/" + n)
        return {
          state: "open",
          number: n,
          labels: [],
          head: { sha: sha(n), ref: "stitch/source-" + n, repo: origin },
          base: { ref: "develop", sha: s.config.base },
          changed_files: 1,
          additions: 5,
          deletions: 5,
        };
      if (path === "pulls/" + n + "/files?per_page=100")
        return [
          {
            filename: "src/" + n + ".ts",
            status: "modified",
            patch: "@@ -1 +1 @@\n-x\n+y",
            additions: 1,
            deletions: 1,
          },
        ];
      throw Error("unexpected preflight");
    };
  const candidates = [8, 9].map((pr) => ({ pr, sha: sha(pr) }));
  const client = (_: string, n: number) => metadata(n);
  const interrupted = fixture();
  await interrupted.boot().select(candidates, client, true);
  interrupted.boot().leaveTurn(9);
  const remaining = interrupted.boot();
  remaining.offer(interrupted.offers[0]);
  const admitted: number[] = [];
  await remaining.advance(interrupted.heads, undefined, false, (items) => {
    admitted.push(...items.map(({ item }) => item.pr));
  });
  expect(admitted).toEqual([]);
  expect(interrupted.boot().turnPRs).toEqual([]);

  await s.boot().select(candidates, client, true);
  expect(s.boot().turnPRs).toEqual([8, 9]);
  await s.tick(1, 301000);
  expect(s.calls).toEqual([]);
  expect(s.boot().mustWait(10)).toBeTrue();
  await s.tick(2, 301001);
  expect(s.calls.at(-1)).toBe("POST pulls");
  await s.tick(2, 301002);
  expect(s.boot().mustWait(10)).toBeTrue();
  expect(await s.boot().select([{ pr: 10, sha: sha(10) }], client, false)).toBe("stale");
  s.config.job = "success";
  await s.tick(2, 301003);
  expect(s.calls.at(-1)).toBe("PUT pulls/20/merge");
  expect(s.boot().turnPRs).toEqual([]);
  s.config.base = sha(100);
  expect(await s.boot().select([{ pr: 10, sha: sha(10) }], client, false)).toBe("selected");
  expect(s.boot().turnPRs).toEqual([10]);
});

test("PR435 a split batch keeps the first individual while its CI is running", async () => {
  const s = fixture();
  await s.tick();
  await s.tick();
  s.config.job = "failure";
  await s.tick();
  const group = s.boot(2);
  group.refreshTurn(s.heads, new Set());
  expect(group.solo(8, sha(8))).toBeTrue();
  expect(await group.select([{ pr: 8, sha: sha(8) }], () => s.api, false)).toBe("selected");
  group.setPending(8, sha(8), "checking", true);
  await group.advance(s.heads);
  const after = s.boot(46 * 60_000);
  after.refreshTurn(s.heads, new Set());
  expect(after.mustWait(9)).toBeTrue();
  expect(hasReviewTurn(s.db, repo, "w", 46 * 60_000)).toBeTrue();
});

test("each abandoned operation gets a reconciliation pass then stops holding the batch", () => {
  const hour = 3600000;
  for (const op of ["reviewing", "checking", "merging", "sourceCI"] as const) {
    const s = fixture();
    s.boot();
    const turn = [8, 9].map((pr) => ({ pr, sha: sha(pr), since: 1 }));
    s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      repo,
      "w",
      JSON.stringify({ turn }),
    ]);
    s.boot(2).setPending(8, sha(8), op, true);
    const poll = (now: number) => {
      const group = s.boot(now);
      group.refreshTurn(s.heads, new Set());
      return group;
    };
    const restart = poll(hour + 2);
    expect(restart.mustWait(10)).toBeTrue();
    if (op === "merging") restart.setPending(8, sha(8), op, true, 2);
    expect(poll(hour + 3).turnPRs).toEqual([]);
  }
});

test("reobserving source CI after a restart protects its peers without renewing a stale review", () => {
  const s = fixture();
  registeredProject(s.db, repo, "w", false);
  s.boot();
  const now = Date.now();
  const turn = [8, 9].map((pr) => ({
    pr,
    sha: sha(pr),
    since: now - 3_600_000,
    ...(pr === 8 ? { reviewing: true, sourceCI: true } : {}),
  }));
  s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ turn })]);
  const poll = (now: number) => {
    const group = s.boot(now);
    group.refreshTurn(s.heads, new Set());
    return group.turnPRs;
  };
  expect(poll(now + 1)).toEqual([8, 9]);
  recordSourceCheck(s.db, repo, 8, sha(8), true);
  expect(poll(now + 2)).toEqual([8, 9]);
  recordSourceCheck(s.db, repo, 8, sha(8), false);
  expect(poll(now + 3)).toEqual([]);
});

function compatibleItems(length: number) {
  return Array.from({ length }, (_, i) => ({
    pr: i + 8,
    head_sha: sha(i + 8),
    paths: ["src/" + i + ".ts"],
    branch: "stitch/task-" + i,
    lines: 10,
  }));
}

test("Loop groups compatible sources through the configured limit while keeping the anchor", () => {
  const list = compatibleItems(16).map((item) => ({ item, base }));
  expect(compatible(list, 15, true)).toEqual(list.slice(0, 15));
  expect(compatible(list, 5, true)).toEqual(list.slice(0, 5));
  list[1].item.paths = list[0].item.paths;
  expect(compatible(list.slice(0, 6), 6, true)).toEqual([list[0], ...list.slice(2, 6)]);
  list[0].item.paths = [];
  expect(compatible(list, 5, true)).toHaveLength(0);
});

test("unconfirmed selections recover through 15 sources with bounded reads and live heads", async () => {
  const items = compatibleItems(15);
  const batch = {
    id: "d".repeat(32),
    started: Date.now() - 300001,
    repo,
    state: "waiting" as const,
    selected: true as const,
    message: unconfirmedSelection,
    attempt: 1,
    items,
    base_sha: base,
  };
  const branch = "stitch/integration-" + batch.id;
  let active = 0,
    peak = 0;
  let changed = false;
  const api: API = async (path) => {
    if (!path.startsWith("pulls/")) return [];
    const n = Number(path.slice(6));
    const item = items[n - 8];
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return {
      number: n,
      state: "open",
      merged: false,
      labels: [],
      draft: false,
      head: { ref: item.branch, sha: changed && n === 22 ? sha(88) : item.head_sha, repo: origin },
      base: { ref: "develop", sha: n === 22 ? sha(55) : base },
    };
  };
  expect(await absentSelection(api, batch, branch)).toBeTrue();
  expect(peak).toBeLessThanOrEqual(5);
  changed = true;
  expect(await absentSelection(api, batch, branch)).toBeFalse();
  changed = false;
  expect(await absentSelection(api, { ...batch, items: [...items, items[0]] }, branch)).toBeFalse();
});
