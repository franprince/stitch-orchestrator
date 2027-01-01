import { expect, test } from "bun:test";
import { baseChangedDuringCI } from "./auto-recovery";
import { reviewable } from "./candidate";
import { workflows } from "./ci-config";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { registeredProject } from "./fixtures/project";
import { ProjectBatch } from "./project-batch";
import {
  ensureBatchState,
  liveSelection,
  selectionAdvancing,
  selectionIdle,
  selectionStaleMs,
} from "./project-evidence";
import { projectUsage } from "./project-planner";
import { fullName, Queue } from "./queue";
import { quota } from "./quota";
import { loopBudget } from "./review/loop-budget";
import { LoopEffects } from "./review/receipts";
import { classifyReview, inspectionOnly } from "./review/review-model";
import type { Batch } from "./worker";

const repos = ["nihongo-renshuu", "spoty-stats", "asaichi-coffee", "brave-video-downloader"];
const now = Date.now(),
  day = 86400000;
test("unlimited daily routine sessions keep pause, project caps and concurrency", () => {
  const worker = new ApprovedWorker(new Queue());
  const form = new URLSearchParams(
    "action=save&revision=0&limit=0&parallelBatches=2&cap.spoty-stats=0&cap.asaichi-coffee=1",
  );
  expect(worker.controls.change(form, repos)).toBe("save");
  const history = Array.from({ length: 400 }, (_, i) => ({
    repo: repos[i % 4],
    started: now - 400 + i,
  }));
  expect(quota(history, repos, now, worker.controls.read(), [repos[3]])).toMatchObject({
    remaining: null,
    nextAt: null,
    used: 400,
    order: [repos[0]],
    parallelBatches: 2,
  });
});

test("one first turn per project, two flex slots, then a rolling wait", () => {
  const history: { started: number; repo: string }[] = [];
  for (let n = 0; n < 6; n++) {
    const { order } = quota(history, repos, now);
    expect(order[0]).toBe(repos[n % 4]);
    history.push({ repo: order[0], started: now - 60 + n });
  }
  expect(quota(history, repos, now)).toMatchObject({
    remaining: 0,
    order: [],
    nextAt: now - 60 + day,
  });
  const next = quota(history, repos, now - 60 + day);
  expect(next.remaining).toBe(1);
  expect(next.order[0]).toBe(repos[2]);
  expect(
    quota(
      history.slice(0, 3).map((b) => ({ ...b, repo: repos[0] })),
      repos,
      now,
    ).order,
  ).toEqual(repos.slice(1));
  expect(quota(history, repos.slice(1), now).remaining).toBe(0);
});
test("a failed integration waits for its turn and does not spend a seventh session", async () => {
  const worker = new ApprovedWorker(
    new Queue(),
    () => async (path) => {
      if (path === "branches/develop") return { commit: { sha: "base" } };
      if (path.startsWith("pulls/12/reviews?")) return [];
      if (path.startsWith("commits/"))
        return {
          check_runs: [
            {
              app: { id: 15368 },
              name: "Verify",
              status: "completed",
              conclusion: "failure",
            },
          ],
        };
      if (path === "pulls/12")
        return {
          state: "open",
          base: { ref: "develop" },
          head: {
            sha: "head",
            ref: "claude/stitch-id",
            repo: { full_name: fullName(repos[0]) },
          },
        };
      throw Error(path);
    },
    fetch,
    {
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_x",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "mock",
    },
  );
  const b: Batch = {
    id: "id",
    repo: repos[0],
    state: "checking",
    items: [],
    started: now,
    pr: 12,
    attempt: 1,
    head: "head",
    base_sha: "base",
  };
  for (let n = 0; n < 5; n++) worker.save({ ...b, id: String(n), started: now - 1000 }, "done");
  worker.save(b, "checking");
  let launches = 0;
  worker.launch = async () => {
    launches++;
  };
  await worker.tick(repos);
  await worker.tick(repos);
  expect(worker.all()[0].state).toBe("retryQueued");
  expect(launches).toBe(0);
  for (const item of worker.all().slice(1))
    worker.save({ ...item, started: now - day - 1000 }, "done");
  worker.plan = async () => undefined;
  await worker.tick(repos);
  expect(launches).toBe(1);
});
test("ordinary backend goes to Opus even on tiny patches, protected files stay out", () => {
  for (const path of [
    "src/server/insights.ts",
    "tests/server/insights.test.ts",
    "app/api/report.ts",
    "backend/metrics.ts",
  ]) {
    expect(reviewable(path)).toBeTrue();
    expect(classifyReview([{ paths: [path], lines: 12 }], 1)).toMatchObject({
      model: "opus",
      reasons: ["backend"],
    });
  }
  for (const path of ["src/server/.env", "src/server/credentials.json", "src/server/secrets.ts"])
    expect(reviewable(path)).toBeFalse();
  expect(inspectionOnly({ paths: ["src/server/foo.ts"], lines: 1251 })).toBeTrue();
});
test("isolate data PRs, validate their result and stop before any GitHub mutation", async () => {
  const repo = repos[1],
    sha = "a".repeat(40);
  const paths = [
    "src/server/database.ts",
    "src/server/importer/backup.ts",
    "tests/server/archive.test.ts",
  ];
  const pull = {
    state: "open",
    number: 260,
    created_at: "2026-01-01",
    draft: false,
    title: "Archive",
    changed_files: 3,
    additions: 2274,
    deletions: 260,
    base: { ref: "develop" },
    head: { ref: "stitch/change", sha, repo: { full_name: fullName(repo) } },
  };
  const files = paths.map((filename) => ({ filename, patch: "+" }));
  const w = new ApprovedWorker(new Queue(), () => async (path, method) => {
    if (method) throw Error("unexpected write");
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path.startsWith("pulls?")) return [pull, { ...pull, number: 263 }];
    if (path === "pulls/260") return pull;
    if (path.includes("/files?")) return files;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("git/"))
      return [{ ref: "refs/heads/claude/stitch-id", object: { sha: "reviewed" } }];
    if (path === "commits/reviewed")
      return {
        sha: "reviewed",
        commit: {
          message: "Stitch-Result: id ok\nClaude-Session: https://claude.ai/code/session_123",
        },
        parents: [{ sha: "base" }],
        stats: { total: 2534 },
        files,
      };
    throw Error(path);
  });
  const plan = (await w.plan(repo))!;
  expect(plan.items.map((i) => i.pr)).toEqual([260]);
  const b: Batch = {
    ...plan,
    state: "awaiting",
    started: now,
    attempt: 1,
    id: "id",
    session: "cse_123",
    review: classifyReview(plan.items, 1),
  };
  await w.step(b);
  expect(b.state).toBe("hold");
  expect(b.head).toBe("reviewed");
  expect(b.message).toContain("Opus");
  expect(b.pr).toBeUndefined();
});
test("large backlogs paginate and advance past an ineligible window", async () => {
  const repo = repos[1];
  const list = Array.from({ length: 102 }, (_, i) => ({
    number: i + 1,
    state: "open",
    title: "test",
    created_at: "2026-01-01",
    draft: false,
    changed_files: i < 15 ? 50 : 1,
    additions: 10,
    deletions: 0,
    base: { ref: "develop" },
    head: {
      ref: "stitch/" + i,
      sha: "a".repeat(40),
      repo: { full_name: fullName(repo) },
    },
  }));
  const w = new ApprovedWorker(new Queue(), () => async (path) => {
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path.startsWith("pulls?"))
      return path.endsWith("page=1") ? list.slice(0, 100) : list.slice(100);
    if (path === "branches/develop") return { commit: { sha: "base" } };
    const n = Number(path.split("/")[1]);
    return path.includes("files?") ? [{ filename: "src/" + n + ".ts", patch: "+" }] : list[n - 1];
  });
  expect(await w.plan(repo)).toBeUndefined();
  expect((await w.plan(repo))?.items.map((i) => i.pr)).toEqual([16, 17, 18, 19, 20]);
  list[101].head.ref = "claude/stitch-active";
  expect(await w.plan(repo)).toBeUndefined();
});
function batchQueue(count: number, repo = repos[0]) {
  const pulls = Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    state: "open",
    title: "PR " + (i + 1),
    created_at: new Date(now - 60000).toISOString(),
    draft: false,
    changed_files: 1,
    additions: 80,
    deletions: 0,
    base: { ref: "develop" },
    head: {
      ref: "stitch/" + i,
      sha: (i + 1).toString(16).padStart(40, "0"),
      repo: { full_name: fullName(repo) },
    },
    paths: ["src/" + (i + 1) + ".ts"],
  }));
  const calls: { items: { pr: number; head_sha: string }[] }[] = [];
  const worker = new ApprovedWorker(
    new Queue(),
    () => async (path) => {
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.startsWith("pulls?")) return pulls;
      if (path.includes("/reviews?")) return [];
      if (path === "branches/develop") return { commit: { sha: "base" } };
      const p = pulls[Number(path.split("/")[1]) - 1];
      return path.includes("/files?") ? p.paths.map((filename) => ({ filename, patch: "+" })) : p;
    },
    (async (_: string, options: RequestInit) => {
      calls.push(JSON.parse(JSON.parse(String(options.body)).text));
      return Response.json({ claude_code_session_id: "cse_test" });
    }) as unknown as typeof fetch,
    {
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "mock",
    },
  );
  function configure(size: number) {
    const form = new URLSearchParams({
      action: "save",
      revision: String(worker.controls.read().revision),
      limit: "6",
      batchSize: String(size),
    });
    expect(worker.controls.change(form, [repo])).toBe("save");
  }
  return { worker, repo, pulls, calls, configure };
}
test("a saved Loop selection blocks unrelated manual and automatic reviews until release", async () => {
  const { worker, repo, pulls, calls } = batchQueue(6);
  const db = worker.q.db;
  registeredProject(db, repo);
  ensureBatchState(db);
  const turn = [{ pr: 1, sha: pulls[0].head.sha, since: now }];
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ turn })]);
  worker.loopAdmission = (_r, num) => num !== 1;
  worker.requests.enqueue({ repo, num: 2, sha: pulls[1].head.sha });
  await worker.tick([repo]);
  expect(calls).toEqual([]);
  expect(worker.requests.pending(repo).map((r) => r.num)).toEqual([2]);
  expect(await worker.plan(repo)).toBeUndefined();
  db.run("DELETE FROM project_batch_state WHERE repo=?", [repo]);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items[0].pr).toBe(2);
});

