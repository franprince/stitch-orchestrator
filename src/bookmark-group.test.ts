import { expect, test } from "bun:test";
import { type Approved, BookmarkGroup, compatible } from "./bookmark-group";
import { GITHUB_OWNER } from "./config";
import { type API, bookmarkPublisher } from "./github";
import { confirmChecks, pendingChecks } from "./loop-checks";
import { LoopEffects } from "./loop-effects";
import { managedWorkflow } from "./managed-ci";
import { fullName, Queue } from "./queue";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const base = sha(1),
  head = sha(98),
  repo = "bookmark-save",
  origin = { full_name: fullName(repo), private: true };
const workflow = Buffer.from(
  await Bun.file(new URL("../tools/pc-ci/stitch-ci.yml", import.meta.url)).text(),
).toString("base64");
function fixture() {
  const { db } = new Queue();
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
    review: false,
    ready: true,
    badCommit: false,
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
          parents: [{ sha: config.changed ? head : base }, { sha: sha(n) }],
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
            completed_at: new Date(Date.now() - 1000).toISOString(),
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
                      name: "Run project checks",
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
    new BookmarkGroup(
      db,
      effects,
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
  return { db, calls, config, heads, offers, boot, tick };
}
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
test("the integration writer cannot update source refs, publish to another base or merge", () => {
  const api = bookmarkPublisher("a".repeat(32));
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

test("an individual billing wait does not block an independent group or authorize a second individual job", async () => {
  const s = fixture();
  s.heads.set(10, sha(10));
  const waiting = s.boot();
  waiting.individual(10, sha(10));
  await waiting.advance(s.heads);
  expect(s.boot().solo(10, sha(10))).toBeTrue();
  await s.tick(1);
  expect(s.calls).toEqual([]);
  expect(s.boot().priority(8, sha(8))).toBeTrue();
  await s.tick();
  expect(s.calls).toEqual(["POST git/trees", "POST git/commits", "POST git/refs", "POST pulls"]);
  expect(s.boot().solo(10, sha(10))).toBeFalse();
  await s.tick();
  s.config.job = "success";
  await s.tick();
  expect(s.calls.at(-1)).toBe("PUT pulls/20/merge");
  expect(s.boot().solo(10, sha(10))).toBeTrue();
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
