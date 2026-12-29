import { expect, test } from "bun:test";
import { integrationReady, resolveBatch } from "./auto-recovery";
import { reviewable } from "./candidate";
import { isOpenDevelopPR } from "./ci";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { batchSummaries } from "./metrics";
import { fullName, Queue } from "./queue";
import { classifyReview } from "./review-model";
import { blockedReview, mismatchedSession, remoteReviewTimeout } from "./review-report";
import { reviewTarget } from "./review-requests";
import type { Batch, Worker } from "./worker";

const repo = "nihongo-renshuu";
const hash = (letter: string) => letter.repeat(40);
function sandbox(r = repo) {
  const q = new Queue();
  const calls: any[] = [];
  const files = new Map<number, string[]>(),
    prs = new Map<number, any>();
  const writes: string[] = [];
  const changes = new Set<number>();
  const runs: any[] = [];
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
  function original(ns: number[], id = "first", reason = "Blocked or unexpected result") {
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
    if (path.startsWith("pulls?")) return [...prs.values()].filter((p) => p.state === "open");
    if (path === "branches/develop") return { commit: base };
    if (path.startsWith("contents/.github/workflows/"))
      return { encoding: "base64", content: btoa("on: pull_request") };
    if (path.startsWith("actions/runs?")) return { total_count: runs.length, workflow_runs: runs };
    if (path.startsWith("git/matching-refs/")) return [];
    if (path.startsWith("pulls/")) {
      const n = Number(path.split("/")[1]);
      if (path.includes("/files?"))
        return files.get(n)!.map((filename) => ({ filename, patch: "+" }));
      if (path.includes("/reviews?")) return changes.has(n) ? [{ state: "CHANGES_REQUESTED" }] : [];
      return prs.get(n);
    }
    throw Error(path);
  };
  const boot = () =>
    new ApprovedWorker(
      q,
      () => api,
      (async (_: any, options: any) => {
        calls.push(JSON.parse(JSON.parse(options.body).text));
        return Response.json({ claude_code_session_id: "cse_new" });
      }) as unknown as typeof fetch,
      {
        [r.toUpperCase().replaceAll("-", "_") + "_OPUS_ROUTINE_ID"]: "trig_test",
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
    runs,
    source,
    original,
    base,
  };
}

test("a rejected scope request is tied to its revision and cannot lift an operator hold", async () => {
  for (const mode of [
    "new",
    "same",
    "moved again",
    "operator",
    "unknown",
    "interrupted",
    "wrong batch",
    "missing",
    "protected",
    "rejected",
  ]) {
    const s = sandbox();
    const pr = 21;
    const sha = s.source(pr, "a").head.sha;
    const parent = s.original([pr], "old", "Opus confirmó el bloqueo de #21.");
    delete parent.session;
    parent.reviewVerdict = "blocked";
    parent.cloud = { phase: "review", jobs: [] };
    parent.astra =
      mode === "interrupted"
        ? { interrupted: true }
        : {
            proposal: {
              model: "astra",
              durationMs: 1,
              verdict: "block",
              path: "src/app.ts",
              reason: "Previous revision",
            },
          };
    s.worker.save(parent, "hold", parent.message);
    const error = "Astra requiere revisión manual del diff.";
    const request = {
      repo,
      num: pr,
      sha,
      astraBatch: mode === "wrong batch" ? "other" : parent.id,
    };
    if (mode !== "missing") {
      s.worker.requests.enqueue(request);
      s.worker.requests.reject(request, error);
    }
    s.worker.setResolution(parent, {
      pr,
      sha,
      status: "observing",
      reason:
        mode === "operator"
          ? "En observación hasta que lo retomes desde el panel."
          : mode === "unknown"
            ? "Cierre sin confirmar. Revisá el PR en GitHub antes de retomarlo."
            : error,
    });
    if (mode !== "same") s.source(pr, "b", mode === "protected" ? [".env"] : ["src/app.ts"]);
    if (mode === "rejected") s.changes.add(pr);
    s.q.replace(repo, [...s.prs.values()]);
    if (mode === "moved again") s.source(pr, "c");
    const restarted = s.boot();
    await restarted.tick([repo]);
    expect(s.calls).toHaveLength(mode === "new" ? 1 : 0);
    if (mode === "new") {
      expect(s.calls[0].items).toEqual([{ pr, head_sha: hash("b") }]);
      expect(s.calls[0].base_sha).toBe(s.base.sha);
      expect(restarted.requests.get(request)?.error).toBe(error);
      await s.boot().tick([repo]);
      expect(s.calls).toHaveLength(1);
    } else if (mode !== "rejected") {
      expect(restarted.all()[0].recovery?.[0].status).toBe("observing");
    }
    expect(s.writes).toHaveLength(0);
  }
});

test("a fresh Loop head can recheck a stale scope hold while another batch owns the project", async () => {
  for (const mode of [
    "fresh",
    "moved",
    "old",
    "operator",
    "unlinked",
    "wrong receipt",
    "protected",
  ]) {
    const s = sandbox();
    const pr = 21;
    const sha = s.source(pr, "a").head.sha;
    const parent = s.original([pr], "rejected", blockedReview);
    const reason = "Astra requiere revisión manual del diff.";
    const request = {
      repo,
      num: pr,
      sha,
      astraBatch: mode === "wrong receipt" ? "other" : parent.id,
    };
    s.worker.requests.enqueue(request);
    s.worker.requests.reject(request, reason);
    s.worker.setResolution(parent, {
      pr,
      sha,
      status: "observing",
      reason: mode === "operator" ? "En observación hasta que lo retomes desde el panel." : reason,
    });
    s.source(22, "d");
    const busy = s.original([22], "busy");
    s.worker.save(busy, "awaiting");
    // The dashboard has refreshed independently. The jobs table still points at a.
    s.source(pr, mode === "moved" ? "c" : "b", mode === "protected" ? [".env"] : ["src/app.ts"]);
    const w = s.boot();
    w.loopTargets = () =>
      mode === "unlinked" ? [] : [{ repo, num: pr, sha: mode === "old" ? sha : hash("b") }];
    await w.tick([repo]);
    const row = w.all().find((b) => b.id === parent.id)?.recovery?.[0];
    expect(row).toMatchObject(
      mode === "fresh" ? { status: "queued", sha: hash("b") } : { status: "observing", sha },
    );
    expect(s.calls).toEqual([]);
    expect(s.writes).toEqual([]);
    expect(w.requests.get(request)?.error).toBe(reason);
    if (mode === "fresh") {
      w.save(busy, "done");
      s.prs.get(22).state = "closed";
      await s.boot().tick([repo]);
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0].items).toEqual([{ pr, head_sha: hash("b") }]);
    }
  }
});

test("compatible stale approvals share a fresh review after develop moves", async () => {
  const s = sandbox();
  for (const [pr, letter] of [
    [329, "a"],
    [335, "b"],
  ] as const) {
    s.source(pr, letter, ["src/" + pr + ".tsx"]);
    const parent = s.original([pr], "old-" + pr);
    parent.reviewVerdict = "ok";
    s.worker.save(parent, "hold", "Inputs changed");
  }
  await s.boot().tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].items.map((i: any) => i.pr).sort()).toEqual([329, 335]);
  expect(s.calls[0].base_sha).toBe(s.base.sha);
  expect(s.calls[0].recovery).toBeUndefined();
  const [group, ...parents] = s.worker.all();
  expect(group.review?.model).toBe("opus");
  const summary = batchSummaries([group])[0];
  for (const parent of parents) {
    expect(summary.items.find((i) => i.pr === parent.items[0].pr)?.parentBatch).toBe(parent.id);
    expect(parent.state).toBe("superseded");
    expect(parent.recovery?.[0]).toMatchObject({
      status: "sent",
      next: group.id,
    });
  }
  const restarted = s.boot();
  await restarted.tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(restarted.budget([repo]).used).toBe(3);
  expect(await restarted.fresh(group, restarted.client(repo))).toBeTrue();
  s.changes.add(335);
  expect(await restarted.fresh(group, restarted.client(repo))).toBeFalse();
});

test("manual requests, a base refresh and new work fill one compatible batch", async () => {
  const s = sandbox();
  for (const [pr, letter, path] of [
    [1, "a", "app"],
    [2, "b", "app"],
    [3, "c", "other"],
    [4, "d", "retry"],
    [5, "e", "fresh"],
    [6, "f", "later"],
  ] as const) {
    const p = s.source(pr, letter, ["src/server/" + path + ".ts"]);
    if (pr <= 3) s.worker.requests.enqueue({ repo, num: pr, sha: p.head.sha });
  }
  const parent = s.original([4]);
  parent.reviewVerdict = "ok";
  s.worker.save(parent, "hold", "Inputs changed");
  s.worker.controls.change(new URLSearchParams("action=save&limit=10&revision=0&batchSize=4"), [
    repo,
  ]);
  const w = s.boot();
  await w.tick([repo]);
  expect(s.calls[0].items.map((i: any) => i.pr)).toEqual([1, 3, 4, 5]);
  expect(s.calls[0].recovery).toBeUndefined();
  expect(w.requests.pending(repo).map((r) => r.num)).toEqual([2]);
  expect(w.findById(parent.id)?.recovery?.[0].next).toBe(w.all()[0].id);
  expect(s.q.list().find((j) => j.num === 6)?.state).toBe("queued");
  expect(s.writes).toEqual([]);
});