test("a selection that Loop stopped reconciling releases the project to other work", async () => {
  const { worker, repo, pulls, calls } = batchQueue(6);
  const db = worker.q.db;
  registeredProject(db, repo);
  ensureBatchState(db);
  const turn = [{ pr: 1, sha: pulls[0].head.sha, since: now }];
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ turn })]);
  worker.loopAdmission = (_r, num) => num !== 1;
  worker.requests.enqueue({ repo, num: 2, sha: pulls[1].head.sha });
  // A restart or a slow poll leaves no record and releases nothing.
  expect(liveSelection(db, repo, Date.now() + selectionStaleMs).map((m) => m.pr)).toEqual([1]);
  selectionIdle(db, repo, Date.now());
  await worker.tick([repo]);
  expect(calls).toEqual([]);
  expect(liveSelection(db, repo).map((m) => m.pr)).toEqual([1]);
  selectionAdvancing(db, repo);
  selectionIdle(db, repo, Date.now() - selectionStaleMs);
  expect(liveSelection(db, repo)).toEqual([]);
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items[0].pr).toBe(2);
  // Loop honors its saved selection again as soon as it can advance.
  selectionAdvancing(db, repo);
  expect(liveSelection(db, repo).map((m) => m.pr)).toEqual([1]);
});

test("an integrating batch stays selected even without a recent Loop pass", () => {
  const { worker, repo, pulls } = batchQueue(2);
  const db = worker.q.db;
  registeredProject(db, repo);
  ensureBatchState(db);
  const members = pulls.map((p) => ({ pr: p.number, sha: p.head.sha }));
  const active = { members, id: "g", base: "b".repeat(40), created: now };
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ active })]);
  selectionIdle(db, repo, Date.now() - selectionStaleMs);
  expect(liveSelection(db, repo)).toEqual(members);
});

