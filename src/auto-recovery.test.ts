import { expect, test } from "bun:test";
import { Worker, allowed, type Batch } from "./worker";
import { Queue, fullName } from "./queue";
import { batchSummaries } from "./metrics";
import { blockedReview } from "./review-report";
const repo = "nihongo-renshuu";
const hash = (letter: string) => letter.repeat(40);
function sandbox(r = repo) {
  const q = new Queue();
  const calls: any[] = [];
  const files = new Map<number, string[]>(),
    prs = new Map<number, any>();
  const writes: string[] = [];
  const changes = new Set<number>();
  const base = { sha: hash("c") };
  function source(n: number, letter: string, paths = ["src/app.ts"]) {
    const p = {
      state: "open",
      merged: false,
      number: n,
      title: "PR",
      created_at: new Date().toISOString(),
      draft: false,
      head: {
        ref: "stitch/test-" + n,
        repo: { full_name: fullName(r) },
        sha: hash(letter),
      },
      base: { ref: "develop" },
      changed_files: paths.length,
      additions: 10,
      deletions: 5,
    };
    files.set(n, paths);
    prs.set(n, p);
    return p;
  }
  function original(
    ns: number[],
    id = "first",
    reason = "Blocked or unexpected result",
  ) {
    const b: Batch = {
      id,
      repo: r,
      base_sha: hash("e"),
      state: "hold",
      started: Date.now() - 30000,
      attempt: 1,
      session: "cse_previous",
      items: ns.map((pr) => ({
        pr,
        head_sha: prs.get(pr).head.sha,
        paths: files.get(pr)!,
        lines: 15,
      })),
    };
    q.replace(r, [...prs.values()]);
    worker.save(b, "hold", reason);
    return b;
  }
  const api = async (path: string, method?: string) => {
    if (method) {
      writes.push(path);
      throw Error("Unexpected mutation");
    }
    if (path.startsWith("pulls?"))
      return [...prs.values()].filter((p) => p.state === "open");
    if (path === "branches/develop") return { commit: base };
    if (path.startsWith("git/matching-refs/")) return [];
    if (path.startsWith("pulls/")) {
      const n = Number(path.split("/")[1]);
      if (path.includes("/files?"))
        return files.get(n)!.map((filename) => ({ filename, patch: "+" }));
      if (path.includes("/reviews?"))
        return changes.has(n) ? [{ state: "CHANGES_REQUESTED" }] : [];
      return prs.get(n);
    }
    throw Error(path);
  };
  const boot = () =>
    new Worker(
      q,
      () => api,
      (async (_: any, options: any) => {
        calls.push(JSON.parse(JSON.parse(options.body).text));
        return Response.json({ claude_code_session_id: "cse_new" });
      }) as unknown as typeof fetch,
      {
        [r.toUpperCase().replaceAll("-", "_") + "_OPUS_ROUTINE_ID"]:
          "trig_test",
        [r.toUpperCase().replaceAll("-", "_") + "_OPUS_ROUTINE_TOKEN"]: "mock",
      },
    );
  const worker = boot();
  return {
    worker,
    q,
    boot,
    calls,
    writes,
    files,
    prs,
    changes,
    source,
    original,
    base,
  };
}