test("a queued review skips oversized, conflicting and failed siblings without claiming them", async () => {
  const s = sandbox();
  for (const num of [1, 2, 3, 254, 5]) {
    const p = s.source(num, num === 254 ? "a" : String(num), ["src/server/" + num + ".ts"]);
    if (num === 2) p.additions = 1300;
    if (num === 3) Object.assign(p, { mergeable: false });
    s.worker.requests.enqueue({ repo, num, sha: p.head.sha });
  }
  s.runs.push(failedRun);
  await s.worker.tick([repo]);
  expect(s.calls[0].items.map((i: any) => i.pr)).toEqual([1, 5]);
  expect(s.worker.requests.pending(repo).map((r) => r.num)).toEqual([2, 3, 254]);
  expect(s.calls[0].ci_fix).toBeUndefined();
  expect(s.worker.budget([repo]).used).toBe(1);
});

test("claiming queued reviews is atomic if a later request changes during planning", async () => {
  const { worker, calls, source } = sandbox();
  for (const num of [1, 2]) {
    const p = source(num, String(num), ["src/server/" + num + ".ts"]);
    worker.requests.enqueue({ repo, num, sha: p.head.sha });
  }
  const [first, second] = worker.requests.pending(repo);
  const launch = worker.launch.bind(worker);
  worker.launch = async (plan) => {
    worker.requests.reject(second, "changed");
    await launch(plan);
  };
  await worker.tick([repo]);
  expect(calls).toEqual([]);
  expect(worker.requests.pending(repo)).toEqual([first]);
  expect(worker.budget([repo]).used).toBe(0);
});

test("a previously isolated approval stranded before CI gets one review per new base", async () => {
  for (const guard of [
    "new",
    "same",
    "blocked",
    "session",
    "rejected",
    "changes",
    "pending",
    "already tried",
  ]) {
    const s = sandbox();
    const p = s.source(23, "a");
    const b = s.original([23]);
    b.isolatedFrom = "prior";
    b.reviewVerdict = guard === "blocked" ? "blocked" : "ok";
    if (guard === "session") delete b.session;
    if (guard === "same") s.base.sha = b.base_sha;
    if (guard === "rejected") Object.assign(p, { labels: [{ name: "rejected" }] });
    if (guard === "changes") s.changes.add(23);
    if (guard === "pending") {
      b.pr = 23;
      b.head = p.head.sha;
      b.direct = {
        branch: p.head.ref,
        result: hash("f"),
        tree: hash("d"),
        ci: { after: 5, start: Date.now(), pending: true },
      };
    }
    if (guard === "already tried") {
      s.worker.save({ ...b, base_sha: s.base.sha }, "superseded");
      b.id = "newer";
    }
    s.worker.save(b, "hold", "Inputs changed");
    await s.boot().tick([repo]);
    await s.boot().tick([repo]);
    expect(s.calls.length).toBe(guard === "new" ? 1 : 0);
    if (guard === "new")
      expect(s.calls[0]).toMatchObject({
        base_sha: s.base.sha,
        items: [{ pr: 23, head_sha: p.head.sha }],
      });
    expect(s.writes).toEqual([]);
  }
});

test("a mismatched session is discarded and replaced at most once with an independent review", async () => {
  const s = sandbox();
  s.source(23, "a");
  const reason = "La sesión de Claude no coincide.";
  s.original([23], "wrong", reason);
  await s.boot().tick([repo]);
  const next = s.worker.all()[0];
  expect(next.id).not.toBe("wrong");
  expect(next.session).toBe("cse_new");
  expect(next.head).toBeUndefined();
  expect(next.reviewVerdict).toBeUndefined();
  s.worker.save(next, "hold", reason);
  await s.boot().tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(s.writes).toEqual([]);
});

test("isolating a failed batch does not consume the one retry for a missing session", async () => {
  for (const guard of [
    "fresh",
    "already retried",
    "no session",
    "late",
    "rejected",
    "pending CI",
  ]) {
    const s = sandbox();
    s.source(267, "a");
    const reason = "La sesión de Claude no coincide.";
    const first = s.original([267], "group");
    s.worker.save(
      first,
      "superseded",
      guard === "already retried" ? reason : "Archivo inesperado o renombrado en el resultado.",
    );
    const b = s.original([267], "individual");
    b.isolatedFrom = first.id;
    if (guard === "no session") delete b.session;
    if (guard === "rejected") s.changes.add(267);
    if (guard === "pending CI") b.previous_pr = 300;
    s.worker.save(
      b,
      "hold",
      guard === "late"
        ? "La sesión del resultado tardío no coincide. Revisar manualmente."
        : reason,
    );
    await s.boot().tick([repo]);
    expect(s.calls.length).toBe(guard === "fresh" ? 1 : 0);
    if (guard === "fresh") {
      const next = s.worker.all()[0];
      expect(next.isolatedFrom).toBe(b.id);
      expect(next.session).toBe("cse_new");
      expect(next.reviewVerdict).toBeUndefined();
      expect(next.head).toBeUndefined();
      s.worker.save(next, "hold", reason);
      s.base.sha = hash("d");
      await s.boot().tick([repo]);
      expect(s.calls).toHaveLength(1);
    }
    expect(s.writes).toEqual([]);
  }
});

const failedRun = {
  id: 50182275271,
  run_attempt: 1,
  event: "pull_request",
  path: ".github/workflows/ci.yml",
  head_branch: "stitch/test-254",
  head_sha: hash("a"),
  pull_requests: [{ number: 254 }],
  status: "completed",
  conclusion: "failure",
};

test("a failed source check sends an isolated recovery to Opus for a fix", async () => {
  const { worker, source, original, runs, calls, writes } = sandbox();
  source(254, "a");
  original([254]);
  runs.push(failedRun);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].ci_fix).toMatchObject({
    source_failures: [{ pr: 254, head_sha: hash("a"), run_id: failedRun.id, run_attempt: 1 }],
  });
  expect(worker.all()[0].review?.reasons).toContain("source-ci-failure");
  expect(batchSummaries(worker.all())[0].items[0].failedRun).toBe(failedRun.id);
  expect(writes).toEqual([]);
});

test("a new failed PR goes straight to a fix without dragging a sibling along", async () => {
  const { worker, source, runs, calls, q } = sandbox();
  source(253, "b", ["src/other.ts"]);
  source(254, "a");
  runs.push(failedRun);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items).toEqual([{ pr: 254, head_sha: hash("a") }]);
  expect(calls[0].ci_fix.source_failures[0].run_id).toBe(failedRun.id);
  expect(calls[0].previous_pr).toBeUndefined();
  expect(q.list().find((i) => i.num === 253)?.state).toBe("queued");
});

test("manual reviews wait for the latest matching run and ignore stale or unrelated failures", async () => {
  const { worker, source, runs, calls } = sandbox();
  source(254, "a");
  worker.requests.enqueue({ repo, num: 254, sha: hash("a") });
  const current = { ...failedRun, id: failedRun.id + 1, status: "in_progress" };
  runs.push(
    failedRun,
    current,
    ...[
      { path: ".github/workflows/other.yml" },
      { head_sha: hash("b") },
      { head_branch: "stitch/other" },
      { event: "push" },
      { pull_requests: [{ number: 253 }] },
    ].map((fields) => ({ ...failedRun, id: current.id + 1, ...fields })),
  );
  await worker.tick([repo]);
  expect(calls).toHaveLength(0);
  expect(worker.budget([repo]).used).toBe(0);
  Object.assign(current, { status: "completed", conclusion: "skipped" });
  // This fixture has only Opus credentials. Select it via the regular rules.
  Object.assign(source(254, "a"), { mergeable: false });
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].ci_fix).toBeUndefined();
});

function returnedCommit(worker: Worker, b: Batch, patch: string, failed = hash("a")) {
  const api = worker.client(repo);
  const descriptions: string[] = [];
  worker.client = () => async (path, method, data) => {
    if (path.startsWith("git/matching-refs/"))
      return [{ ref: "refs/heads/claude/stitch-" + b.id, object: { sha: hash("d") } }];
    if (path === "commits/" + hash("d"))
      return {
        sha: hash("d"),
        commit: {
          message:
            "Stitch-Result: " + b.id + " ok\nClaude-Session: https://claude.ai/code/session_new",
        },
        parents: [{ sha: b.base_sha }],
        files: [{ filename: "src/app.ts", patch, additions: 1, deletions: 1 }],
        stats: { total: 15 },
      };
    if (path.startsWith("compare/" + b.base_sha + "..." + failed))
      return {
        base_commit: { sha: b.base_sha },
        files: [
          {
            filename: "src/app.ts",
            patch: "@@ -1 +1 @@\n-old\n+broken",
            additions: 1,
            deletions: 1,
          },
        ],
      };
    if (path.startsWith("pulls?state=all")) return [];
    if (path === "pulls" && method === "POST") {
      descriptions.push((data as { body: string }).body);
      return { number: 277 };
    }
    return api(path, method, data);
  };
  return descriptions;
}