test("an idle recovery owner yields the project to a Loop selection of other PRs", async () => {
  for (const mode of ["idle", "pending CI", "owner selected"]) {
    const { worker, repo, pulls } = batchQueue(3);
    const db = worker.q.db;
    registeredProject(db, repo);
    ensureBatchState(db);
    const owned = pulls[2];
    const owner: Batch = {
      repo,
      id: "owner-" + mode,
      state: "recovering",
      started: now - 3600000,
      base_sha: "old",
      attempt: 1,
      items: [{ pr: 3, paths: owned.paths, lines: 80, head_sha: "a".repeat(40) }],
      pr: 3,
      session: "cse_done",
      head: "b".repeat(40),
      reviewVerdict: "ok",
      direct: {
        branch: owned.head.ref,
        tree: "tree",
        result: "result",
        ci: { after: 1, start: now - 3600000, pending: mode === "pending CI" },
      },
      recoveryChecked: Date.now(),
      recovery: [{ pr: 3, sha: owned.head.sha, status: "queued", reason: "New review" }],
    };
    worker.save(owner, "recovering", baseChangedDuringCI);
    const member = mode === "owner selected" ? owned : pulls[0];
    const turn = [{ pr: member.number, sha: member.head.sha, since: now }];
    db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ turn })]);
    worker.loopSelected = () => true;
    worker.loopAdmission = () => true;
    await worker.tick([repo]);
    const started = worker
      .all()
      .filter((b) => b.id !== owner.id)
      .map((b) => b.items.map((i) => i.pr));
    expect(started).toEqual(mode === "idle" ? [[1]] : []);
    expect(worker.findById(owner.id)?.state).toBe("recovering");
  }
});

test("the external writer rechecks all selected members and heads before launching", async () => {
  const { worker, repo, pulls } = batchQueue(2);
  const db = worker.q.db;
  registeredProject(db, repo);
  ensureBatchState(db);
  const turn = pulls.map((p) => ({ pr: p.number, sha: p.head.sha, since: now }));
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [repo, "w", JSON.stringify({ turn })]);
  worker.loopSelected = () => true;
  const client = worker.client;
  worker.client = (r) => async (path, method, data) => {
    const second = pulls[1].head;
    if (path.startsWith("actions/runs?") && path.includes(second.sha))
      return {
        workflow_runs: [
          {
            id: 17,
            status: "in_progress",
            event: "pull_request",
            head_sha: second.sha,
            head_branch: second.ref,
            path: ".github/workflows/" + workflows[r],
          },
        ],
      };
    return client(r)(path, method, data);
  };
  expect(await worker.plan(repo)).toBeUndefined();
  worker.client = client;
  const plan = await worker.plan(repo);
  expect(plan?.items.map((i) => i.pr)).toEqual([1, 2]);
  if (!plan) throw Error("Missing selected pair");
  await worker.launch({ ...plan, items: plan.items.slice(0, 1) });
  expect(worker.all()).toHaveLength(0);
  await worker.launch({
    ...plan,
    items: plan.items.map((i) => ({ ...i, head_sha: "a".repeat(40) })),
  });
  expect(worker.all()).toHaveLength(0);
});