test("split a historical mixed batch, using the new head and latest base, without reassigning its sibling", async () => {
  const { worker, boot, calls, source, original, writes, q, base } = sandbox();
  source(240, "a");
  source(242, "b");
  original([240, 242]);
  source(240, "d", ["src/new.ts"]);
  await worker.tick([repo]);
  const [first, old] = worker.all();
  expect(first).toMatchObject({
    state: "awaiting",
    isolatedFrom: old.id,
    review: { model: "opus" },
    items: [{ pr: 242, head_sha: hash("b") }],
  });
  expect(old.state).toBe("recovering");
  expect(calls[0].items).toEqual([{ pr: 242, head_sha: hash("b") }]);
  expect(
    batchSummaries([old])[0].recovery?.find((x) => x.pr === 242)?.next,
  ).toBe(first.id);
  await expect(boot().launch(first)).rejects.toThrow("already claimed");
  await boot().tick([repo]);
  expect(calls).toHaveLength(1);
  worker.save(first, "done");
  base.sha = hash("f");
  await boot().tick([repo]);
  expect(calls[1]).toMatchObject({
    items: [{ pr: 240, head_sha: hash("d") }],
    base_sha: hash("f"),
    attempt: 1,
  });
  expect(worker.all()[0].items[0].paths).toEqual(["src/new.ts"]);
  expect(worker.all().at(-1)?.state).toBe("superseded");
  expect(q.list().find((i) => i.num === 242)?.state).toBe("done");
  expect(writes).toEqual([]);
});
test("retry a superseded CI attempt with a new practice UI revision but never relax auth rules", async () => {
  const { worker, source, original, calls } = sandbox();
  const path = "src/components/game/session-progress.tsx";
  expect(allowed(path, repo)).toBeTrue();
  for (const key of ["spoty-stats", "brave-video-downloader", undefined])
    expect(allowed(path, key)).toBeFalse();
  for (const f of [
    "session.ts",
    "sessions.ts",
    "session-store.ts",
    "session-progress.ts",
    "auth.ts",
  ])
    expect(allowed("src/components/game/" + f, repo)).toBeFalse();
  source(250, "a");
  const b = original([250], "failed");
  worker.save({ ...b, attempt: 2 }, "hold", b.message);
  source(250, "b", [path]);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items).toEqual([{ pr: 250, head_sha: hash("b") }]);
  expect(calls[0].previous_pr).toBeUndefined();
});
test("a sensitive source remains held, independently of an eligible sibling", async () => {
  const r = "spoty-stats";
  const { worker, source, original, calls } = sandbox(r);
  source(255, "a", ["src/server/database.ts", "src/server/importer/backup.ts"]);
  source(256, "b");
  original([255, 256], "pair", blockedReview);
  await worker.tick([r]);
  expect(calls[0].items).toEqual([{ pr: 256, head_sha: hash("b") }]);
  const parent = worker.all()[1];
  expect(parent.state).toBe("hold");
  expect(parent.recovery?.[0].status).toBe("sensitive");
  worker.save(worker.all()[0], "done");
  await worker.tick([r]);
  expect(calls).toHaveLength(1);
});
test("same revision is isolated at most once, even if the isolated run fails or restarts", async () => {
  const { worker, source, original, calls, boot } = sandbox();
  source(9, "a");
  original([9], "blocked", blockedReview);
  await worker.tick([repo]);
  worker.save(worker.all()[0], "hold", blockedReview);
  await boot().tick([repo]);
  const [failed] = worker.all();
  expect(failed.state).toBe("waiting");
  expect(calls).toHaveLength(1);
  source(9, "b");
  worker.save({ ...failed, recoveryChecked: 0 }, "waiting", failed.message);
  await boot().tick([repo]);
  expect(calls[1].items).toEqual([{ pr: 9, head_sha: hash("b") }]);
});
test("never bypass user pauses, rolling quota, or already dispatched work", async () => {
  const { worker, source, original, calls } = sandbox();
  source(8, "a");
  original([8]);
  const change = (s: string) =>
    worker.controls.change(new URLSearchParams(s), [repo]);
  change("action=stop&scope=*&revision=0");
  await worker.tick([repo]);
  expect(worker.all()[0].recovery).toBeUndefined();
  change("action=start&scope=*&revision=1");
  change("action=save&limit=1&revision=2");
  await worker.tick([repo]);
  expect(worker.all()[0].state).toBe("recovering");
  change("action=pause&revision=3");
  await worker.tick([repo]);
  expect(calls).toHaveLength(0);
  change("action=resume&limit=100&revision=4");
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(worker.budget([repo]).used).toBe(2);
});
test("review requests, stale dispatches, protected updates, drafts, closed PRs and forks cannot be retried as a normal pair", async () => {
  for (const mode of [
    "review",
    "unknown",
    "protected",
    "draft",
    "closed",
    "fork",
    "other",
    "newer",
  ]) {
    const { worker, source, original, calls, changes, writes } = sandbox();
    const p = source(5, "a");
    const b = original(
      [5],
      "old",
      mode === "unknown" ? "No result after 1h" : blockedReview,
    );
    if (mode === "review") changes.add(5);
    if (mode === "draft") p.draft = true;
    if (mode === "closed") p.state = "closed";
    if (mode === "fork") p.head.repo.full_name = "other/fork";
    if (mode === "other") p.base.ref = "main";
    if (mode === "protected") source(5, "b", ["src/server/auth.ts"]);
    if (mode === "newer") worker.save({ ...b, id: "later" }, "done");
    await worker.tick([repo]);
    expect(calls).toHaveLength(0);
    expect(writes).toEqual([]);
    if (mode === "protected")
      expect(worker.all()[0].recovery?.[0].status).toBe("sensitive");
  }
});
test("a failed integration can be replaced only if the same untouched PR is still open and unopposed", async () => {
  for (const mode of ["ok", "different", "merged", "requested", "other"]) {
    const { worker, source, original, calls, changes, prs } = sandbox();
    source(1, "a");
    const b = original([1], "old");
    worker.save(
      { ...b, attempt: 2, pr: 45, head: hash("d") },
      "hold",
      "CI failed twice",
    );
    const integration = source(45, mode === "different" ? "f" : "d");
    integration.head.ref = "claude/stitch-old";
    if (mode === "merged") integration.merged = true;
    if (mode === "requested") changes.add(45);
    if (mode === "other") {
      source(46, "e");
      prs.get(46).head.ref = "claude/stitch-other";
    }
    await worker.tick([repo]);
    expect(calls).toHaveLength(mode === "ok" ? 1 : 0);
  }
});