function checkingBatch(conclusion: "failure" | "success") {
  const fixture = sandbox();
  const { worker, source, base, runs } = fixture;
  source(254, "a");
  const candidate = source(277, "f");
  candidate.head.ref = "claude/stitch-original";
  Object.assign(candidate, { mergeable: true, mergeable_state: "clean" });
  worker.save(
    {
      id: "original",
      repo,
      base_sha: base.sha,
      pr: 277,
      head: hash("f"),
      started: Date.now(),
      state: "checking",
      attempt: 1,
      reviewVerdict: "ok",
      items: [{ pr: 254, head_sha: hash("a"), paths: ["src/app.ts"], lines: 15 }],
    },
    "checking",
  );
  const api = worker.client(repo);
  worker.client = () => async (path, method, data) => {
    if (path.includes("/check-runs")) {
      // Exercise the last source check between a green candidate and the PUT.
      if (conclusion === "success") runs.push(failedRun);
      return {
        check_runs: [
          {
            app: { id: 15368 },
            name: "Verify",
            status: "completed",
            conclusion,
          },
        ],
      };
    }
    return api(path, method, data);
  };
  return fixture;
}

test("an unrelated active batch permits a manual review, recovery or CI retry but never a duplicate", async () => {
  const other = "spoty-stats";
  for (const mode of ["manual", "recovery", "retry"]) {
    const { worker, calls, source, original, writes } =
      mode === "retry" ? checkingBatch("failure") : sandbox();
    if (mode === "retry") await worker.tick([repo]);
    else {
      source(254, "a", ["src/server/stats.ts"]);
      if (mode === "manual") worker.requests.enqueue({ repo, num: 254, sha: hash("a") });
      else original([254]);
    }
    worker.save(
      {
        id: "other",
        repo: other,
        state: "awaiting",
        items: [],
        attempt: 1,
        started: Date.now(),
        base_sha: hash("d"),
      },
      "awaiting",
    );
    const projects = [repo, other];
    worker.controls.change(
      new URLSearchParams("action=save&revision=0&limit=12&parallelBatches=1"),
      projects,
    );
    await worker.tick(projects);
    expect(calls).toHaveLength(0);
    worker.controls.change(
      new URLSearchParams("action=save&revision=1&limit=12&parallelBatches=2"),
      projects,
    );
    await worker.tick(projects);
    await worker.tick(projects);
    expect(calls).toHaveLength(1);
    expect(calls[0].items[0].pr).toBe(254);
    expect(calls[0].attempt).toBe(mode === "retry" ? 2 : 1);
    expect(worker.budget(projects).activeRepos.sort()).toEqual([...projects].sort());
    expect(writes).toEqual([]);
  }
});

test("a failed integration requests one correction and rejects a resubmitted patch", async () => {
  const { worker, calls, writes } = checkingBatch("failure");
  await worker.tick([repo]);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    attempt: 2,
    previous_pr: 277,
    ci_fix: { source_failures: [] },
  });
  const [repair] = worker.all();
  returnedCommit(worker, repair, "@@ -1 +1 @@\n-old\n+broken", hash("f"));
  await worker.step(repair);
  expect(repair.state).toBe("hold");
  expect(repair.message).toContain("parche");
  expect(repair.pr).toBeUndefined();
  expect(writes).toEqual([]);
});

test("replacing a missing session preserves the verified failed integration and its repair gate", async () => {
  for (const guard of [
    "retry",
    "edited",
    "requested",
    "closed",
    "rejected",
    "new head",
    "unrelated",
    "second mismatch",
  ]) {
    const { worker, boot, prs, calls, writes, base, changes, source } = checkingBatch("failure");
    await worker.tick([repo]);
    await worker.tick([repo]);
    const [repair, prior] = worker.all();
    const reason = "La sesión de Claude no coincide.";
    worker.save(repair, "hold", reason);
    base.sha = hash("b");
    const p = prs.get(277);
    if (guard === "edited") p.head.sha = hash("9");
    if (guard === "closed") p.state = "closed";
    if (guard === "requested") changes.add(277);
    if (guard === "rejected") p.labels = [{ name: "rejected" }];
    if (guard === "unrelated") {
      prior.items[0].pr = 212;
      worker.save(prior, "superseded");
    }
    if (guard === "new head") source(254, "b");
    await boot().tick([repo]);
    if (guard === "retry" || guard === "second mismatch") {
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        attempt: 2,
        previous_pr: 277,
        ci_fix: { source_failures: [] },
        base_sha: base.sha,
      });
      const [next, old] = worker.all();
      expect(next.isolatedFrom).toBe(repair.id);
      expect(old.recovery?.[0].status).toBe("sent");
      if (guard === "retry") {
        returnedCommit(worker, next, "@@ -1 +1 @@\n-old\n+broken", hash("f"));
        await worker.step(next);
        expect(next.message).toContain("parche");
        expect(next.pr).toBeUndefined();
      } else {
        worker.save(next, "hold", reason);
        await boot().tick([repo]);
        expect(calls).toHaveLength(2);
      }
    } else if (guard === "new head") {
      expect(calls[1].previous_pr).toBeUndefined();
      expect(calls[1].items[0].head_sha).toBe(hash("b"));
    } else expect(calls).toHaveLength(1);
    expect(writes).toEqual([]);
  }
});

test("a late source failure stops a positive result before it opens an integration PR, even after restart", async () => {
  const { worker, boot, source, original, runs, calls } = sandbox();
  source(254, "a");
  original([254]);
  await worker.tick([repo]);
  returnedCommit(worker, worker.all()[0], "@@ -1 +1 @@\n-old\n+broken");
  runs.push(failedRun);
  await worker.tick([repo]);
  const [stopped] = worker.all();
  expect(stopped.pr).toBeUndefined();
  expect(stopped.state).toBe("retryQueued");
  expect(stopped.reviewVerdict).toBeUndefined();
  await boot().tick([repo]);
  expect(calls).toHaveLength(2);
  expect(calls[1].ci_fix.source_failures[0].pr).toBe(254);
  expect(worker.all()[1].state).toBe("superseded");
});

test("an unchanged repair cannot open a PR and a corrected one must still pass CI", async () => {
  for (const changed of [false, true]) {
    const { worker, source, runs, calls } = sandbox();
    source(254, "a");
    runs.push(failedRun);
    await worker.tick([repo]);
    const [b] = worker.all();
    const descriptions = returnedCommit(
      worker,
      b,
      "@@ -2 +2 @@\n-old\n+" + (changed ? "fixed" : "broken"),
    );
    await worker.step(b);
    expect(calls).toHaveLength(1);
    expect(calls[0].integration_notes).toContain("Stitch-Note:");
    expect(b.state).toBe(changed ? "checking" : "hold");
    expect(b.pr).toBe(changed ? 277 : undefined);
    if (changed) {
      expect(descriptions[0]).toContain("/actions/runs/50182275271/attempts/1");
      expect(descriptions[0]).toContain("Se ajustó el parche original");
    } else expect(descriptions).toEqual([]);
    if (!changed) expect(b.reviewVerdict).not.toBe("ok");
  }
});

test("a repair covers only the failed run attempt it addressed and still needs green candidate CI", async () => {
  for (const rerun of [false, true]) {
    const { worker, boot, source, runs, calls, writes } = sandbox();
    source(254, "a");
    runs.push(failedRun);
    await worker.tick([repo]);
    const [b] = worker.all();
    returnedCommit(worker, b, "@@ -1 +1 @@\n-old\n+fixed");
    await worker.step(b);
    const p = source(277, "d");
    p.head.ref = "claude/stitch-" + b.id;
    Object.assign(p, { mergeable: true, mergeable_state: "clean" });
    const restarted = boot();
    const api = restarted.client(repo);
    let green = false;
    restarted.client = () => async (path, method, data) => {
      if (path === "commits/" + hash("d") + "/check-runs?per_page=100")
        return {
          check_runs: green
            ? [
                {
                  app: { id: 15368 },
                  name: "Verify",
                  status: "completed",
                  conclusion: "success",
                },
              ]
            : [],
        };
      if (method === "PUT") {
        writes.push(path);
        return { merged: true };
      }
      return api(path, method, data);
    };
    await restarted.tick([repo]);
    expect(restarted.all()[0].state).toBe("checking");
    expect(writes).toEqual([]);
    green = true;
    if (rerun) runs[0] = { ...failedRun, run_attempt: 2 };
    await restarted.tick([repo]);
    expect(restarted.all()[0].state).toBe(rerun ? "retryQueued" : "closing");
    expect(writes).toEqual(rerun ? [] : ["pulls/277/merge"]);
    expect(calls).toHaveLength(1);
  }
});

test("an inconclusive source run releases the worker and rechecks the same session", async () => {
  const { worker, source, original, runs, calls } = sandbox();
  source(254, "a");
  original([254]);
  await worker.tick([repo]);
  returnedCommit(worker, worker.all()[0], "@@ -1 +1 @@\n-old\n+broken");
  runs.push({ ...failedRun, conclusion: "cancelled" });
  await worker.tick([repo]);
  const [waiting] = worker.all();
  expect(waiting.state).toBe("waiting");
  expect(waiting.pr).toBeUndefined();
  runs[0] = { ...failedRun, conclusion: "success" };
  worker.save({ ...waiting, recoveryChecked: 0 }, "waiting", waiting.message);
  await worker.tick([repo]);
  expect(worker.all()[0]).toMatchObject({
    id: waiting.id,
    state: "checking",
    pr: 277,
  });
  expect(calls).toHaveLength(1);
});