test("a single session covers five compatible PRs and leaves the rest queued", async () => {
  const { worker, repo, pulls, calls } = batchQueue(8);
  pulls[2].paths = pulls[1].paths;
  pulls[4].paths = [".github/workflows/ci.yml"];
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items).toEqual(
    [1, 2, 4, 6, 7].map((pr) => ({ pr, head_sha: pulls[pr - 1].head.sha })),
  );
  expect(worker.all()[0].review).toMatchObject({
    model: "opus",
    files: 5,
    lines: 400,
  });
  expect(worker.budget([repo]).used).toBe(1);
  expect(
    worker.q
      .list()
      .filter((j) => j.state === "queued")
      .map((j) => j.num),
  ).toEqual([3, 5, 8]);
});
test("the configured maximum applies to new batches without waiting to fill them", async () => {
  const { worker, repo, pulls, configure } = batchQueue(4);
  const plan = async () => (await worker.plan(repo))?.items.map((i) => i.pr);
  expect(await plan()).toEqual([1, 2, 3, 4]);
  configure(3);
  expect(await plan()).toEqual([1, 2, 3]);
  configure(1);
  expect(await plan()).toBeUndefined();
  pulls[0].created_at = new Date(now - 3600001).toISOString();
  expect(await plan()).toEqual([1]);
  configure(5);
  pulls.splice(2);
  expect(await plan()).toEqual([1, 2]);
});
test("a shared test file keeps three PRs separate even when all fit the batch limit", async () => {
  const { worker, repo, pulls } = batchQueue(3, "brave-video-downloader");
  const plan = async () => (await worker.plan(repo))?.items.map((i) => i.pr);
  for (const p of pulls) {
    p.paths.push("helper/tests/test_downloads.py");
    p.changed_files = p.paths.length;
  }
  expect(await plan()).toBeUndefined();
  for (const p of pulls) p.created_at = new Date(now - 3600001).toISOString();
  expect(await plan()).toEqual([1]);
  for (const p of pulls) p.paths[1] = "helper/tests/test_downloads_" + p.number + ".py";
  expect(await plan()).toEqual([1, 2, 3]);
});
test("oversized combinations skip only the PR that does not fit", async () => {
  const { worker, repo, pulls } = batchQueue(5);
  pulls[0].additions = 1250;
  pulls[1].additions = 1100;
  pulls[2].additions = 150;
  pulls[2].deletions = 1;
  pulls[3].additions = 150;
  expect((await worker.plan(repo))?.items.map((i) => i.pr)).toEqual([1, 2, 4]);
});
test("the largest setting respects the file budget for one result commit", async () => {
  const { worker, repo, pulls, configure } = batchQueue(16);
  configure(15);
  expect((await worker.plan(repo))?.items).toHaveLength(15);
  for (const p of pulls) {
    p.changed_files = 30;
    p.paths = Array.from({ length: 30 }, (_, i) => `src/${p.number}/${i}.ts`);
  }
  const plan = await worker.plan(repo);
  expect(plan?.items).toHaveLength(10);
  expect(plan?.items.flatMap((i) => i.paths)).toHaveLength(300);
});
test("lowering the size leaves every original SHA on the existing CI retry", async () => {
  const { worker, repo, pulls, calls, configure } = batchQueue(5);
  await worker.tick([repo]);
  const [original] = worker.all();
  worker.save({ ...original, pr: 100, head: "result" }, "retryQueued");
  const api = worker.client(repo);
  worker.client = () => async (path) => {
    if (path.startsWith("pulls/100/reviews?")) return [];
    if (path === "pulls/100")
      return {
        ...pulls[0],
        number: 100,
        head: {
          ...pulls[0].head,
          ref: "claude/stitch-" + original.id,
          sha: "result",
        },
      };
    if (path.includes("check-runs"))
      return {
        check_runs: [{ app: { id: 15368 }, name: "Verify", conclusion: "failure" }],
      };
    return api(path);
  };
  configure(2);
  await worker.tick([repo]);
  expect(calls[1].items).toEqual(calls[0].items);
  expect(worker.all()[0].attempt).toBe(2);
  expect(worker.budget([repo]).used).toBe(2);
});
test("a lower maximum during planning prevents a stale dispatch", async () => {
  const { worker, repo, calls, configure } = batchQueue(5);
  const plan = worker.plan.bind(worker);
  worker.plan = async (r) => {
    const batch = await plan(r);
    configure(2);
    return batch;
  };
  await worker.tick([repo]);
  expect(calls).toEqual([]);
  expect(worker.all()).toEqual([]);
});
test("raising the budget wakes Spoty, lowering it keeps history, pausing during planning prevents dispatch", async () => {
  const w = new ApprovedWorker(new Queue());
  for (let n = 0; n < 6; n++)
    w.save(
      {
        repo: repos[0],
        attempt: 1,
        id: String(n),
        started: now + n,
        items: [],
        base_sha: "base",
        state: "done",
      },
      "done",
    );
  const dispatched: string[] = [];
  const plan = (repo: string) => ({
    repo,
    base_sha: "base",
    items: [{ pr: 1, paths: ["src/x.ts"], head_sha: "head" }],
  });
  w.plan = async (r) => (r === repos[1] ? plan(r) : undefined);
  w.launch = async (p) => {
    dispatched.push(p.repo);
  };
  await w.tick(repos);
  expect(dispatched).toHaveLength(0);
  const change = (s: string) => w.controls.change(new URLSearchParams(s), repos);
  change("action=resume&revision=0&limit=100&parallelBatches=1");
  expect(w.budget(repos)).toMatchObject({ remaining: 94, used: 6 });
  await w.tick(repos);
  expect(dispatched).toEqual([repos[1]]);
  change("action=save&revision=1&limit=2");
  expect(w.budget(repos)).toMatchObject({
    used: 6,
    nextAt: now + 4 + day,
    order: [],
  });
  change("action=resume&revision=2&limit=100");
  w.plan = async (r) => {
    change("action=pause&revision=3");
    return plan(r);
  };
  await w.tick(repos);
  expect(dispatched).toHaveLength(1);
  expect(w.budget(repos).paused).toBeTrue();
});
test("overlapping full pauses stop active jobs and network writes without changing real quota or timestamps", async () => {
  const calls: string[] = [];
  const w = new ApprovedWorker(new Queue(), (repo) => async () => {
    calls.push(repo);
    return [];
  });
  const repo = repos[0];
  const change = (s: string, t: number) =>
    w.controls.change(new URLSearchParams(s), repos, repos, t);
  const client = w.client(repo);
  w.save(
    {
      repo,
      attempt: 1,
      id: "batch",
      started: now,
      items: [],
      base_sha: "a",
      state: "awaiting",
    },
    "awaiting",
  );
  change("action=stop&scope=" + repo + "&revision=0", now + 10);
  change("action=stop&scope=*&revision=1", now + 15);
  await w.tick(repos);
  await expect(client("pulls", "POST", {})).rejects.toThrow("pausa");
  expect(calls).toHaveLength(0);
  change("action=start&scope=*&revision=2", now + 25);
  await w.tick([repo]);
  expect(calls).toHaveLength(0);
  change("action=start&scope=" + repo + "&revision=3", now + 35);
  expect(w.controls.elapsed(repo, now, now + 50)).toBe(25);
  expect(w.controls.elapsed(repos[1], now, now + 50)).toBe(40);
  await w.tick(repos);
  expect(calls.sort()).toEqual([...repos].sort());
  expect(w.budget(repos).used).toBe(1);
  expect(w.all()[0].started).toBe(now);
});
test("external and deleted fork claude/stitch- PRs do not block batch planning or tick", async () => {
  const { worker, repo, pulls, calls } = batchQueue(5);
  const forkPRs = [
    {
      number: 999,
      state: "open",
      title: "Fork integration",
      created_at: new Date(now - 60000).toISOString(),
      draft: false,
      base: { ref: "develop" },
      head: {
        ref: "claude/stitch-marker",
        sha: "b".repeat(40),
        repo: { full_name: "external-user/" + repo },
      },
    },
    {
      number: 1000,
      state: "open",
      title: "Deleted fork integration",
      created_at: new Date(now - 60000).toISOString(),
      draft: false,
      base: { ref: "develop" },
      head: {
        ref: "claude/stitch-deleted",
        sha: "c".repeat(40),
        repo: null,
      },
    },
  ];
  const baseClient = worker.client(repo);
  let sameRepoIntegration = false;
  worker.client = () => async (path, method, body) => {
    if (path.startsWith("pulls?")) {
      const extra = sameRepoIntegration
        ? [
            {
              number: 1001,
              state: "open",
              title: "Real integration",
              created_at: new Date(now - 60000).toISOString(),
              draft: false,
              base: { ref: "develop" },
              head: {
                ref: "claude/stitch-active",
                sha: "d".repeat(40),
                repo: { full_name: fullName(repo) },
              },
            },
          ]
        : [];
      return [...pulls, ...forkPRs, ...extra];
    }
    return baseClient(path, method, body);
  };
  expect((await worker.plan(repo))?.items.map((i) => i.pr)).toEqual([1, 2, 3, 4, 5]);
  sameRepoIntegration = true;
  expect(await worker.plan(repo)).toBeUndefined();
  sameRepoIntegration = false;
  await worker.tick([repo]);
  expect(calls).toHaveLength(1);
  expect(calls[0].items.map((i) => i.pr)).toEqual([1, 2, 3, 4, 5]);
});