test("a late routine result is checked using the original session without a second dispatch", async () => {
  const { worker, source, original, calls } = sandbox();
  source(3, "a");
  original([3], "late", "No result after 1h");
  await worker.tick([repo]);
  const b = worker.all()[0];
  expect(b.state).toBe("waiting");
  worker.save({ ...b, recoveryChecked: 0 }, "waiting", b.message);
  const api = worker.client(repo);
  worker.client = () => async (path, method, body) => {
    if (path.startsWith("git/matching-refs/"))
      return [
        {
          ref: "refs/heads/claude/stitch-late",
          object: { sha: "late-result" },
        },
      ];
    if (path === "commits/late-result")
      return {
        commit: {
          message:
            "Stitch-Result: late ok\nClaude-Session: https://claude.ai/code/session_other",
        },
      };
    return api(path, method, body);
  };
  await worker.tick([repo]);
  expect(calls).toHaveLength(0);
  expect(worker.all()[0].message).toContain("sesión");
  expect(worker.all()[0].state).toBe("waiting");
});
test("a deferred CI gate polls its original candidate and never bypasses requested changes", async () => {
  const { worker, source, original, calls, base, changes } = sandbox();
  source(1, "a");
  const b = original([1], "old");
  worker.save(
    { ...b, pr: 22, head: hash("d"), base_sha: base.sha },
    "hold",
    "CI timeout",
  );
  const p = source(22, "d");
  p.head.ref = "claude/stitch-old";
  Object.assign(p, { mergeable: true, mergeable_state: "clean" });
  changes.add(22);
  const api = worker.client(repo);
  const writes: string[] = [];
  worker.client = () => async (path, method, body) => {
    if (path.includes("/check-runs"))
      return {
        total_count: 1,
        check_runs: [
          {
            name: "Verify",
            status: "completed",
            conclusion: "success",
            app: { id: 15368 },
          },
        ],
      };
    if (method) {
      writes.push(path);
      return { merged: true };
    }
    return api(path, method, body);
  };
  await worker.tick([repo]);
  const poll = async () => {
    const wait = worker.all()[0];
    expect(wait.state).toBe("waiting");
    worker.save({ ...wait, recoveryChecked: 0 }, "waiting", wait.message);
    await worker.tick([repo]);
  };
  await poll();
  expect(writes).toEqual([]);
  changes.clear();
  await poll();
  expect(writes).toEqual(["pulls/22/merge"]);
  expect(worker.all()[0].state).toBe("closing");
  expect(calls).toHaveLength(0);
});
test("new human feedback or an advanced source invalidates an isolated candidate even after dispatch", async () => {
  const { worker, source, original, changes } = sandbox();
  source(9, "a");
  original([9]);
  await worker.tick([repo]);
  const child = worker.all()[0];
  expect(await worker.fresh(child, worker.client(repo))).toBeTrue();
  changes.add(9);
  expect(await worker.fresh(child, worker.client(repo))).toBeFalse();
  changes.clear();
  source(9, "b");
  expect(await worker.fresh(child, worker.client(repo))).toBeFalse();
});