test("even green integration CI cannot merge past a newly failed source run", async () => {
  const { worker, boot, calls, writes } = checkingBatch("success");
  await worker.tick([repo]);
  expect(writes).toEqual([]);
  expect(worker.all()[0].state).toBe("retryQueued");
  await boot().tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].previous_pr).toBe(277);
  expect(calls[0].ci_fix.source_failures[0].pr).toBe(254);
});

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
  expect(batchSummaries([old])[0].recovery?.find((x) => x.pr === 242)?.next).toBe(first.id);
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
test("retry a superseded CI attempt with a new practice UI revision without a project exception", async () => {
  const { worker, source, original, calls } = sandbox();
  const path = "src/components/game/session-progress.tsx";
  expect(reviewable(path)).toBeTrue();
  expect(reviewable("src/components/game/session-secret.tsx")).toBeFalse();
  source(250, "a");
  const b = original([250], "failed");
  worker.save({ ...b, attempt: 2 }, "hold", b.message);
  source(250, "b", [path]);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items).toEqual([{ pr: 250, head_sha: hash("b") }]);
  expect(calls[0].previous_pr).toBeUndefined();
});
test("Nihongo #270 can enter a batch after scope approval", async () => {
  const path = "src/components/game/session-summary-card.tsx";
  const { worker, source } = sandbox();
  const pr = source(270, "a", [path, "src/hooks/use-game-focus-handoff.ts"]);
  pr.created_at = new Date(Date.now() - 7200000).toISOString();
  Object.assign(pr, { mergeable: false, mergeable_state: "dirty" });
  expect((await worker.plan(repo))?.items).toMatchObject([{ pr: 270, conflict: true }]);
});
test("approved backend changes still use Opus and protected siblings stay out", async () => {
  const project = "spoty-stats";
  const { worker, source } = sandbox(project);
  source(298, "a", ["src/server/secrets.ts"]);
  const pr = source(299, "b", ["src/server/explore/sessions.ts"]);
  pr.created_at = new Date(Date.now() - 7200000).toISOString();
  const plan = await worker.plan(project);
  expect(plan?.items.map((i) => i.pr)).toEqual([299]);
  expect(classifyReview(plan!.items, 1)).toMatchObject({ model: "opus", reasons: ["backend"] });
});
test("a sensitive source remains held, independently of an eligible sibling", async () => {
  const r = "spoty-stats";
  const { worker, source, original, calls } = sandbox(r);
  source(255, "a", ["src/server/database.ts", "src/server/importer/backup.ts"]).additions = 1400;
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
test("a blocked solo Opus review waits for different inputs or an explicit retry", async () => {
  for (const change of ["base", "source", "manual"]) {
    const { worker, boot, base, source, original, calls } = sandbox();
    source(9, "a");
    const b = original([9]);
    b.base_sha = base.sha;
    b.review = { model: "opus", reasons: ["conflict"], lines: 15, files: 1 };
    worker.save(b, "hold", blockedReview);
    await worker.tick([repo]);
    expect(calls).toHaveLength(0);
    const [waiting] = worker.all();
    expect(waiting.state).toBe("waiting");
    expect(waiting.recovery?.[0].reason).toContain("Opus");
    expect(worker.budget([repo]).used).toBe(1);

    if (change === "base") base.sha = hash("d");
    if (change === "source") source(9, "b");
    if (change === "manual") worker.requests.enqueue({ repo, num: 9, sha: hash("a") });
    worker.save({ ...waiting, recoveryChecked: 0 }, "waiting", waiting.message);
    await boot().tick([repo]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      base_sha: base.sha,
      items: [{ pr: 9, head_sha: hash(change === "source" ? "b" : "a") }],
    });
    expect(worker.all()[0].manual).toBe(change === "manual");
  }
});
test("a queued recovery cannot repeat an unchanged solo Opus review after restart", async () => {
  const { worker, boot, source, original, calls, base } = sandbox();
  source(9, "a");
  const b = original([9]);
  b.base_sha = base.sha;
  b.review = { model: "opus", reasons: ["conflict"], lines: 15, files: 1 };
  b.recoveryChecked = Date.now();
  b.recovery = [{ pr: 9, sha: hash("a"), status: "queued", reason: "" }];
  worker.save(b, "recovering", blockedReview);
  await boot().tick([repo]);
  expect(calls).toHaveLength(0);
});
test("a blocked group still splits and a single Sonnet review can escalate to Opus", async () => {
  for (const group of [true, false]) {
    const { worker, source, original, calls, base } = sandbox();
    source(9, "a");
    if (group) source(10, "b", ["src/other.ts"]);
    const b = original(group ? [9, 10] : [9]);
    b.base_sha = base.sha;
    b.review = {
      model: group ? "opus" : "sonnet",
      reasons: [],
      lines: 15,
      files: b.items.length,
    };
    worker.save(b, "hold", blockedReview);
    await worker.tick([repo]);
    expect(calls).toHaveLength(1);
    expect(calls[0].items).toEqual([{ pr: 9, head_sha: hash("a") }]);
    expect(worker.all()[0].review?.model).toBe("opus");
  }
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
test("a manual review sends just the selected conflict and claims the request before dispatch", async () => {
  const { worker, boot, calls, source, changes, base } = sandbox();
  source(1, "b");
  const pull = Object.assign(source(2, "a"), {
    mergeable: false,
    labels: [] as { name: string }[],
  });
  const request = { repo, num: 2, sha: hash("a") };
  expect(worker.requests.enqueue(request)).toBeTrue();
  expect(worker.requests.enqueue(request)).toBeFalse();
  expect(worker.budget([repo]).used).toBe(0);
  const restarted = boot();
  await restarted.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    items: [{ pr: 2, head_sha: request.sha }],
    base_sha: base.sha,
    attempt: 1,
  });
  const [b] = worker.all();
  expect(b).toMatchObject({
    manual: true,
    state: "awaiting",
    review: { model: "opus", reasons: ["conflict"] },
  });
  expect(worker.requests.pending(repo)).toEqual([]);
  expect(worker.budget([repo]).used).toBe(1);
  expect(reviewTarget(worker.all(), request)).toBeUndefined();
  expect(await worker.fresh(b, worker.client(repo))).toBeTrue();
  pull.labels.push({ name: "rechazado" });
  expect(await worker.fresh(b, worker.client(repo))).toBeFalse();
  pull.labels.length = 0;
  changes.add(2);
  expect(await worker.fresh(b, worker.client(repo))).toBeFalse();
  await boot().tick([repo]);
  expect(calls).toHaveLength(1);
});
test("a manual request arriving during normal planning cannot also enter a group", async () => {
  const { worker, calls, source } = sandbox();
  Object.assign(source(1, "a"), { mergeable: false });
  source(2, "b", ["src/other.ts"]);
  const plan = worker.plan.bind(worker);
  worker.plan = async (r) => {
    const group = await plan(r);
    expect(group?.items).toHaveLength(2);
    worker.requests.enqueue({ repo, num: 1, sha: hash("a") });
    return group;
  };
  await worker.tick([repo]);
  expect(calls).toEqual([]);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items).toEqual([{ pr: 1, head_sha: hash("a") }]);
});
test("an explicit retry of a known blocked result preserves both attempts and stays one-shot", async () => {
  const { worker, boot, calls, source, original } = sandbox();
  source(9, "a");
  original([9], "blocked", blockedReview);
  await worker.tick([repo]);
  const [child] = worker.all();
  worker.save(child, "hold", blockedReview);
  await worker.tick([repo]);
  expect(worker.all()[0].state).toBe("waiting");
  const request = { repo, num: 9, sha: hash("a") };
  worker.requests.enqueue(request);
  await boot().tick([repo]);
  const [retry, prior] = worker.all();
  expect(calls).toHaveLength(2);
  expect(retry).toMatchObject({
    isolatedFrom: child.id,
    manual: true,
    review: { model: "opus" },
  });
  expect(prior.recovery?.[0]).toMatchObject({ status: "sent", next: retry.id });
  expect(batchSummaries([prior])[0].verdict).toBe("blocked");
  worker.save(retry, "hold", blockedReview);
  await boot().tick([repo]);
  expect(calls).toHaveLength(2);
  expect(worker.requests.pending(repo)).toEqual([]);
});
test("a manual request waiting on another integration lets its recovery proceed", async () => {
  const { worker, calls, source, original } = sandbox();
  source(1, "a");
  const old = original([1]);
  worker.save({ ...old, pr: 45, head: hash("d") }, "hold", "CI failed twice");
  source(45, "d").head.ref = "claude/stitch-" + old.id;
  Object.assign(source(2, "b"), { mergeable: false });
  const request = { repo, num: 2, sha: hash("b") };
  worker.requests.enqueue(request);
  await worker.tick([repo]);
  expect(calls[0].items[0].pr).toBe(1);
  expect(worker.requests.pending(repo)).toEqual([request]);
  worker.save(worker.all()[0], "done");
  await worker.tick([repo]);
  expect(calls[1].items[0].pr).toBe(2);
  expect(worker.requests.pending(repo)).toEqual([]);
});
test("queued requests honor review pauses, quotas and uncertain dispatch outcomes", async () => {
  const { worker, boot, source } = sandbox();
  Object.assign(source(9, "a"), { mergeable_state: "dirty" });
  const request = { repo, num: 9, sha: hash("a") };
  worker.requests.enqueue(request);
  const change = (s: string) => worker.controls.change(new URLSearchParams(s), [repo]);
  let sent = 0;
  worker.request = (async () => {
    sent++;
    expect(worker.requests.pending(repo)).toEqual([]);
    throw Error("Lost reply");
  }) as unknown as typeof fetch;
  change("action=pause&revision=0");
  await worker.tick([repo]);
  change("action=resume&revision=1&limit=1&cap." + repo + "=0");
  await worker.tick([repo]);
  expect(sent).toBe(0);
  expect(worker.requests.pending(repo)).toEqual([request]);
  change("action=save&revision=2&limit=1&cap." + repo + "=");
  await expect(worker.tick([repo])).rejects.toThrow("Lost reply");
  expect(sent).toBe(1);
  const [b] = worker.all();
  expect(b.session).toBeUndefined();
  expect(worker.budget([repo]).remaining).toBe(0);
  worker.save(b, "hold", "No result after 1h");
  expect(reviewTarget(worker.all(), request)).toBeUndefined();
  await boot().tick([repo]);
  expect(worker.requests.pending(repo)).toEqual([]);
});
test("manually queued reviews recheck live source, scope, and reviewers before spending quota", async () => {
  for (const mode of ["draft", "closed", "fork", "sha", "base", "path", "changes", "label"]) {
    const { worker, calls, source, changes, files, writes } = sandbox();
    const p = source(5, "a");
    Object.assign(p, { mergeable: false });
    const request = { repo, num: 5, sha: p.head.sha };
    worker.requests.enqueue(request);
    if (mode === "draft") p.draft = true;
    if (mode === "closed") p.state = "closed";
    if (mode === "fork") p.head.repo.full_name = "other/fork";
    if (mode === "sha") p.head.sha = hash("e");
    if (mode === "base") p.base.ref = "main";
    if (mode === "path") files.set(5, ["src/auth/credentials.ts"]);
    if (mode === "changes") changes.add(5);
    if (mode === "label") Object.assign(p, { labels: [{ name: "stitch:rejected" }] });
    await worker.tick([repo]);
    expect(worker.requests.get(request)?.error).toBeTruthy();
    expect(worker.requests.pending(repo)).toEqual([]);
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
    expect(worker.budget([repo]).used).toBe(0);
  }
});
test("never bypass user pauses, rolling quota, or already dispatched work", async () => {
  const { worker, source, original, calls } = sandbox();
  source(8, "a");
  original([8]);
  const change = (s: string) => worker.controls.change(new URLSearchParams(s), [repo]);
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
    const b = original([5], "old", mode === "unknown" ? "No result after 1h" : blockedReview);
    if (mode === "review") changes.add(5);
    if (mode === "draft") p.draft = true;
    if (mode === "closed") p.state = "closed";
    if (mode === "fork") p.head.repo.full_name = "other/fork";
    if (mode === "other") p.base.ref = "main";
    if (mode === "protected") source(5, "b", ["src/server/secrets.ts"]);
    if (mode === "newer") worker.save({ ...b, id: "later" }, "done");
    await worker.tick([repo]);
    expect(calls).toHaveLength(0);
    expect(writes).toEqual([]);
    if (mode === "protected") expect(worker.all()[0].recovery?.[0].status).toBe("sensitive");
  }
});
test("a failed integration can be replaced only if the same untouched PR is still open and unopposed", async () => {
  for (const mode of ["ok", "different", "merged", "requested", "other"]) {
    const { worker, source, original, calls, changes, prs } = sandbox();
    source(1, "a");
    const b = original([1], "old");
    worker.save({ ...b, attempt: 2, pr: 45, head: hash("d") }, "hold", "CI failed twice");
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

test("only one confirmed timeout retry survives restart and consumes the remaining attempt", async () => {
  const s = sandbox();
  s.source(3, "a").additions = 500;
  s.original([3], "expired", "No result after 1h");
  await s.worker.tick([repo]);
  const b = s.worker.all()[0];
  expect(s.worker.recoveryEligibility(b)).toEqual({ eligible: true, timeout: true });
  expect((await s.worker.retryTimeout(b.id, () => false)).ok).toBeFalse();
  const result = await Promise.all([1, 2].map(() => s.worker.retryTimeout(b.id, () => true)));
  expect(result.filter((x) => x.ok).map((x) => x.code)).toEqual(["timeout-queued"]);
  expect(s.calls).toHaveLength(0);
  await s.boot().tick([repo]);
  expect(s.worker.findById(b.id)?.state).toBe("superseded");
  expect(s.worker.all().find((r) => r.recoveredFrom === b.id)).toMatchObject({
    attempt: 2,
    session: "cse_new",
    base_sha: s.base.sha,
  });
  await s.boot().tick([repo]);
  expect(s.calls).toHaveLength(1);
});
test("a timeout never overrides a changed source, a pause, a late result or an uncertain dispatch", async () => {
  for (const mode of ["moved", "late", "after", "changes", "newer"]) {
    const s = sandbox();
    const p = s.source(3, "a");
    const b = s.original([3], "old", "No result after 1h");
    const expired = s.worker.findById(b.id)!;
    for (const patch of [
      { session: undefined },
      { pr: 12 },
      { attempt: 2 },
      { reviewVerdict: "blocked" as const },
    ])
      expect(s.worker.recoveryEligibility({ ...expired, ...patch }).eligible).toBeFalse();
    expect(s.worker.recoveryEligibility(expired, { paused: true }).eligible).toBeFalse();
    const retry = () => s.worker.retryTimeout(b.id, () => true);
    if (mode === "after") expect((await retry()).ok).toBeTrue();
    if (mode === "late" || mode === "after") {
      const api = s.worker.client(repo);
      s.worker.client =
        () =>
        async (path, ...args) =>
          path.startsWith("git/matching-refs/")
            ? [{ ref: "refs/heads/claude/stitch-old" }]
            : api(path, ...args);
      if (mode === "late") expect((await retry()).code).toBe("late-result");
      else await s.worker.tick([repo]);
      expect(s.worker.findById(b.id)?.state).toBe("waiting");
    } else {
      if (mode === "moved") p.head.sha = hash("f");
      if (mode === "changes") s.changes.add(3);
      if (mode === "newer") s.original([3], "new");
      expect((await retry()).ok).toBeFalse();
    }
    expect(s.calls).toHaveLength(0);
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
          message: "Stitch-Result: late ok\nClaude-Session: https://claude.ai/code/session_other",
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
  worker.save({ ...b, pr: 22, head: hash("d"), base_sha: base.sha }, "hold", "CI timeout");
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

test("reconcileHolds bounds concurrency across 10x3 held batches and cuts latency by at least 60%", async () => {
  const runSweep = async (concurrencyEnv?: string) => {
    const q = new Queue();
    const prs = new Map<number, any>();
    const files = new Map<number, string[]>();
    let inFlight = 0;
    let maxInFlight = 0;
    let totalCalls = 0;
    for (let b = 0; b < 10; b++) {
      for (let j = 0; j < 3; j++) {
        const pr = b * 10 + j + 1;
        const sha = pr.toString(16).padStart(40, "0");
        const path = `src/mod-${pr}.ts`;
        files.set(pr, [path]);
        prs.set(pr, {
          state: "open",
          merged: false,
          number: pr,
          title: "PR " + pr,
          created_at: new Date().toISOString(),
          draft: false,
          head: {
            ref: "stitch/pr-" + pr,
            repo: { full_name: fullName(repo) },
            sha,
          },
          base: { ref: "develop" },
          changed_files: 1,
          additions: 10,
          deletions: 5,
        });
      }
    }
    const api = async (path: string) => {
      inFlight++;
      totalCalls++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(5);
      inFlight--;
      if (path === "branches/develop") return { commit: { sha: hash("c") } };
      if (path.startsWith("pulls/")) {
        const n = Number(path.split("/")[1]);
        if (path.includes("/files?"))
          return files.get(n)!.map((filename) => ({ filename, patch: "+" }));
        if (path.includes("/reviews?")) return [];
        return prs.get(n);
      }
      throw Error(path);
    };
    const env = concurrencyEnv ? { RECONCILE_CONCURRENCY: concurrencyEnv } : {};
    const worker = new ApprovedWorker(q, () => api, fetch, env);
    for (let b = 0; b < 10; b++) {
      const nums = [b * 10 + 1, b * 10 + 2, b * 10 + 3];
      worker.save(
        {
          id: `batch-${b}`,
          repo,
          base_sha: hash("e"),
          state: "hold",
          started: Date.now() - 30000,
          attempt: 1,
          session: "cse_previous",
          items: nums.map((pr) => ({
            pr,
            head_sha: prs.get(pr).head.sha,
            paths: files.get(pr)!,
            lines: 15,
          })),
        },
        "hold",
        "Blocked or unexpected result",
      );
    }
    const start = performance.now();
    await (worker as any).reconcileHolds([repo]);
    const elapsedMs = performance.now() - start;
    const states = worker.all().map((b) => ({
      id: b.id,
      state: b.state,
      prs: b.recovery?.map((r) => [r.pr, r.status]),
    }));
    return { elapsedMs, maxInFlight, totalCalls, states };
  };

  const serial = await runSweep("1");
  const parallel = await runSweep();
  const capped = await runSweep("3");

  expect(serial.maxInFlight).toBe(1);
  expect(parallel.maxInFlight).toBeGreaterThan(1);
  expect(parallel.maxInFlight).toBeLessThanOrEqual(5);
  expect(capped.maxInFlight).toBeGreaterThan(1);
  expect(capped.maxInFlight).toBeLessThanOrEqual(3);
  expect(parallel.totalCalls).toBe(serial.totalCalls);
  expect(parallel.elapsedMs).toBeLessThanOrEqual(serial.elapsedMs * 0.4);
  expect(parallel.states).toEqual(serial.states);
  expect(capped.states).toEqual(serial.states);
});

test("reconcileHolds caches branches/develop once per repo per sweep for staleApproval and unchangedOpusBlock", async () => {
  for (const kind of ["staleApproval", "unchangedOpusBlock"] as const) {
    const q = new Queue();
    const prs = new Map<number, any>();
    const files = new Map<number, string[]>();
    let baseCalls = 0;
    const currentBase = { sha: kind === "staleApproval" ? hash("f") : hash("e") };
    for (let i = 1; i <= 10; i++) {
      const sha = i.toString(16).padStart(40, "0");
      files.set(i, [`src/item-${i}.ts`]);
      prs.set(i, {
        state: "open",
        merged: false,
        number: i,
        title: "PR " + i,
        created_at: new Date().toISOString(),
        draft: false,
        head: {
          ref: "stitch/pr-" + i,
          repo: { full_name: fullName(repo) },
          sha,
        },
        base: { ref: "develop" },
        changed_files: 1,
        additions: 10,
        deletions: 5,
      });
    }
    const api = async (path: string) => {
      if (path === "branches/develop") {
        baseCalls++;
        await Bun.sleep(5);
        return { commit: { sha: currentBase.sha } };
      }
      if (path.startsWith("pulls/")) {
        const n = Number(path.split("/")[1]);
        if (path.includes("/files?"))
          return files.get(n)!.map((filename) => ({ filename, patch: "+" }));
        if (path.includes("/reviews?")) return [];
        return prs.get(n);
      }
      throw Error(path);
    };
    const worker = new ApprovedWorker(q, () => api);
    for (let i = 1; i <= 10; i++) {
      const batch: Batch = {
        id: `${kind}-${i}`,
        repo,
        base_sha: hash("e"),
        state: "hold",
        started: Date.now() - 30000,
        attempt: 1,
        session: "cse_previous",
        items: [
          {
            pr: i,
            head_sha: prs.get(i).head.sha,
            paths: files.get(i)!,
            lines: 15,
          },
        ],
      };
      if (kind === "staleApproval") {
        batch.reviewVerdict = "ok";
        worker.save(batch, "hold", "Inputs changed");
      } else {
        batch.review = classifyReview(batch.items, 1);
        batch.review.model = "opus";
        worker.save(batch, "hold", blockedReview);
      }
    }

    await (worker as any).reconcileHolds([repo]);
    expect(baseCalls).toBe(1);
    const expectedState = kind === "staleApproval" ? "recovering" : "waiting";
    for (let i = 1; i <= 10; i++) {
      expect(worker.findById(`${kind}-${i}`)?.state).toBe(expectedState);
    }

    // A later sweep must not reuse the previous sweep's branches/develop cache.
    currentBase.sha = hash("d");
    for (const b of worker.all()) {
      worker.save({ ...b, recoveryChecked: 0 }, b.state, b.message, b.reason);
    }
    await (worker as any).reconcileHolds([repo]);
    expect(baseCalls).toBe(2);
    if (kind === "unchangedOpusBlock") {
      for (let i = 1; i <= 10; i++) {
        expect(worker.findById(`${kind}-${i}`)?.state).toBe("recovering");
      }
    }
  }
});

test("resolveBatch preserves exact b.items ordering under out-of-order GitHub responses", async () => {
  const prs = new Map<number, any>();
  const itemPrs = [11, 22, 33, 44, 55, 66];
  for (const pr of itemPrs) {
    prs.set(pr, {
      state: "open",
      merged: false,
      number: pr,
      title: "PR " + pr,
      created_at: new Date().toISOString(),
      draft: false,
      head: {
        ref: "stitch/pr-" + pr,
        repo: { full_name: fullName(repo) },
        sha: pr.toString(16).padStart(40, "0"),
      },
      base: { ref: "develop" },
      changed_files: 1,
      additions: 10,
      deletions: 5,
    });
  }
  const b: Batch = {
    id: "ordered-batch",
    repo,
    base_sha: hash("e"),
    state: "hold",
    message: "Blocked or unexpected result",
    started: Date.now() - 30000,
    attempt: 1,
    session: "cse_previous",
    items: itemPrs.map((pr) => ({
      pr,
      head_sha: prs.get(pr).head.sha,
      paths: [`src/f-${pr}.ts`],
      lines: 15,
    })),
  };
  let inFlight = 0;
  let maxInFlight = 0;
  const api = async (path: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const n = Number(path.split("/")[1]) || 0;
    // Reverse delay so higher-numbered PRs resolve first.
    await Bun.sleep(Math.max(1, 35 - Math.floor(n / 2)));
    inFlight--;
    if (path.includes("/files?")) return [{ filename: `src/f-${n}.ts`, patch: "+" }];
    if (path.includes("/reviews?")) return [];
    return prs.get(n);
  };

  const rows = await resolveBatch(api, b, [b], { concurrency: 4 });
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(4);
  expect(rows.map((r) => r.pr)).toEqual(itemPrs);
  expect(rows.every((r) => r.status === "queued")).toBeTrue();
});

test("reconcileHolds isolates per-batch failures and honors pause and optimistic CAS guards", async () => {
  const q = new Queue();
  const prs = new Map<number, any>();
  for (let i = 1; i <= 5; i++) {
    prs.set(i, {
      state: "open",
      merged: false,
      number: i,
      title: "PR " + i,
      created_at: new Date().toISOString(),
      draft: false,
      head: {
        ref: "stitch/pr-" + i,
        repo: { full_name: fullName(repo) },
        sha: i.toString(16).padStart(40, "0"),
      },
      base: { ref: "develop" },
      changed_files: 1,
      additions: 10,
      deletions: 5,
    });
  }
  let casBatch: Batch | undefined;
  let workerRef: Worker | undefined;
  const api = async (path: string) => {
    const n = Number(path.split("/")[1]);
    await Bun.sleep(5);
    if (n === 3) throw Error("GitHub 502 on #3");
    // Simulate an operator overriding batch #4 mid-sweep before recordRecovery.
    if (n === 4 && path.includes("/reviews?") && casBatch && workerRef) {
      const target = casBatch;
      casBatch = undefined;
      workerRef.setResolution(target, {
        pr: 4,
        sha: prs.get(4).head.sha,
        status: "discarded",
        reason: "Manual override",
      });
    }
    if (path.includes("/files?")) return [{ filename: `src/f-${n}.ts`, patch: "+" }];
    if (path.includes("/reviews?")) return [];
    return prs.get(n);
  };
  const worker = new ApprovedWorker(q, () => api);
  workerRef = worker;
  for (let i = 1; i <= 5; i++) {
    const b: Batch = {
      id: `iso-${i}`,
      repo,
      base_sha: hash("e"),
      state: "hold",
      started: Date.now() - 30000,
      attempt: 1,
      session: "cse_previous",
      items: [
        {
          pr: i,
          head_sha: prs.get(i).head.sha,
          paths: [`src/f-${i}.ts`],
          lines: 15,
        },
      ],
    };
    worker.save(b, "hold", "Blocked or unexpected result");
    if (i === 4) casBatch = worker.findById("iso-4");
  }

  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    await (worker as any).reconcileHolds([repo]);
  } finally {
    console.warn = origWarn;
  }

  expect(worker.findById("iso-1")?.state).toBe("recovering");
  expect(worker.findById("iso-2")?.state).toBe("recovering");
  expect(worker.findById("iso-3")?.state).toBe("hold");
  expect(worker.findById("iso-4")?.state).toBe("discarded");
  expect(worker.findById("iso-5")?.state).toBe("recovering");
  expect(
    warnings.some(
      (w) =>
        w[0] === "Recovery pending" &&
        w[1] === repo &&
        w[2] === "iso-3" &&
        String(w[3]).includes("GitHub 502"),
    ),
  ).toBeTrue();
  expect(
    warnings.some(
      (w) =>
        w[0] === "Recovery pending" &&
        w[1] === repo &&
        w[2] === "iso-4" &&
        String(w[3]).includes("Recovery already claimed"),
    ),
  ).toBeTrue();

  // Mid-sweep pause prevents writing recoveries for the paused repo.
  const q2 = new Queue();
  let paused = false;
  let w2!: Worker;
  const api2 = async (path: string) => {
    const n = Number(path.split("/")[1]);
    await Bun.sleep(5);
    if (!paused && path.includes("/reviews?")) {
      paused = true;
      w2.controls.change(
        new URLSearchParams({
          action: "stop",
          scope: repo,
          revision: String(w2.controls.read().revision),
        }),
        [repo],
      );
    }
    if (path.includes("/files?")) return [{ filename: `src/f-${n}.ts`, patch: "+" }];
    if (path.includes("/reviews?")) return [];
    return prs.get(n);
  };
  w2 = new ApprovedWorker(q2, () => api2);
  for (let i = 1; i <= 3; i++) {
    w2.save(
      {
        id: `pause-${i}`,
        repo,
        base_sha: hash("e"),
        state: "hold",
        started: Date.now() - 30000,
        attempt: 1,
        session: "cse_previous",
        items: [
          {
            pr: i,
            head_sha: prs.get(i).head.sha,
            paths: [`src/f-${i}.ts`],
            lines: 15,
          },
        ],
      },
      "hold",
      "Blocked or unexpected result",
    );
  }
  const origWarn2 = console.warn;
  console.warn = () => {};
  try {
    await (w2 as any).reconcileHolds([repo]);
  } finally {
    console.warn = origWarn2;
  }
  for (let i = 1; i <= 3; i++) {
    expect(w2.findById(`pause-${i}`)?.state).toBe("hold");
  }
});

test("integrationReady enforces isOpenDevelopPR and branch-specific guards in both branches", async () => {
  const headSha = hash("b");
  const basePR = (number: number, ref: string) => ({
    number,
    state: "open",
    draft: false,
    merged: false,
    auto_merge: null,
    labels: [],
    base: { ref: "develop" },
    head: { ref, sha: headSha, repo: { full_name: fullName(repo) } },
  });

  expect(isOpenDevelopPR(basePR(10, "claude/stitch-prior"), fullName(repo), 10)).toBeTrue();
  for (const patch of [
    { number: 11 },
    { state: "closed" },
    { draft: true },
    { merged: true },
    { base: { ref: "main" } },
    { head: { ref: "claude/stitch-prior", sha: headSha, repo: { full_name: "fork/" + repo } } },
  ]) {
    expect(
      isOpenDevelopPR({ ...basePR(10, "claude/stitch-prior"), ...patch }, fullName(repo), 10),
    ).toBeFalse();
  }

  // Branch 1: mismatchedSession with prior superseded integration PR
  const prior: Batch = {
    id: "prior",
    repo,
    base_sha: hash("a"),
    state: "superseded",
    started: Date.now() - 60000,
    attempt: 1,
    session: "cse_prior",
    reviewVerdict: "ok",
    pr: 10,
    head: headSha,
    items: [{ pr: 23, head_sha: hash("c"), paths: ["src/app.ts"], lines: 5 }],
  };
  const lostSession: Batch = {
    id: "repair",
    repo,
    base_sha: hash("a"),
    state: "hold",
    message: mismatchedSession,
    started: Date.now(),
    attempt: 2,
    session: "cse_repair",
    previous_pr: 10,
    items: [{ pr: 23, head_sha: hash("c"), paths: ["src/app.ts"], lines: 5 }],
  };
  const makeApi =
    (prObj: object, requestedChanges = false) =>
    async (path: string) => {
      if (path.includes("/reviews?"))
        return requestedChanges ? [{ state: "CHANGES_REQUESTED" }] : [];
      return prObj;
    };
  expect(
    await integrationReady(makeApi(basePR(10, "claude/stitch-prior")), lostSession, prior),
  ).toBeTrue();
  for (const patch of [
    { state: "closed" },
    { draft: true },
    { merged: true },
    { auto_merge: { enabled_by: { login: "owner" } } },
    { labels: [{ name: "rejected" }] },
    { head: { ref: "claude/stitch-other", sha: headSha, repo: { full_name: fullName(repo) } } },
    { head: { ref: "claude/stitch-prior", sha: hash("9"), repo: { full_name: fullName(repo) } } },
  ]) {
    expect(
      await integrationReady(
        makeApi({ ...basePR(10, "claude/stitch-prior"), ...patch }),
        lostSession,
        prior,
      ),
    ).toBeFalse();
  }

  // Branch 2: normal replaceable batch (direct and non-direct)
  const normalBatch: Batch = {
    id: "batch-2",
    repo,
    base_sha: hash("a"),
    state: "hold",
    message: "CI failed twice",
    started: Date.now(),
    attempt: 1,
    session: "cse_2",
    pr: 20,
    head: headSha,
    items: [{ pr: 23, head_sha: hash("c"), paths: ["src/app.ts"], lines: 5 }],
  };
  expect(
    await integrationReady(makeApi(basePR(20, "claude/stitch-batch-2")), normalBatch),
  ).toBeTrue();
  expect(
    await integrationReady(makeApi(basePR(20, "claude/stitch-batch-2"), true), normalBatch),
  ).toBeFalse();
  expect(
    await integrationReady(
      makeApi({
        ...basePR(20, "claude/stitch-batch-2"),
        head: { ref: "claude/stitch-batch-2", sha: hash("9"), repo: { full_name: fullName(repo) } },
      }),
      normalBatch,
    ),
  ).toBeFalse();

  const directBatch: Batch = {
    ...normalBatch,
    direct: { branch: "stitch/direct-20", result: headSha, tree: hash("d") },
  };
  expect(await integrationReady(makeApi(basePR(20, "stitch/direct-20")), directBatch)).toBeTrue();
  for (const patch of [
    { auto_merge: { enabled_by: { login: "owner" } } },
    { labels: [{ name: "rejected" }] },
    { head: { ref: "stitch/other", sha: headSha, repo: { full_name: fullName(repo) } } },
  ]) {
    expect(
      await integrationReady(makeApi({ ...basePR(20, "stitch/direct-20"), ...patch }), directBatch),
    ).toBeFalse();
  }
});

test("an obsolete inspection can be reviewed once, including an already isolated source", async () => {
  const project = "spoty-stats";
  for (const scenario of [
    "safe",
    "large",
    "unknown",
    "wrong-parent",
    "changes",
    "rejected",
    "protected",
    "observing",
    "large-source",
    "unapproved",
  ]) {
    const s = sandbox(project);
    const path = scenario === "protected" ? "scripts/restore.ts" : "src/server/database.ts";
    const p = s.source(339, "a", [path]);
    if (scenario === "large-source") p.additions = 1300;
    if (scenario === "changes") s.changes.add(339);
    if (scenario === "rejected") Object.assign(p, { auto_merge: {} });
    const b = s.original([339]);
    b.review = classifyReview(b.items, 1);
    b.reviewVerdict = scenario === "unapproved" ? "blocked" : "ok";
    b.head = hash("f");
    b.isolatedFrom = "prior";
    b.recovery = [
      {
        pr: 339,
        sha: p.head.sha,
        status: scenario === "observing" ? "observing" : "sensitive",
        reason: "inspección",
      },
    ];
    s.worker.save(b, "hold", "Requiere inspección.", { code: "inspection_required" });
    const api = s.worker.client(project);
    s.worker.client = () => async (route, method, data) => {
      if (route === "commits/" + b.head)
        return {
          sha: b.head,
          parents: [{ sha: scenario === "wrong-parent" ? hash("1") : b.base_sha }],
          files: [{ filename: path }],
          stats: { total: scenario === "large" ? 1251 : scenario === "unknown" ? undefined : 15 },
        };
      return api(route, method, data);
    };
    await s.worker.tick([project]);
    expect(s.calls.length).toBe(scenario === "safe" ? 1 : 0);
    if (scenario === "safe") {
      expect(s.calls[0]).toMatchObject({
        base_sha: s.base.sha,
        items: [{ pr: 339, head_sha: p.head.sha }],
      });
      expect(s.worker.all()[1].state).toBe("superseded");
      await s.boot().tick([project]);
      expect(s.calls).toHaveLength(1);
    }
  }
});

test("a verified Loop handoff releases one idle job atomically and cannot override operator observation", () => {
  const s = sandbox();
  const p = s.source(1, "a");
  const b = s.original([1]);
  b.astra = { interrupted: true };
  const reason = "No se pudo confirmar la resolución de Astra. Revisar manualmente.";
  b.recovery = [{ pr: 1, sha: p.head.sha, status: "observing", reason }];
  s.worker.save(b, "observing", reason);
  expect(s.worker.resumeLoop(b, 1, hash("b"))).toBeFalse();
  expect(s.worker.resumeLoop(b, 1, p.head.sha)).toBeTrue();
  expect(s.worker.resumeLoop(b, 1, p.head.sha)).toBeFalse();
  expect(s.worker.findById(b.id)?.state).toBe("superseded");
  expect(s.q.list()[0].state).toBe("queued");
  const c = s.original([1], "second");
  c.recovery = [
    {
      pr: 1,
      sha: p.head.sha,
      status: "observing",
      reason: "En observación hasta que lo retomes desde el panel.",
    },
  ];
  s.worker.save(c, "observing", reason);
  expect(s.worker.resumeLoop(c, 1, p.head.sha)).toBeFalse();
  expect(s.q.list()[0].state).toBe("observing");
});

test("a shared review timeout releases only the approved source even after its sibling advances", () => {
  const s = sandbox();
  const a = s.source(1, "a");
  const b = s.source(2, "b");
  const prior = s.original([1, 2]);
  delete prior.session;
  prior.cloud = { phase: "review", jobs: [] };
  prior.recovery = prior.items.map((i) => ({
    pr: i.pr,
    sha: i.head_sha,
    status: "waiting",
    reason: "timeout",
  }));
  s.worker.save(prior, "waiting", remoteReviewTimeout);
  expect(s.worker.resumeLoop(prior, 1, a.head.sha)).toBeTrue();
  expect(s.worker.resumeLoop(prior, 2, b.head.sha)).toBeFalse();
  expect(s.q.list().find((j) => j.num === 2)?.state).toBe("waiting");
  const next = s.original([1], "next");
  s.worker.save(next, "awaiting");
  const w = s.boot();
  const updated = w.findById(prior.id)!;
  expect(w.resumeLoop(updated, 2, b.head.sha)).toBeTrue();
  expect(w.findById(next.id)?.state).toBe("awaiting");
  expect(w.findById(prior.id)?.recovery?.map((r) => r.loopHead)).toEqual([a.head.sha, b.head.sha]);
});

function timedOut() {
  const s = sandbox();
  s.source(3, "a").additions = 500;
  const b = s.original([3], "expired");
  b.started = Date.now() - 4 * 3600000;
  b.recovery = [{ pr: 3, status: "waiting", reason: "Sin resultado" }];
  s.worker.save(b, "waiting", "No result after 1h", { code: "result_timeout" });
  return { ...s, b };
}

test("a confirmed timeout automatically consumes just one fresh attempt across restarts", async () => {
  const s = timedOut();
  const worker = s.boot();
  worker.loopAdmission = (_r, n, sha, base) => n === 3 && sha === hash("a") && base === s.base.sha;
  await Promise.all([worker.tick([repo]), worker.tick([repo])]);
  expect(s.calls).toHaveLength(1);
  expect(worker.findById(s.b.id)?.state).toBe("superseded");
  const next = worker.findActive()[0];
  expect(next).toMatchObject({
    attempt: 2,
    recoveredFrom: s.b.id,
    base_sha: s.base.sha,
    session: "cse_new",
  });
  next.started -= 4 * 3600000;
  worker.save(next, "waiting", "No result after 1h", { code: "result_timeout" });
  await s.boot().tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(s.writes).toEqual([]);
});

test("a confirmed timeout cannot block a sibling or bypass live review gates", async () => {
  for (const mode of ["manual", "loop", "changes", "late", "pause", "quota", "unknown", "young"]) {
    const s = timedOut();
    if (mode === "manual") s.b.manual = true;
    if (mode === "unknown") delete s.b.session;
    if (mode === "young") s.b.started = Date.now();
    s.worker.save(s.b, "waiting", s.b.message, s.b.reason);
    if (mode === "changes") s.changes.add(3);
    if (mode === "pause")
      s.worker.controls.change(new URLSearchParams("action=pause&revision=0"), [repo]);
    if (mode === "quota")
      s.worker.controls.change(new URLSearchParams("action=save&limit=1&revision=0"), [repo]);
    if (mode === "late") {
      let reads = 0;
      const api = s.worker.client(repo);
      s.worker.client = () => async (path, method) =>
        path.startsWith("git/matching-refs/") && ++reads > 1
          ? [{ ref: "refs/heads/claude/stitch-expired" }]
          : api(path, method);
    }
    if (mode === "loop") {
      s.worker.loopAdmission = (_r, n) => n === 4;
      Object.assign(s.source(4, "b"), { created_at: "2026-01-01T00:00:00Z", additions: 500 });
    }
    await s.worker.tick([repo]);
    expect(s.calls.length).toBe(mode === "loop" ? 1 : 0);
    if (mode === "loop") expect(s.worker.findActive()[0].items.map((i) => i.pr)).toEqual([4]);
    expect(s.worker.findById(s.b.id)?.state).toBe("waiting");
  }
});

test("a confirmed timeout waits for the entire group and atomically claims the current snapshot", async () => {
  const s = sandbox();
  s.source(3, "a");
  s.source(4, "b", ["src/other.ts"]);
  const b = s.original([3, 4], "expired");
  b.started = Date.now() - 4 * 3600000;
  const resetPoll = () =>
    s.worker.save({ ...b, recoveryChecked: 0 }, "waiting", "No result after 1h", {
      code: "result_timeout",
    });
  resetPoll();
  s.worker.loopAdmission = (_repo, n) => n === 3;
  await s.worker.tick([repo]);
  expect(s.calls).toHaveLength(0);
  expect(s.worker.findPending(repo)).toBeUndefined();
  resetPoll();
  s.worker.loopAdmission = () => true;
  s.q.db.run(`CREATE TEMP TRIGGER fail_retry BEFORE INSERT ON batches WHEN NEW.id != 'expired'
    BEGIN SELECT RAISE(ABORT,'retry write failed'); END`);
  await s.worker.tick([repo]);
  expect(s.calls).toHaveLength(0);
  expect(s.worker.findById(b.id)?.state).toBe("waiting");
  s.q.db.run("DROP TRIGGER fail_retry");
  resetPoll();
  const worker = s.boot();
  worker.loopAdmission = () => true;
  await worker.tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(worker.findActive()[0].items.map((i) => i.pr)).toEqual([3, 4]);
  expect(worker.findById(b.id)?.state).toBe("superseded");
});

test("a confirmed timeout never replaces a session changed during the final ref check", async () => {
  const s = timedOut();
  const api = s.worker.client(repo);
  let reads = 0;
  s.worker.client =
    () =>
    async (path, ...args) => {
      if (path.startsWith("git/matching-refs/") && ++reads === 2)
        s.worker.save({ ...s.b, session: "cse_other" }, "waiting", s.b.message, s.b.reason);
      return api(path, ...args);
    };
  await s.worker.tick([repo]);
  expect(reads).toBe(2);
  expect(s.calls).toHaveLength(0);
  expect(s.worker.findById(s.b.id)).toMatchObject({ session: "cse_other", state: "waiting" });
});

test("a confirmed timeout can retry approved sources once when Loop verifies a sibling defect", async () => {
  for (const mode of ["split", "stale", "late", "all rejected", "rollback"]) {
    const s = sandbox();
    s.source(3, "a");
    s.source(4, "b", ["src/other.ts"]);
    const b = s.original([3, 4], "expired");
    b.started = Date.now() - 4 * 3600000;
    s.worker.save(b, "waiting", "No result after 1h", { code: "result_timeout" });
    s.worker.loopAdmission = (_repo, n) => n === 3 && mode !== "all rejected";
    let current = true;
    s.worker.loopTimeoutRepair = (prior, n, sha, base) =>
      current &&
      prior.id === b.id &&
      base === s.base.sha &&
      ((n === 4 && sha === hash("b")) || mode === "all rejected");
    const api = s.worker.client(repo);
    let refs = 0;
    s.worker.client =
      () =>
      async (path, ...args) => {
        if (path.startsWith("git/matching-refs/") && ++refs === 2) {
          if (mode === "stale") current = false;
          if (mode === "late") return [{ ref: "refs/heads/claude/stitch-expired" }];
        }
        return api(path, ...args);
      };
    if (mode === "rollback")
      s.q.db.run(`CREATE TEMP TRIGGER fail_split BEFORE INSERT ON batches WHEN NEW.id != 'expired'
        BEGIN SELECT RAISE(ABORT,'retry write failed'); END`);
    await s.worker.tick([repo]);
    expect(s.writes).toEqual([]);
    const prior = s.worker.findById(b.id)!;
    expect(prior.state).toBe("waiting");
    if (mode !== "split") {
      expect(s.calls).toHaveLength(0);
      expect(prior.recovery?.some((r) => r.next)).toBeFalsy();
      continue;
    }
    const next = s.worker.findActive()[0];
    expect(next).toMatchObject({ attempt: 2, recoveredFrom: b.id });
    expect(next.items.map((i) => i.pr)).toEqual([3]);
    expect(prior.recovery).toMatchObject([
      { pr: 3, sha: hash("a"), status: "sent", next: next.id },
      { pr: 4, sha: hash("b"), status: "waiting" },
    ]);
    const restarted = s.boot();
    expect(restarted.canRetryTimeout(prior)).toBeFalse();
    restarted.save(next, "done");
    const poll = async () => {
      const snapshot = restarted.findById(b.id)!;
      restarted.save(
        { ...snapshot, recoveryChecked: 0 },
        "waiting",
        snapshot.message,
        snapshot.reason,
      );
      await restarted.tick([repo]);
      return restarted.findById(b.id)?.recovery?.[1];
    };
    expect(await poll()).toMatchObject({ status: "waiting", timeoutRepair: true });
    s.source(4, "d", ["src/other.ts"]);
    restarted.loopAdmission = () => false;
    expect(await poll()).toMatchObject({ status: "queued", sha: hash("d") });
    expect(s.calls).toHaveLength(1);
  }
});