function projects() {
  const dispatched: string[] = [];
  const env: Record<string, string> = {};
  for (const repo of repos) {
    const prefix = repo.toUpperCase().replaceAll("-", "_");
    env[prefix + "_ROUTINE_ID"] = "trig_test";
    env[prefix + "_ROUTINE_TOKEN"] = "mock";
  }
  const request = (async (_url: string, options: RequestInit) => {
    const { repository } = JSON.parse(JSON.parse(String(options.body)).text);
    dispatched.push(repository);
    return Response.json({ claude_code_session_id: "cse_test" });
  }) as unknown as typeof fetch;
  const q = new Queue();
  function boot() {
    const w = new ApprovedWorker(
      q,
      () => async (path) => {
        if (path.startsWith("git/matching-refs/")) return [];
        throw Error(path);
      },
      request,
      env,
    );
    w.plan = async (repo) => ({
      repo,
      base_sha: "base",
      items: [{ pr: 1, paths: ["src/x.ts"], lines: 2, head_sha: "head" }],
    });
    return w;
  }
  const worker = boot();
  function configure(settings: string) {
    const { revision } = worker.controls.read();
    expect(
      worker.controls.change(
        new URLSearchParams("action=save&revision=" + revision + "&" + settings),
        repos,
      ),
    ).toBe("save");
  }
  return { worker, boot, configure, dispatched };
}

test("four different projects progress together without duplicate ticks or dispatches on restart", async () => {
  const { worker, boot, dispatched } = projects();
  expect(worker.delayMs(repos)).toBe(120000);
  await Promise.all([worker.tick(repos), worker.tick(repos)]);
  expect(dispatched).toHaveLength(4);
  expect(new Set(worker.all().map((b) => b.repo))).toEqual(new Set(repos));
  expect(worker.delayMs(repos)).toBe(30000);
  const next = boot();
  const checked: string[] = [];
  next.step = async (b) => {
    checked.push(b.repo);
  };
  await next.tick(repos);
  expect(checked.sort()).toEqual([...repos].sort());
  expect(dispatched).toHaveLength(4);
});

test("a finishing check refills its slot in the same cycle and wakes for newly idle projects", async () => {
  const { worker, configure } = projects();
  configure("limit=0&parallelBatches=1");
  await worker.tick(repos);
  let wakes = 0;
  worker.onWake = () => {
    wakes++;
  };
  worker.step = async (b) => {
    await Bun.sleep(0);
    worker.save(b, "done");
  };
  await worker.tick(repos);
  expect(worker.budget(repos).activeRepos).toEqual([repos[1]]);
  expect(wakes).toBe(1);
  await worker.tick([repos[1]]);
  expect(wakes).toBe(2);
});

test("a project yielding to Loop releases its turn and the next plan starts while a peer is slow", async () => {
  const { worker, configure } = projects();
  configure("limit=0&parallelBatches=2");
  const plan = worker.plan.bind(worker);
  const slow = Promise.withResolvers<void>();
  worker.plan = async (r) => {
    if (r === repos[0]) await slow.promise;
    if (r === repos[1]) return;
    return plan(r);
  };
  const tick = worker.tick(repos);
  await Bun.sleep(0);
  const active = worker.budget(repos).activeRepos;
  const released = worker.turns.claim(repos[1], "loop");
  const busy = worker.turns.claim(repos[0], "loop");
  slow.resolve();
  await tick;
  expect(active).toEqual([repos[2]]);
  expect(released).toBeDefined();
  expect(busy).toBeUndefined();
  expect(worker.turns.claim(repos[1], "loop")).toBeUndefined();
  released?.();
  expect(new Set(worker.budget(repos).activeRepos)).toEqual(new Set([repos[0], repos[2]]));
});

test("a slow routine does not block a second dispatch, even if its reply is lost", async () => {
  const { worker } = projects();
  const calls: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  worker.request = (async (_url: string, options: RequestInit) => {
    const { repository } = JSON.parse(JSON.parse(String(options.body)).text);
    calls.push(repository);
    if (calls.length === 1) {
      await pending;
      throw Error("Lost reply");
    }
    return Response.json({ claude_code_session_id: "cse_other" });
  }) as unknown as typeof fetch;
  const running = worker.tick(repos.slice(0, 2));
  await Bun.sleep(0);
  const concurrent = calls.length;
  release();
  await expect(running).rejects.toThrow("Lost reply");
  expect(concurrent).toBe(2);
  await worker.tick(repos.slice(0, 2));
  expect(calls).toHaveLength(2);
});

test("a lower concurrency cap drains existing jobs, then fills a free slot from another repo", async () => {
  const { worker, configure, dispatched } = projects();
  configure("limit=6&parallelBatches=2&busySeconds=45&idleSeconds=90");
  expect(worker.delayMs(repos)).toBe(90000);
  await worker.tick(repos);
  expect(
    worker
      .all()
      .map((b) => b.repo)
      .sort(),
  ).toEqual(repos.slice(0, 2).sort());
  expect(worker.delayMs(repos)).toBe(45000);
  configure("limit=6&parallelBatches=1");
  const checked: string[] = [];
  worker.step = async (b) => {
    checked.push(b.repo);
  };
  await worker.tick(repos);
  expect(checked).toHaveLength(2);
  expect(dispatched).toHaveLength(2);
  worker.save(worker.all()[0], "done");
  await worker.tick(repos);
  expect(dispatched).toHaveLength(2);
  configure("limit=6&parallelBatches=2");
  await worker.tick(repos);
  expect(dispatched).toHaveLength(3);
  expect(worker.all()[0].repo).toBe(repos[2]);
});

test("parallel sessions obey global and per-project quotas and exclude publishing projects", async () => {
  const { worker, configure, dispatched } = projects();
  configure("limit=1&parallelBatches=4&cap." + repos[0] + "=0");
  await worker.tick(
    repos.filter((r) => r !== repos[1]),
    repos,
  );
  expect(dispatched).toHaveLength(1);
  expect(worker.all()[0].repo).toBe(repos[2]);
  expect(worker.budget(repos).remaining).toBe(0);
  const stepped: string[] = [];
  worker.step = async (b) => {
    stepped.push(b.repo);
  };
  await worker.tick(repos);
  expect(stepped).toEqual([repos[2]]);
  expect(dispatched).toHaveLength(1);
});

test("when a plan is empty a later eligible repo can use the slot and paused work stays idle", async () => {
  const { worker, configure, dispatched } = projects();
  const plan = worker.plan.bind(worker);
  configure("limit=6&parallelBatches=1&busySeconds=35&idleSeconds=150");
  expect(worker.delayMs(repos, true)).toBe(35000);
  worker.plan = async (r) => (r === repos[0] ? undefined : plan(r));
  await worker.tick(repos);
  expect(worker.budget(repos).activeRepos).toEqual([repos[1]]);
  expect(dispatched).toHaveLength(1);
  worker.controls.change(new URLSearchParams("action=stop&revision=1&scope=*"), repos);
  expect(worker.delayMs(repos)).toBe(150000);
  await worker.tick(repos);
  expect(dispatched).toHaveLength(1);
});

test("pausing a project frees its slot without losing its batch or refunding quota", async () => {
  const { worker, configure, dispatched } = projects();
  configure("limit=6&parallelBatches=1");
  await worker.tick(repos);
  const [first] = worker.all();
  worker.controls.change(new URLSearchParams("action=stop&revision=1&scope=" + first.repo), repos);
  expect(worker.budget(repos)).toMatchObject({ activeRepos: [], used: 1 });
  await worker.tick(repos);
  expect(worker.budget(repos)).toMatchObject({
    activeRepos: [repos[1]],
    used: 2,
  });
  expect(worker.findById(first.id)).toEqual(first);
  worker.controls.change(new URLSearchParams("action=start&revision=2&scope=" + first.repo), repos);
  const checked: string[] = [];
  worker.step = async (b) => {
    checked.push(b.id);
  };
  await worker.tick(repos);
  expect(checked).toContain(first.id);
  expect(dispatched).toHaveLength(2);
});

test("an active step cannot prevent another project from starting or advancing", async () => {
  const { worker, dispatched } = projects();
  await worker.tick([repos[0]]);
  const advanced: string[] = [];
  worker.step = async (b) => {
    if (b.repo === repos[0]) throw Error("API unavailable");
    advanced.push(b.repo);
  };
  await expect(worker.tick(repos)).rejects.toThrow("API unavailable");
  expect(dispatched).toHaveLength(4);
  await expect(worker.tick(repos)).rejects.toThrow("API unavailable");
  expect(advanced.sort()).toEqual(repos.slice(1).sort());
  expect(dispatched).toHaveLength(4);
});

test("concurrency is checked again after planning and the single-PR wait can be disabled", async () => {
  const { worker, configure, dispatched } = projects();
  const plan = worker.plan.bind(worker);
  worker.plan = async (r) => {
    if (r === repos[1]) configure("limit=6&parallelBatches=1");
    return plan(r);
  };
  await worker.tick(repos);
  expect(dispatched).toHaveLength(1);
  const solo = batchQueue(1);
  expect(await solo.worker.plan(solo.repo)).toBeUndefined();
  solo.worker.controls.change(
    new URLSearchParams("action=save&limit=6&revision=0&singleMinutes=0"),
    [solo.repo],
  );
  expect((await solo.worker.plan(solo.repo))?.items).toHaveLength(1);
});

test("large UI and test changes get their own review without swallowing another PR", async () => {
  for (const change of ["files", "lines"]) {
    const { worker, repo, pulls } = batchQueue(2);
    pulls[0].created_at = new Date(now - 3600001).toISOString();
    if (change === "files") {
      pulls[0].paths = Array.from({ length: 46 }, (_, i) => "tests/server/suite" + i + ".test.ts");
      pulls[0].changed_files = 46;
    } else pulls[0].additions = 2534;
    const plan = await worker.plan(repo);
    expect(plan?.items.map((i) => i.pr)).toEqual([1]);
    await worker.launch(plan!);
    expect(worker.all()[0].review?.model).toBe("opus");
  }
});

test("delayMs returns idleSeconds when active batches only wait on future routine retries", () => {
  const { worker } = projects();
  const baseNow = Date.now();
  const baseBatch = {
    id: "deferred-1",
    repo: repos[0],
    base_sha: "b".repeat(40),
    items: [{ pr: 1, head_sha: "a".repeat(40), paths: ["app.ts"] }],
    attempt: 1,
    started: baseNow,
    state: "awaiting",
    dispatchRejected: true,
    dispatchFailures: 1,
    dispatchRetryAt: baseNow + 300_000,
  };
  worker.save(baseBatch, "awaiting");
  expect(worker.delayMs(repos)).toBe(120_000);

  // Respect an earlier due retry between busySeconds and idleSeconds.
  worker.save({ ...baseBatch, dispatchRetryAt: baseNow + 60_000 }, "awaiting");
  const soon = worker.delayMs(repos);
  expect(soon).toBeGreaterThanOrEqual(55_000);
  expect(soon).toBeLessThanOrEqual(60_000);

  // A cloud-review batch whose only unfinished job has a future retryAt also stays idle.
  worker.save(
    {
      id: "deferred-1",
      repo: repos[0],
      base_sha: "b".repeat(40),
      items: [{ pr: 1, head_sha: "a".repeat(40), paths: ["app.ts"] }],
      attempt: 1,
      started: baseNow,
      state: "awaiting",
      primaryReviews: [],
      cloud: {
        phase: "review",
        jobs: [
          {
            pr: 1,
            head_sha: "a".repeat(40),
            reviewer: "haiku",
            reasons: [],
            sha256: "0".repeat(64),
            requestCodex: false,
            feedback: {
              requested: false,
              summary: { id: 0, state: undefined },
              digest: "d",
              ids: [],
              comments: [],
              path: "",
              verdict: undefined,
            },
            retryAt: baseNow + 300_000,
            failures: 1,
          },
        ],
      },
    },
    "awaiting",
  );
  expect(worker.delayMs(repos)).toBe(120_000);

  // Another active non-deferred batch still requires busySeconds polling.
  worker.save(
    {
      id: "active-2",
      repo: repos[1],
      base_sha: "b".repeat(40),
      items: [{ pr: 2, head_sha: "c".repeat(40), paths: ["app.ts"] }],
      attempt: 1,
      started: baseNow,
      state: "awaiting",
      session: "cse_running",
    },
    "awaiting",
  );
  expect(worker.delayMs(repos)).toBe(30_000);
});

test("an unfinished batch reserves only its project across restarts until completion", async () => {
  const { worker, boot, dispatched } = projects();
  const repo = repos[0];
  const batch: Batch = {
    repo,
    id: "waiting-review",
    state: "waiting",
    started: Date.now(),
    attempt: 1,
    base_sha: "base",
    items: [{ pr: 525, paths: ["src/other.ts"], lines: 2, head_sha: "old" }],
    recoveryChecked: Date.now(),
    recovery: [{ pr: 525, sha: "old", status: "waiting", reason: "Review pending" }],
  };
  worker.save(batch, "waiting", "Review pending");
  const next = boot();
  await next.tick([repo, repos[1]]);
  expect(dispatched).toHaveLength(1);
  expect(next.all().find((b) => b.state === "awaiting")?.repo).toBe(repos[1]);
  const waiting = next.all().find((b) => b.id === batch.id)!;

  waiting.started = Date.now() - 86400000;
  next.save(waiting, "waiting");
  await boot().tick([repo]);
  expect(dispatched).toHaveLength(1);
  next.save(waiting, "done");
  await boot().tick([repo]);
  expect(dispatched).toHaveLength(2);
});

test("terminal PR waits stay isolated while unrelated work starts in the same project", async () => {
  for (const mode of [
    "observation",
    "revision",
    "split",
    "operator",
    "unknown-close",
    "inspection",
    "integration",
    "unsplit",
    "admission",
  ]) {
    const { worker, repo, pulls, calls } = batchQueue(3);
    pulls[1].additions = 450;
    const split = mode === "split" || mode === "unsplit";
    const sha = pulls[0].head.sha;
    const interrupted = "No se pudo confirmar la resolución de Astra. Revisar manualmente.";
    const state =
      mode === "inspection"
        ? "hold"
        : mode === "admission"
          ? "recovering"
          : mode === "revision" || split
            ? "waiting"
            : "observing";
    const b: Batch = {
      repo,
      id: "held",
      state,
      started: now - 4 * 3600000,
      attempt: 1,
      base_sha: "base",
      items: [
        {
          pr: 1,
          paths: ["src/1.ts"],
          lines: 1,
          head_sha: mode === "admission" ? "a".repeat(40) : sha,
        },
      ],
      manual: !split,
      astra: split ? undefined : { interrupted: true },
      pr: mode === "integration" ? 89 : undefined,
      recoveryChecked: Date.now(),
      recovery: [
        {
          pr: 1,
          sha,
          status:
            mode === "inspection"
              ? "sensitive"
              : mode === "admission"
                ? "queued"
                : state === "observing"
                  ? "observing"
                  : "waiting",
          reason:
            mode === "unknown-close"
              ? "Cierre sin confirmar. Revisá el PR en GitHub antes de retomarlo."
              : mode === "operator"
                ? "En observación hasta que lo retomes desde el panel."
                : mode === "revision"
                  ? "Se espera una nueva revisión del PR para evitar repetir una sesión."
                  : interrupted,
          timeoutRepair: split ? true : undefined,
        },
      ],
    };
    if (split) {
      b.session = "cse_expired";
      b.items.push({ pr: 90, paths: ["src/90.ts"], head_sha: "9".repeat(40) });
      if (mode === "split")
        b.recovery!.push({
          pr: 90,
          status: "sent",
          sha: "9".repeat(40),
          next: "retry",
          reason: "Enviado",
        });
      worker.save(b, state, "No result after 1h", { code: "result_timeout" });
    } else worker.save(b, state, interrupted);
    if (mode === "operator") pulls[0].head.sha = "f".repeat(40);
    worker.loopAdmission = (_, pr) => pr !== 1 || mode === "operator";
    await worker.tick([repo]);
    if (["unknown-close", "integration", "unsplit"].includes(mode)) {
      expect(calls).toHaveLength(0);
    } else {
      expect(calls.map((call) => call.items.map((i) => i.pr))).toEqual([[2, 3]]);
      expect(worker.findById(b.id)?.recovery?.[0].status).toBe(b.recovery![0].status);
    }
  }
});

test("a routine cooldown explains why the project cannot use its turn", async () => {
  const { worker, repo, pulls, calls } = batchQueue(2);
  pulls[1].additions = 450;
  const until = Date.now() + 60000;
  loopBudget(worker.q.db).limitRoutine(undefined, until);
  await worker.tick([repo]);
  expect(calls).toHaveLength(0);
  expect(worker.planningNote(repo)).toMatchObject({
    status: "blocked",
    until,
    reason: expect.stringContaining("Claude"),
  });
});

test("a deferred Astra head does not strand an older admitted direct recovery", async () => {
  for (const mode of [
    "admitted",
    "no approval",
    "branch changed",
    "pending CI",
    "owner ready",
    "owner unconfirmed",
  ]) {
    const { worker, repo, pulls, calls } = batchQueue(3);
    for (const pull of pulls) Object.assign(pull, { merged: false, additions: 450 });
    for (const pr of [3, 2, 1]) {
      const pull = pulls[pr - 1];
      const owner = pr === 1;
      const batch: Batch = {
        repo,
        id: "recovery-" + pr,
        state: "recovering",
        started: now - pr * 60000,
        base_sha: "old",
        attempt: 1,
        items: [{ pr, paths: pull.paths, lines: 450, head_sha: "a".repeat(40) }],
        recoveryChecked: Date.now(),
        recovery: [{ pr, sha: pull.head.sha, status: "queued", reason: "New head" }],
        ...(owner
          ? {
              manual: true,
              astra: mode === "owner unconfirmed" ? undefined : { interrupted: true },
            }
          : {
              pr,
              session: "cse_done",
              head: "b".repeat(40),
              reviewVerdict: "ok" as const,
              direct: {
                branch: mode === "branch changed" ? "stitch/other" : pull.head.ref,
                tree: "tree",
                result: "result",
                ci: { after: 1, start: now, pending: mode === "pending CI" },
              },
            }),
      };
      if (owner) worker.save(batch, "recovering", "Resolución de Astra interrumpida.");
      else worker.save(batch, "recovering", "CI failed twice", { code: "ci_failed_twice" });
    }
    // #2 is newer than #3 but has no approval. The first recovery
    // still has priority whenever Loop has admitted it.
    worker.loopAdmission = (_, pr, sha, base) =>
      base === "base" &&
      sha === pulls[pr - 1].head.sha &&
      (pr === 1 ? mode === "owner ready" : pr === 3 && mode !== "no approval");
    await worker.tick([repo]);
    if (mode === "admitted")
      expect(
        worker.planningNote({ repo, num: 2, sha: pulls[1].head.sha })?.waitingForLoop,
      ).toBeTrue();
    const expected = mode === "admitted" ? 3 : mode === "owner ready" ? 1 : 0;
    expect(calls.map((c) => c.items.map((i) => i.pr))).toEqual(expected ? [[expected]] : []);
    for (const pr of [1, 2, 3])
      expect(worker.findById("recovery-" + pr)?.recovery?.[0].status).toBe(
        pr === expected ? "sent" : "queued",
      );
  }
});

test("four PR projects start while Loop tasks own two other projects", async () => {
  const { worker, configure, dispatched } = projects();
  const { db } = worker.q;
  configure("limit=0&parallelBatches=4");
  for (const repo of [...repos, "first", "second"])
    registeredProject(db, repo, "ws-" + repo, false);
  db.run("UPDATE project_registry SET tasks=1 WHERE repo='first'");
  db.run("UPDATE project_registry SET tasks=2,task_pr=4 WHERE repo='second'");
  worker.turns.planner = { db, limit: () => 4 };
  await worker.tick(repos);
  expect(dispatched).toHaveLength(4);
  expect(
    projectUsage(db)
      .active.map((p) => p.repo)
      .sort(),
  ).toEqual([...repos].sort());
});

test("a temporary planner claim cannot hide the fourth runnable project", async () => {
  const { worker, configure, dispatched } = projects();
  const { db } = worker.q;
  configure("limit=0&parallelBatches=4");
  const peer = "bookmark-save";
  for (const repo of [...repos, peer]) registeredProject(db, repo, "ws-" + repo, false);
  db.run("UPDATE project_registry SET ci_pr=1,ci_at=? WHERE repo=?", [Date.now(), peer]);
  worker.turns.planner = { db, limit: () => 4 };
  const plan = worker.plan.bind(worker);
  const slow = Promise.withResolvers<void>();
  worker.plan = async (r) => {
    if (r === repos[0]) return;
    if (r === repos[1]) await slow.promise;
    return plan(r);
  };
  const tick = worker.tick(repos);
  await Bun.sleep(0);
  const before = dispatched.length;
  slow.resolve();
  await tick;
  expect(before).toBe(2);
  expect(dispatched).toHaveLength(3);
  expect(
    projectUsage(db)
      .active.map((p) => p.repo)
      .sort(),
  ).toEqual([...repos.slice(1), peer].sort());
  expect(projectUsage(db).reserved).toEqual([]);
});

test("frontend API clients do not turn an approved batch into a backend inspection", () => {
  for (const file of ["apiClient.ts", "apiClient.test.ts", "ApiClient.tsx"]) {
    const item = { paths: ["apps/frontend/src/lib/" + file], lines: 1251 };
    expect(classifyReview([item], 1).reasons).not.toContain("backend");
    expect(inspectionOnly(item)).toBeFalse();
  }
  for (const path of [
    "apps/backend/src/apiClient.ts",
    "src/api/index.ts",
    "src/routes.server.ts",
    "src/server.ts",
  ]) {
    expect(inspectionOnly({ paths: [path], lines: 1251 })).toBeTrue();
    expect(inspectionOnly({ paths: [path], lines: 1250 })).toBeFalse();
  }
});

test("PR435 live source CI keeps turn at expiry", async () => {
  const { worker, repo, pulls } = batchQueue(3);
  const db = worker.q.db;
  registeredProject(db, repo, "w", false);
  ensureBatchState(db);
  const chosen = pulls.slice(0, 2);
  const turn = chosen.map((p) => ({
    pr: p.number,
    sha: p.head.sha,
    since: Date.now() - 46 * 60000,
  }));
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    repo,
    "w",
    JSON.stringify({ turn, selectedCount: 2 }),
  ]);
  worker.loopSelected = (_r, num) => num <= 2;
  const client = worker.client;
  let readCI = false;
  worker.client = (r) => async (path, method, data) => {
    const second = pulls[1].head;
    if (path.startsWith("actions/runs?") && path.includes(second.sha)) {
      readCI = true;
      return {
        workflow_runs: [
          {
            id: 17,
            status: "in_progress",
            event: "pull_request",
            head_sha: second.sha,
            head_branch: second.ref,
            path: ".github/workflows/" + workflows[r],
          },
        ],
      };
    }
    return client(r)(path, method, data);
  };
  expect(await worker.plan(repo)).toBeUndefined();
  expect(readCI).toBeTrue();
  const group = new ProjectBatch(db, new LoopEffects(db), repo, "w", 2, () => true);
  group.refreshTurn(new Map(pulls.map((p) => [p.number, p.head.sha])), new Set());
  expect(group.mustWait(3)).toBeTrue();
  expect(group.turnPRs).toEqual([1, 2]);
  worker.client = client;
  expect((await worker.plan(repo))?.items.map((i) => i.pr)).toEqual([1, 2]);
  const settled = new ProjectBatch(db, new LoopEffects(db), repo, "w", 2, () => true);
  settled.refreshTurn(new Map(pulls.map((p) => [p.number, p.head.sha])), new Set());
  expect(settled.mustWait(3)).toBeFalse();
});

test("a withdrawn sibling cannot release or publish a source with live CI after admission expires", async () => {
  const { worker, repo, pulls } = batchQueue(3);
  const db = worker.q.db;
  registeredProject(db, repo, "w", false);
  ensureBatchState(db);
  const turn = pulls.slice(0, 2).map((p) => ({
    pr: p.number,
    sha: p.head.sha,
    since: Date.now(),
    ...(p.number === 1 && { sourceCI: true }),
  }));
  db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    repo,
    "w",
    JSON.stringify({ turn, selectedCount: 2 }),
  ]);
  const heads = new Map([
    [1, turn[0].sha],
    [3, pulls[2].head.sha],
  ]);
  const admitted: number[] = [];
  const poll = async () => {
    const group = new ProjectBatch(db, new LoopEffects(db), repo, "w", 2, () => true);
    group.refreshTurn(heads, new Set());
    group.offer({
      item: {
        pr: 1,
        head_sha: turn[0].sha,
        paths: ["src/1.ts"],
        lines: 5,
        branch: pulls[0].head.ref,
      },
      base: "b".repeat(40),
      check: async () => true,
    });
    await group.advance(heads, undefined, false, (items) =>
      admitted.push(...items.map((x) => x.item.pr)),
    );
  };
  await poll();
  expect(liveSelection(db, repo).map((m) => m.pr)).toEqual([1]);
  worker.loopAdmission = () => false;
  expect(await worker.plan(repo)).toBeUndefined();
  await poll();
  expect(liveSelection(db, repo)).toBeEmpty();
  expect(admitted).toEqual([]);
});
