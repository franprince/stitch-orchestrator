import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Activity } from "./activity";
import { Dashboard } from "./dashboard";
import { registeredProject } from "./fixtures/project";
import { advisorFor } from "./loop-advisor";
import {
  type Board,
  type LoopAPI,
  type LoopTask,
  ownRepo,
  Refused,
  type Solution,
  StitchLoops,
  WrongProject,
} from "./loop-api";
import { LoopApps } from "./loop-apps";
import { type LoopAutomation, LoopDecisions } from "./loop-automation";
import { LoopCycle } from "./loop-cycle";
import { Loops } from "./loops";
import { Metrics } from "./metrics";
import { GitHubLogin } from "./oauth";
import { ensureBatchState } from "./project-evidence";
import { projectUsage } from "./project-planner";
import { Queue } from "./queue";
import { Releases } from "./releases";
import { pcReviewBlocked } from "./repo-turns";
import { LoopEffects } from "./review/receipts";
import { recordStitchBackoff, stitchBackoffUntil } from "./stitch";
import { type Batch, Worker } from "./worker";
import { WorkerRollout } from "./worker-rollout";

const ws = "workspaces/w";
const loopsInternal = {
  snapshot: "snapshot",
  allOrders: "allOrders",
  unseenOrders: "unseenOrders",
  sync: "sync",
} as const;
const repo = "nihongo-renshuu";
const solution = (id: string, issue = id): Solution => ({
  id,
  key: "key-" + id,
  goals: ["goal"],
  insights: [issue],
  title: "Proposal " + id,
  problem: "Problem",
  summary: "Summary",
  updated: 1,
  rank: 1,
  risk: "LOW",
  size: "SMALL",
});
const task = (id: string, state = "ACTIVE"): LoopTask => ({
  id: "t-" + id,
  assessment: id,
  goals: ["goal"],
  insights: [id],
  title: "Task",
  state,
  updated: 10,
});
const sample = (): Board => ({
  workspace: "w",
  goals: [{ id: "goal", title: "Loop" }],
  solutions: [solution("a"), solution("b", "a"), solution("c")],
  tasks: [],
});
const requestPicks = (...keys: string[]) => {
  const form = new URLSearchParams({
    action: "start",
    confirm: String(keys.length),
    revision: "0",
  });
  for (const k of keys) form.append("pick", k);
  return form;
};
const example = (history: Batch[] = [], automation?: LoopAutomation) => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const source = sample();
  const started: string[] = [];
  const api: LoopAPI = {
    read: async () => structuredClone(source),
    check: async () => true,
    start: async (_r, _b, s) => {
      started.push(s.id);
      return task(s.id);
    },
  };
  let paused = false;
  const restart = () =>
    new Loops(
      db,
      [repo],
      api,
      () => paused,
      metrics,
      undefined,
      () => history,
      automation,
    );
  const loops = restart();
  return {
    loops,
    restart,
    db,
    source,
    api,
    started,
    pause: (stop = true) => {
      paused = stop;
    },
  };
};

test("Google pagination, discovery of the fifth repo, short IDs and exact solution association", async () => {
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + ownRepo, config: { baseBranch: "develop" } }],
  };
  const insight = {
    name: ws + "/insights/a",
    title: "Problem",
    goals: [ws + "/goals/goal"],
    state: "ACTIVE",
  };
  const item = {
    name: ws + "/assessments/a",
    title: "Title",
    insights: [insight.name],
    updateTime: "2026-01-01T00:00:00Z",
    spec: { summary: "Brief", specMarkdown: "NOT EXPOSED" },
  };
  const post: any[] = [];
  let answer = "a",
    existing = false,
    duplicate = false;
  const client = new StitchLoops(
    "AQ.test",
    () => "",
    () => false,
    (async (url: string, opts: RequestInit) => {
      expect(opts.headers).toHaveProperty("x-goog-api-key", "AQ.test");
      expect(opts.redirect).toBe("error");
      const u = new URL(url);
      const path = u.pathname.slice("/v2alpha/".length);
      if (opts.method === "POST") {
        expect(path).toBe(ws + "/tasks");
        post.push(JSON.parse(String(opts.body)));
        return Response.json({
          name: ws + "/tasks/t",
          assessment: answer,
          state: "QUEUED",
          goals: ["goal"],
          insights: ["a"],
        });
      }
      if (path === "workspaces")
        return Response.json({
          workspaces: duplicate ? [workspace, workspace] : [workspace],
        });
      if (path === ws) return Response.json(workspace);
      if (path === insight.name) return Response.json(insight);
      if (path === item.name) return Response.json(item);
      if (path === ws + "/goals")
        return Response.json({
          goals: [{ name: ws + "/goals/goal", objective: "Fallback" }],
        });
      if (path === ws + "/insights")
        return Response.json({
          insights: [
            insight,
            { ...insight, name: ws + "/insights/wait", title: "Unbounded scans", etag: "private" },
            { ...insight, name: ws + "/insights/done", state: "RESOLVED" },
          ],
        });
      if (path === ws + "/assessments") {
        return u.searchParams.get("pageToken") === "second page"
          ? Response.json({ assessments: [item] })
          : Response.json({ nextPageToken: "second page" });
      }
      if (path === ws + "/tasks") {
        if (u.searchParams.has("filter"))
          expect(u.searchParams.get("filter")).toBe('insight_ids:"a"');
        return Response.json({
          tasks: existing
            ? [
                {
                  name: ws + "/tasks/old",
                  assessment: "another",
                  state: "COMPLETED",
                  insights: ["a"],
                  goals: ["goal"],
                  artifacts: [
                    {
                      pullRequest: {
                        url: "https://github.com/franprince/" + ownRepo + "/pull/2",
                      },
                    },
                  ],
                },
              ]
            : [],
        });
      }
      throw Error("Unexpected request");
    }) as unknown as typeof fetch,
  );
  const b = await client.read(ownRepo);
  expect(b.goals[0].title).toBe("Fallback");
  expect(b.waiting).toEqual([
    { id: "wait", title: "Unbounded scans", goals: ["goal"], updated: 0 },
  ]);
  expect(JSON.stringify(b)).not.toContain("private");
  expect(JSON.stringify(b)).not.toContain("NOT EXPOSED");
  const a = b.solutions[0];
  expect(a.id).toBe("a");
  expect(await client.check(ownRepo, b, a)).toBeTrue();
  expect(await client.start(ownRepo, b, a)).toMatchObject({
    state: "QUEUED",
    assessment: "a",
    title: "Title",
  });
  expect(post).toEqual([{ assessment: "a" }]);
  answer = "other";
  await expect(client.start(ownRepo, b, a)).rejects.toThrow("Unconfirmed");
  existing = true;
  expect(await client.check(ownRepo, b, a)).toBeFalse();
  const next = await client.read(ownRepo);
  expect(next.solutions).toHaveLength(0);
  expect(next.waiting).toEqual(b.waiting);
  expect(next.tasks[0].problem).toBe("Problem");
  expect(next.tasks[0].pr).toBe(2);
  workspace.repositories[0].config.baseBranch = "main";
  await expect(client.read(ownRepo)).rejects.toThrow(WrongProject);
  duplicate = true;
  await expect(client.read(ownRepo)).rejects.toThrow(WrongProject);
});

test("unassessed insights enter the start queue only after a solution arrives", async () => {
  const { loops, source, started } = example();
  const waiting = [{ id: "a", title: "Unbounded scans", goals: ["goal"], updated: 1 }];
  source.waiting = waiting;
  source.solutions = [];
  await loops.tick();
  expect(loops.view().projects[0].waiting).toEqual(waiting);
  expect(loops.view().active).toBe(0);
  expect(loops.change(requestPicks("a"))).toBe("stale");
  expect(started).toEqual([]);
  source.waiting = [];
  source.solutions = [solution("a")];
  await loops.tick();
  expect(loops.view().projects[0].waiting).toEqual([]);
  expect(loops.change(requestPicks("key-a"))).toBe("queued");
  await loops.tick();
  expect(started).toEqual(["a"]);
  source.waiting = waiting;
  source.solutions = [];
  await loops.tick();
  expect(loops.view().projects[0].waiting).toEqual([]);
  expect(started).toEqual(["a"]);
});

test("advice follows the project's current PRs without starting or removing solutions", async () => {
  const { loops, source, db, started } = example();
  source.solutions[0].title = "Agregar filtro de kanji";
  const sync = (project: string, state: string) => {
    db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [project, new Date().toISOString()]);
    db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      project,
      42,
      JSON.stringify({
        repo: project,
        num: 42,
        state,
        base: "develop",
        updated: new Date().toISOString(),
        title: "  Agregar  filtro de KANJI ",
      }),
    ]);
  };
  sync(ownRepo, "MERGED");
  sync(repo, "CLOSED");
  await loops.tick();
  const advice = () => loops.view().projects[0].solutions.map((s) => s.advice);
  expect(advice()[0].verdict).toBe("review");
  expect(advice()[1].verdict).toBe("suggest");
  sync(repo, "OPEN");
  expect(advice()[0]).toMatchObject({ verdict: "reject", pr: 42 });
  expect(advice()[0].reason).toContain("abierto");
  sync(repo, "MERGED");
  expect(advice()[0].reason).toContain("integrado");
  expect(advice()[1].verdict).toBe("suggest");
  expect(loops.capacity()).toMatchObject({ active: 0, pending: 0 });
  expect(started).toEqual([]);
  expect(loops.change(requestPicks("key-a"))).toBe("queued");
});

test("advice waits for fresh project data and changes on pause, failure and recovery", async () => {
  const { loops, pause, db, api } = example();
  const project = () => loops.view().projects[0];
  const advice = () => project().solutions[0].advice;
  await loops.tick();
  expect(advice().verdict).toBe("stale");
  expect(advice().reason).toContain("GitHub");
  expect(project().githubAt).toBe(0);
  expect(project().githubStale).toBeTrue();
  expect(project().githubError).toBeUndefined();
  const freshStamp = new Date().toISOString();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, freshStamp]);
  expect(advice().verdict).toBe("suggest");
  expect(project().githubAt).toBe(Date.parse(freshStamp));
  expect(project().githubStale).toBeFalse();
  expect(project().githubError).toBeUndefined();
  pause();
  expect(advice().verdict).toBe("review");
  expect(advice().reason).toContain("pausa");
  pause(false);
  const read = api.read;
  api.read = async () => {
    throw Error("private");
  };
  await loops.tick();
  expect(advice().verdict).toBe("stale");
  expect(advice().reason).toContain("Stitch");
  api.read = read;
  await loops.tick();
  expect(advice().verdict).toBe("suggest");
  const staleStamp = new Date(Date.now() - 900000).toISOString();
  db.run("UPDATE fetched SET stamp=?", [staleStamp]);
  expect(advice().verdict).toBe("stale");
  expect(project().githubAt).toBe(Date.parse(staleStamp));
  expect(project().githubStale).toBeTrue();
  db.run("INSERT OR REPLACE INTO sync_status(repo,state,stamp,error) VALUES(?,?,?,?)", [
    repo,
    "error",
    new Date().toISOString(),
    "HTTP 502",
  ]);
  expect(project().githubError).toBe("HTTP 502");
  db.run("INSERT OR REPLACE INTO sync_status(repo,state,stamp,error) VALUES(?,?,?,?)", [
    repo,
    "ok",
    new Date().toISOString(),
    null,
  ]);
  expect(project().githubError).toBeUndefined();

  // When Metrics is omitted, Loops still exposes githubAt: 0, githubStale: true, and stale advice.
  const withoutMetrics = new Loops(db, [repo], api, () => false);
  await withoutMetrics.tick();
  const noMetricsProject = withoutMetrics.view().projects[0];
  expect(noMetricsProject.githubAt).toBe(0);
  expect(noMetricsProject.githubStale).toBeTrue();
  expect(noMetricsProject.githubError).toBeUndefined();
  expect(noMetricsProject.solutions[0].advice.verdict).toBe("stale");
});

test("the advisor distinguishes duplicates from other work on the same goal", async () => {
  const { loops, source, db } = example();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  source.solutions[2].goals = ["unrelated"];
  const previous = { ...task("previous", "BLOCKED"), title: "Proposal a" };
  source.tasks = [previous];
  const advice = () => loops.view().projects[0].solutions.map((s) => s.advice);
  await loops.tick();
  expect(advice()[0].verdict).toBe("reject");
  expect(advice()[1].verdict).toBe("review");
  expect(advice()[1].reason).toContain("bloqueada");
  expect(advice()[2].verdict).toBe("suggest");
  previous.state = "COMPLETED";
  await loops.tick();
  expect(advice()[0].verdict).toBe("review");
  expect(advice()[1].verdict).toBe("suggest");
  source.tasks = [{ ...previous, pr: 8 }];
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    8,
    JSON.stringify({
      repo,
      num: 8,
      state: "OPEN",
      title: "Different PR title",
      base: "develop",
      updated: new Date().toISOString(),
      conflict: true,
    }),
  ]);
  await loops.tick();
  expect(advice()[0]).toMatchObject({ verdict: "reject", pr: 8 });
  expect(advice()[1]).toMatchObject({ verdict: "review", pr: 8 });
  expect(advice()[1].reason).toContain("conflicto");
  source.tasks[0].ambiguousPR = true;
  await loops.tick();
  expect(advice()[0].verdict).toBe("review");
  expect(advice()[0].pr).toBeUndefined();
});

test("missing titles and a failed attempt need review, but similar words alone do not imply a duplicate", async () => {
  const { loops, source, db } = example();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  source.solutions[0].title = "  ";
  source.solutions[1].title = "Ajustar la navegación";
  source.solutions[2].title = "Ajustar la navegación móvil";
  source.tasks = [{ ...task("old", "FAILED"), title: "Ajustar la navegación" }];
  await loops.tick();
  const advice = loops.view().projects[0].solutions.map((s) => s.advice);
  expect(advice.map((a) => a.verdict)).toEqual(["review", "review", "suggest"]);
  expect(advice[1].reason).toContain("falló");
});

test("risk and the local queue change advice for each alternative without changing eligibility", async () => {
  const { loops, source, db } = example();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  source.solutions[0].risk = "HIGH";
  source.solutions[1].risk = "MEDIUM";
  source.solutions[2].risk = undefined;
  await loops.tick();
  const advice = () => loops.view().projects[0].solutions.map((s) => s.advice);
  expect(advice().map((a) => a.verdict)).toEqual(["review", "suggest", "review"]);
  expect(advice()[0].reason).toContain("riesgo alto");
  expect(loops.change(requestPicks("key-c"))).toBe("queued");
  expect(advice()[1].reason).toContain("cola");
  expect(
    loops.change(new URLSearchParams({ action: "cancel", revision: "0", confirm: "key-c" })),
  ).toBe("cancelled");
  expect(advice()[1].verdict).toBe("suggest");
});

test("a closed PR counts as integrated only for the revision delivered by a batch", async () => {
  const sha = "a".repeat(40);
  const { loops, source, db } = example([
    {
      repo,
      id: "batch",
      state: "done",
      attempt: 1,
      started: 1,
      base_sha: "b".repeat(40),
      items: [{ pr: 24, head_sha: sha, paths: ["src/private.ts"] }],
    },
  ]);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  const sync = (head: string) =>
    db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      24,
      JSON.stringify({
        repo,
        num: 24,
        state: "CLOSED",
        title: source.solutions[0].title,
        base: "develop",
        sha: head,
        updated: new Date().toISOString(),
      }),
    ]);
  sync(sha);
  await loops.tick();
  const advice = () => loops.view().projects[0].solutions[0].advice;
  expect(advice()).toMatchObject({ verdict: "reject", pr: 24 });
  expect(advice().reason).toContain("integrado");
  expect(JSON.stringify(loops.view())).not.toContain("private.ts");
  sync("c".repeat(40));
  expect(advice().verdict).toBe("review");
});

test("a batch project starts a recommended suggestion without a manual request", async () => {
  const { loops, source, started } = automaticExample();
  source.solutions = [solution("a")];
  await loops.tick();
  expect(loops.view().projects[0].ready).toBeTrue();
  expect(started).toEqual(["a"]);
});

test("manual batches are atomic, cannot combine alternatives and wait for capacity across restarts", async () => {
  const { loops, started, source, restart, db } = example();
  expect(loops.view().limit).toBe(5);
  // Existing installations keep their own saved concurrency.
  db.run("UPDATE loop_settings SET data=? WHERE id=1", [JSON.stringify({ limit: 1, revision: 0 })]);
  await loops.tick();
  expect(started).toHaveLength(0);
  expect(loops.change(requestPicks("key-a", "key-b"))).toBe("invalid");
  expect(loops.change(requestPicks("key-a", "fake"))).toBe("stale");
  expect(loops.view().projects[0].tasks).toHaveLength(0);
  expect(loops.change(requestPicks("key-a", "key-c"))).toBe("queued");
  expect(loops.change(requestPicks("key-b"))).toBe("stale");
  await Promise.all([loops.tick(), loops.tick()]);
  expect(started).toEqual(["a"]);
  const next = restart();
  await next.tick();
  expect(next.view().active).toBe(1);
  expect(started).toEqual(["a"]);
  source.tasks = [task("a", "AWAITING_USER_INPUT")];
  await next.tick();
  expect(next.view().active).toBe(1);
  source.tasks = [task("a", "COMPLETED")];
  await next.tick();
  expect(started).toEqual(["a", "c"]);
  expect(next.view().projects[0].solutions).toHaveLength(0);
});

test("active Stitch tasks above the saved limit drain before the next local submission", async () => {
  const { loops, source, started } = example();
  source.tasks = Array.from({ length: 9 }, (_, i) => task("existing-" + i));
  await loops.tick();
  expect(loops.change(requestPicks("key-a", "key-c"))).toBe("queued");
  await loops.tick();
  expect(loops.capacity()).toMatchObject({ active: 9, pending: 2, limit: 5 });
  for (const t of source.tasks.slice(0, 4)) t.state = "COMPLETED";
  await loops.tick();
  expect(loops.capacity()).toMatchObject({ active: 5, pending: 2 });
  expect(started).toEqual([]);
  source.tasks[4].state = "COMPLETED";
  await loops.tick();
  expect(started).toEqual([]);
  for (const t of source.tasks) t.state = "COMPLETED";
  await loops.tick();
  expect(started).toEqual(["a"]);
  expect(loops.capacity()).toMatchObject({ active: 1, pending: 1 });
});

test("a changed or externally assigned solution and a pause during preflight prevent submission", async () => {
  const { loops, pause, api, source, started } = example();
  await loops.tick();
  pause();
  expect(loops.change(requestPicks("key-a"))).toBe("stale");
  pause(false);
  loops.change(requestPicks("key-a", "key-c"));
  api.check = async () => {
    pause();
    return true;
  };
  await loops.tick();
  expect(started).toHaveLength(0);
  pause(false);
  source.solutions[0].key = "changed";
  api.check = async () => false;
  await loops.tick();
  expect(started).toHaveLength(0);
  expect(loops.view().projects[0].tasks.map((t) => t.state)).toEqual(["SKIPPED", "SKIPPED"]);
});

test("a timeout after reservation is never retried, then reconciles with the task", async () => {
  const { loops, api, restart, source } = example();
  let sends = 0;
  api.start = async () => {
    sends++;
    throw Error("sensitive error");
  };
  await loops.tick();
  loops.change(requestPicks("key-a"));
  await loops.tick();
  expect(JSON.stringify(loops.view())).not.toContain("sensitive");
  const next = restart();
  await next.tick();
  expect(next.view().projects[0].tasks[0].state).toBe("UNKNOWN");
  expect(next.change(requestPicks("key-a"))).toBe("stale");
  source.tasks = [task("a", "COMPLETED")];
  await next.tick();
  expect(next.view().active).toBe(0);
  expect(next.view().projects[0].tasks).toHaveLength(1);
  expect(sends).toBe(1);
});

test("local archive only hides confirmed terminal tasks, preserves dedup and follows reopened PRs", async () => {
  const { loops, source, db, restart } = example();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  const pr = (num: number, state: string) =>
    db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      num,
      JSON.stringify({ repo, num, state, draft: false, updated: "2026-12-18" }),
    ]);
  pr(1, "MERGED");
  pr(2, "OPEN");
  pr(3, "CLOSED");
  source.tasks = [
    { ...task("a", "COMPLETED"), pr: 1 },
    { ...task("c", "COMPLETED"), pr: 2 },
    { ...task("d"), pr: 3 },
    task("e", "CANCELLED"),
    task("f", "FAILED"),
    { ...task("g", "COMPLETED"), pr: 3, ambiguousPR: true },
  ];
  source.solutions = [];
  await loops.tick();
  const tasks = loops.view().projects[0].tasks;
  expect(tasks.map((t) => Boolean(t.archiveKey))).toEqual([true, false, false, true, false, false]);
  function change(action: string, key: string) {
    return new URLSearchParams({ revision: "0", action, confirm: action + ":1", pick: key });
  }
  const key = tasks[0].archiveKey!;
  expect(loops.change(change("archive", "made-up"))).toBe("stale");
  expect(loops.change(change("archive", key))).toBe("archived");
  const next = restart();
  await next.tick();
  expect(next.view().projects[0].tasks[0].archived).toBeTrue();
  expect(next.change(change("restore", key))).toBe("restored");
  expect(next.change(change("archive", key))).toBe("archived");
  pr(1, "OPEN");
  expect(next.view().projects[0].tasks[0].archived).toBeUndefined();
  expect(next.view().projects[0].tasks[0].readyForReview).toBeTrue();
  expect(next.view().projects[0].solutions).toHaveLength(0);
  db.run("UPDATE fetched SET stamp='2020-01-01'");
  expect(next.view().projects[0].tasks[0].readyForReview).toBeTrue();
  expect(next.view().projects[0].tasks[0].prStatus?.stale).toBeTrue();
  expect(next.view().projects[0].tasks[0].archiveKey).toBeUndefined();
  pr(1, "CLOSED");
  expect(next.view().projects[0].tasks[0].readyForReview).toBeUndefined();
  expect(next.view().projects[0].tasks[0].archiveKey).toBeUndefined();
});

test("ownRepo workspace ID is cached across reads and cleared on WrongProject", async () => {
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + ownRepo, config: { baseBranch: "develop" } }],
  };
  let workspaceListCalls = 0;
  let duplicate = false;
  let missing = false;
  const client = new StitchLoops(
    "AQ.test",
    () => "",
    () => false,
    (async (url: string) => {
      const u = new URL(url);
      const path = u.pathname.slice("/v2alpha/".length);
      if (path === "workspaces") {
        workspaceListCalls++;
        return Response.json({
          workspaces: duplicate ? [workspace, workspace] : [workspace],
        });
      }
      if (path === ws)
        return missing ? new Response(null, { status: 404 }) : Response.json(workspace);
      if (path === ws + "/goals") return Response.json({ goals: [] });
      if (path === ws + "/insights") return Response.json({ insights: [] });
      if (path === ws + "/tasks") return Response.json({ tasks: [] });
      throw Error("Unexpected request: " + path);
    }) as unknown as typeof fetch,
  );
  await client.read(ownRepo);
  await client.read(ownRepo);
  expect(workspaceListCalls).toBe(1);

  missing = true;
  await expect(client.read(ownRepo)).rejects.toThrow("Stitch 404");
  missing = false;
  await client.read(ownRepo);
  expect(workspaceListCalls).toBe(2);

  // Changing baseBranch rejects with WrongProject and clears the cache.
  workspace.repositories[0].config.baseBranch = "main";
  await expect(client.read(ownRepo)).rejects.toThrow(WrongProject);
  expect(workspaceListCalls).toBe(2);

  // Subsequent read re-discovers workspaces and catches duplicates even if baseBranch is restored.
  workspace.repositories[0].config.baseBranch = "develop";
  duplicate = true;
  await expect(client.read(ownRepo)).rejects.toThrow(WrongProject);
  expect(workspaceListCalls).toBe(3);
});

test("workspace verification runs concurrently with collection reads and WrongProject wins on failure", async () => {
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
  };
  let startedBeforeVerifyFinished = 0;
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((r) => {
    releaseVerify = r;
  });
  let failVerify = false;
  let failGoals = false;

  const client = new StitchLoops(
    "AQ.test",
    () => "w",
    () => false,
    (async (url: string) => {
      const u = new URL(url);
      const path = u.pathname.slice("/v2alpha/".length);
      if (path === ws) {
        if (!failVerify) await verifyGate;
        else {
          await new Promise((r) => setTimeout(r, 15));
          return Response.json({
            name: ws,
            repositories: [{ url: "franprince/" + repo, config: { baseBranch: "main" } }],
          });
        }
        return Response.json(workspace);
      }
      if (path === ws + "/goals") {
        startedBeforeVerifyFinished++;
        if (startedBeforeVerifyFinished === 3) releaseVerify();
        if (failGoals) return new Response("err", { status: 500 });
        return Response.json({ goals: [] });
      }
      if (path === ws + "/insights") {
        startedBeforeVerifyFinished++;
        if (startedBeforeVerifyFinished === 3) releaseVerify();
        return Response.json({ insights: [] });
      }
      if (path === ws + "/tasks") {
        startedBeforeVerifyFinished++;
        if (startedBeforeVerifyFinished === 3) releaseVerify();
        return Response.json({ tasks: [] });
      }
      throw Error("Unexpected request: " + path);
    }) as unknown as typeof fetch,
  );

  // All 3 initial collection reads start before verify resolves.
  await client.read(repo);
  expect(startedBeforeVerifyFinished).toBe(3);

  // Even when a collection fails faster with HTTP 500, WrongProject from verify rejects read().
  failVerify = true;
  failGoals = true;
  await expect(client.read(repo)).rejects.toThrow(WrongProject);
});

test("Loops syncs active proposals and history when Google rejects filters on assessments", async () => {
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
  };
  const seenFilters: Record<string, string | null> = {};
  let assessmentsListCalls = 0;
  let historicalAssessmentFetches = 0;
  let includeActiveInsight = true;

  const client = new StitchLoops(
    "AQ.test",
    () => "w",
    () => false,
    (async (url: string) => {
      const u = new URL(url);
      const path = u.pathname.slice("/v2alpha/".length);
      if (path === ws) return Response.json(workspace);
      if (path === ws + "/goals")
        return Response.json({ goals: [{ name: ws + "/goals/g1", title: "Goal 1" }] });
      if (path === ws + "/insights") {
        seenFilters.insights = u.searchParams.get("filter");
        return Response.json({
          insights: includeActiveInsight
            ? [
                {
                  name: ws + "/insights/active-1",
                  title: "Active problem",
                  goals: [ws + "/goals/g1"],
                  state: "ACTIVE",
                },
              ]
            : [],
        });
      }
      if (path === ws + "/assessments") {
        assessmentsListCalls++;
        seenFilters.assessments = u.searchParams.get("filter");
        if (u.searchParams.has("filter"))
          return Response.json({ error: { status: "INVALID_ARGUMENT" } }, { status: 400 });
        return Response.json({
          assessments: [
            {
              name: ws + "/assessments/a-mixed",
              title: "Includes a stale insight",
              insights: [ws + "/insights/active-1", ws + "/insights/inactive-2"],
            },
            {
              name: ws + "/assessments/a-active",
              title: "Active proposal",
              insights: [ws + "/insights/active-1"],
              updateTime: "2026-01-01T00:00:00Z",
              spec: { summary: "Summary" },
            },
          ],
        });
      }
      if (path === ws + "/assessments/a-old") {
        historicalAssessmentFetches++;
        return Response.json({
          name: ws + "/assessments/a-old",
          title: "Recovered historical title",
          insights: [ws + "/insights/inactive-99"],
        });
      }
      if (path === ws + "/tasks") {
        return Response.json({
          tasks: [
            {
              name: ws + "/tasks/t-old",
              assessment: "a-old",
              state: "COMPLETED",
              insights: ["inactive-99"],
              goals: ["g1"],
            },
          ],
        });
      }
      throw Error("Unexpected request: " + path);
    }) as unknown as typeof fetch,
  );

  const loops = new Loops(new Queue().db, [repo], client, () => false);
  await loops.tick();
  const [board1] = loops.view().projects;
  expect(board1.error).toBeUndefined();
  expect(board1.ready).toBeTrue();
  expect(seenFilters.insights).toBe('state="ACTIVE"');
  expect(seenFilters.assessments).toBeNull();
  expect(assessmentsListCalls).toBe(1);
  expect(historicalAssessmentFetches).toBe(1);
  expect(board1.solutions.map((s) => s.id)).toEqual(["a-active"]);
  expect(board1.tasks[0].title).toBe("Recovered historical title");

  // Second read with no active insights skips assessments list AND reuses cached historical title.
  includeActiveInsight = false;
  await loops.tick();
  const [board2] = loops.view().projects;
  expect(board2.ready).toBeTrue();
  expect(assessmentsListCalls).toBe(1);
  expect(historicalAssessmentFetches).toBe(1);
  expect(board2.solutions).toEqual([]);
  expect(board2.tasks[0].title).toBe("Recovered historical title");
});

test("Loops.run() syncs repositories with bounded concurrency and isolates per-repo errors", async () => {
  const { db } = new Queue();
  const repos = ["r1", "r2", "r3", "r4", "r5"];
  const paused = new Set(["r5"]);
  let inFlight = 0;
  let maxInFlight = 0;
  const synced: string[] = [];

  const api: LoopAPI = {
    read: async (r) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      synced.push(r);
      if (r === "r2") throw new WrongProject();
      if (r === "r3") throw Error("network down");
      return { workspace: "w-" + r, goals: [], solutions: [], tasks: [] };
    },
    check: async () => true,
    start: async (_r, _b, s) => task(s.id),
  };

  const loops = new Loops(db, repos, api, (r) => paused.has(r), undefined, 2);
  await loops.tick();

  expect(maxInFlight).toBe(2);
  expect(synced.sort()).toEqual(["r1", "r2", "r3", "r4"]);
  const { projects } = loops.view(false);
  expect(projects.map((p) => p.repo)).toEqual(repos);
  expect(projects[0].ready).toBeTrue();
  expect(projects[1].error).toBe("Verificá el workspace, el repositorio y la rama develop.");
  expect(projects[2].error).toBe("No se pudo actualizar Stitch.");
  expect(projects[3].ready).toBeTrue();
  expect(projects[4].paused).toBeTrue();
});

test("Loops.run() dispatches in a single snapshot pass and enforces live limit changes mid-batch", async () => {
  const { db } = new Queue();
  const repos = ["r1", "r2", "r3", "r4"];
  const boards = new Map<string, Board>(
    repos.map((r, i) => [
      r,
      {
        workspace: "w" + i,
        goals: [{ id: "goal", title: "Loop" }],
        solutions: [solution(r + "-s1"), solution(r + "-s2")],
        tasks: [],
      },
    ]),
  );
  const started: string[] = [];
  let checkCount = 0;
  const api: LoopAPI = {
    read: async (r) => structuredClone(boards.get(r)!),
    check: async () => {
      checkCount++;
      // Lower limit from 5 to 2 while checking the 3rd order.
      if (checkCount === 3) loops.saveLimit(2, 0);
      return true;
    },
    start: async (_r, _b, s) => {
      started.push(s.id);
      return task(s.id);
    },
  };

  const loops = new Loops(db, repos, api, () => false);
  await loops.tick();
  expect(
    loops.change(requestPicks("key-r1-s1", "key-r2-s1", "key-r3-s1", "key-r4-s1", "key-r1-s2")),
  ).toBe("queued");

  // Make the equal-timestamp ordering deterministic even across clock ticks.
  db.run("UPDATE loop_orders SET created = 1");
  let viewCalls = 0;
  const origView = loops.view.bind(loops);
  loops.view = ((withArchive?: boolean) => {
    viewCalls++;
    return origView(withArchive);
  }) as typeof loops.view;

  await loops.tick();

  // run() uses single-pass snapshot without repeated view(false) calls.
  expect(viewCalls).toBeLessThanOrEqual(1);
  // 2 orders started before the live limit drop to 2 took effect during the 3rd order's check().
  expect(started).toEqual(["r1-s1", "r2-s1"]);
  expect(origView(false).active).toBe(2);
  expect(loops.capacity()).toMatchObject({ active: 2, pending: 3, limit: 2 });
});

test("Loops.view() and POST /dashboard/loops avoid Metrics.rows(), skip metrics JSON.parse, and run archive lookup once on archive/restore", async () => {
  const q = new Queue();
  const worker = new Worker(q);
  const releases = new Releases(q.db);
  const panel = new Dashboard(
    worker,
    releases,
    [repo],
    [repo],
    new GitHubLogin({ client: "c", key: "k", owner: "1" }),
  );
  const source: Board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop" }],
    solutions: [],
    tasks: [
      { ...task("merged", "COMPLETED"), pr: 10 },
      { ...task("closed", "COMPLETED"), pr: 11 },
      { ...task("open", "COMPLETED"), pr: 12 },
      { ...task("ambiguous", "COMPLETED"), pr: 10, ambiguousPR: true },
      task("cancelled", "CANCELLED"),
      task("failed", "FAILED"),
    ],
  };
  const api: LoopAPI = {
    read: async () => structuredClone(source),
    check: async () => true,
    start: async (_r, _b, s) => task(s.id),
  };
  const loops = new Loops(q.db, [repo], api, () => false, panel.metrics);
  panel.loops = loops;

  q.db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  // Seed historical PR rows alongside the board's terminal PRs.
  q.db.transaction(() => {
    for (let i = 1; i <= 200; i++) {
      const state = i === 12 ? "OPEN" : i % 2 === 0 ? "MERGED" : "CLOSED";
      q.db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
        repo,
        i,
        JSON.stringify({ repo, num: i, state, draft: false, updated: "2026-12-18T00:00:00Z" }),
      ]);
    }
  })();

  await loops.tick();

  let rowsCalls = 0;
  let loopPRStatesCalls = 0;
  const origRows = panel.metrics.rows.bind(panel.metrics);
  panel.metrics.rows = () => {
    rowsCalls++;
    return origRows();
  };
  const origLoopPRStates = panel.metrics.loopPRStates.bind(panel.metrics);
  panel.metrics.loopPRStates = (targets) => {
    loopPRStatesCalls++;
    return origLoopPRStates(targets);
  };

  let metricsParses = 0;
  const origParse = JSON.parse;
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (typeof text === "string" && text.includes('"updated":"2026-12-18T00:00:00Z"')) {
      metricsParses++;
    }
    return origParse(text, reviver);
  }) as typeof JSON.parse;

  try {
    const initial = loops.view();
    expect(rowsCalls).toBe(0);
    expect(loopPRStatesCalls).toBe(1);
    expect(metricsParses).toBe(0);
    expect(initial.projects[0].tasks.filter((t) => t.readyForReview).map((t) => t.pr)).toEqual([
      12,
    ]);
    expect(initial.projects[0].tasks.map((t) => Boolean(t.archiveKey))).toEqual([
      true,
      true,
      false,
      false,
      true,
      false,
    ]);

    const sid = "a".repeat(64);
    let csrf = "b".repeat(64);
    panel.sessions.set(sid, { csrf, expires: Date.now() + 60_000 });
    const postLoops = async (fields: Record<string, string>) => {
      const body = new URLSearchParams({ csrf, ...fields });
      return panel.handle(
        new Request("https://stitch.franprince.dev/dashboard/loops", {
          method: "POST",
          headers: {
            cookie: "__Host-stitch=" + sid,
            origin: "https://stitch.franprince.dev",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: body.toString(),
        }),
      );
    };

    const key = initial.projects[0].tasks[0].archiveKey!;
    loopPRStatesCalls = 0;
    const archiveRes = await postLoops({
      action: "archive",
      revision: "0",
      confirm: "archive:1",
      pick: key,
    });
    expect(archiveRes.status).toBe(200);
    const archiveBody = await archiveRes.json();
    expect(archiveBody.result).toBe("archived");
    expect(archiveBody.csrf).not.toBe(csrf);
    expect(rowsCalls).toBe(0);
    expect(loopPRStatesCalls).toBe(1);
    expect(metricsParses).toBe(0);
    expect(archiveBody.board).toEqual(loops.view());
    csrf = archiveBody.csrf;

    loopPRStatesCalls = 0;
    const restoreRes = await postLoops({
      action: "restore",
      revision: "0",
      confirm: "restore:1",
      pick: key,
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = await restoreRes.json();
    expect(restoreBody.result).toBe("restored");
    expect(restoreBody.csrf).not.toBe(csrf);
    expect(rowsCalls).toBe(0);
    expect(loopPRStatesCalls).toBe(1);
    expect(metricsParses).toBe(0);
    expect(restoreBody.board).toEqual(loops.view());
    csrf = restoreBody.csrf;

    // 400 and 409 preserve status codes without rotating CSRF.
    const invalidRes = await postLoops({
      action: "archive",
      revision: "0",
      confirm: "archive:99",
      pick: key,
    });
    expect(invalidRes.status).toBe(400);
    const staleRes = await postLoops({
      action: "archive",
      revision: "99",
      confirm: "archive:1",
      pick: key,
    });
    expect(staleRes.status).toBe(409);
    expect(panel.sessions.get(sid)?.csrf).toBe(csrf);
  } finally {
    JSON.parse = origParse;
  }
});

const discardVote = {
  action: "discard",
  choice: 0,
  reason: "Ya existe un cambio con el mismo título.",
};
test("a drain during final manual validation leaves the order queued until admission resumes", async () => {
  const { loops, api, started } = example();
  await loops.tick();
  expect(loops.change(requestPicks("key-a"))).toBe("queued");
  api.check = async () => {
    loops.draining = () => true;
    return true;
  };
  await loops.tick();
  expect(started).toEqual([]);
  api.check = async () => true;
  loops.draining = () => false;
  await loops.tick();
  expect(started).toEqual(["a"]);
});

test("a drain during final automatic validation leaves the solution available", async () => {
  const { loops, api, started, source } = automaticExample();
  source.solutions = [solution("a")];
  let checks = 0;
  api.check = async () => {
    if (++checks === 2) loops.draining = () => true;
    return true;
  };
  await loops.tick();
  expect(started).toEqual([]);
  loops.draining = () => false;
  await loops.tick();
  expect(started).toEqual(["a"]);
});

function automaticExample(
  answer: unknown = { action: "start", choice: 1, reason: "Alcance acotado." },
  history: Batch[] = [],
) {
  const requests: RequestInit[] = [];
  const config: LoopAutomation = {
    repos: [repo],
    env: { NIHONGO_RENSHUU_ASTRA_API_KEY: "fixture" },
    request: (async (_url: string, init: RequestInit) => {
      requests.push(init);
      if (answer instanceof Error) throw answer;
      return Response.json({
        model: "gpt-6.3-astra",
        status: "completed",
        output: [
          {
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: JSON.stringify(answer) }],
          },
        ],
      });
    }) as typeof fetch,
  };
  const app = example(history, config);
  app.db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  app.db.run("INSERT OR REPLACE INTO loop_other_pulls VALUES(?,'[]')", [repo]);
  app.source.solutions = [solution("a")];
  const discarded: { id: string; reason: string }[] = [];
  app.api.dismiss = async (_repo, _board, id, reason) => {
    discarded.push({ id, reason });
  };
  return { ...app, requests, discarded, config };
}

test("a review selection defers automatic Stitch tasks but allows a manual order", async () => {
  for (const automatic of [false, true]) {
    const { db, loops, started } = automatic ? automaticExample() : example();
    ensureBatchState(db);
    const turn = [1, 2].map((pr) => ({ pr, sha: String(pr).repeat(40), since: Date.now() }));
    db.run("INSERT INTO project_batch_state VALUES (?, 'w',?)", [repo, JSON.stringify({ turn })]);
    await loops.tick();
    if (!automatic) {
      expect(loops.change(requestPicks("key-c"))).toBe("queued");
      await loops.tick();
    }
    expect(started).toEqual(automatic ? [] : ["c"]);
  }
});

test("manual and automatic Loop starts use their own capacity while another project runs CI", async () => {
  for (const automatic of [false, true]) {
    const { db, loops, started } = automatic ? automaticExample() : example();
    registeredProject(db, repo);
    registeredProject(db, "other-project", "other");
    db.run("UPDATE project_registry SET ci_pr=2,ci_at=? WHERE repo='other-project'", [Date.now()]);
    loops.turns.planner = { db, limit: () => 1 };
    await loops.tick();
    if (!automatic) {
      expect(loops.change(requestPicks("key-c"))).toBe("queued");
      await loops.tick();
    }
    expect(started).toEqual([automatic ? "a" : "c"]);
  }
});

test("parked PR recoveries allow unrelated task selection while active and unconfirmed work still blocks it", async () => {
  const make = (pr: number, state: string): Batch => ({
    id: "batch-" + pr,
    repo,
    base_sha: "b".repeat(40),
    items: [{ pr, head_sha: "a".repeat(40), paths: ["src/a.ts"], lines: 5 }],
    attempt: 1,
    started: Date.now() - 3600000,
    state,
    recovery: [
      {
        pr,
        sha: "a".repeat(40),
        status: state === "waiting" ? "waiting" : "queued",
        reason: "Requires fresh evidence",
      },
    ],
  });
  const history: Batch[] = [
    make(451, "recovering"),
    { ...make(424, "waiting"), publishingSince: Date.now() - 24 * 3600000 },
  ];
  const { db, loops, started, requests } = automaticExample(undefined, history);
  const membership = new LoopApps(
    db,
    [repo],
    () => "w",
    () => false,
    "test",
  );
  membership.api.workspaces = async () => [
    {
      name: "workspaces/w",
      repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
    },
  ];
  membership.api.workspaceBranch = async () => "develop";
  await membership.migrate();
  loops.turns.planner = { db, limit: () => 4 };
  for (const lock of [
    make(23, "checking"),
    make(24, "retryQueued"),
    { ...make(25, "recovering"), localDispatchPending: true },
    { ...make(26, "waiting"), publishingSince: Date.now() },
  ]) {
    history.push(lock);
    await loops.tick();
    expect(requests).toHaveLength(0);
    history.pop();
  }
  await loops.tick();
  expect(requests).toHaveLength(1);
  expect(started).toEqual(["a"]);
  expect(history.map((b) => b.state)).toEqual(["recovering", "waiting"]);
  expect(db.query("SELECT tasks FROM project_registry WHERE repo=?").get(repo)).toEqual({
    tasks: 1,
  });
});

test("automatic starts use the best suggested alternative, share capacity and avoid repeating an uncertain POST", async () => {
  const { loops, db, source, api, restart, requests } = automaticExample();
  source.solutions = [
    { ...solution("a"), rank: 2 },
    { ...solution("b", "a"), rank: 1 },
    { ...solution("c"), goals: ["second"] },
  ];
  loops.saveLimit(1, 0);
  const sent: string[] = [];
  api.start = async (_repo, _board, s) => {
    sent.push(s.id);
    const row = db.query("SELECT state FROM loop_orders WHERE assessment=?").get(s.id);
    expect(row).toEqual({ state: "UNKNOWN" });
    throw Error("network");
  };
  await Promise.all([loops.tick(), loops.tick()]);
  const next = restart();
  await next.tick();
  expect(next.capacity()).toMatchObject({ active: 1, pending: 0 });
  expect(sent).toEqual(["b"]);
  expect(requests).toHaveLength(1);
  source.tasks = [{ ...task("b", "COMPLETED"), insights: ["a"] }];
  await next.tick();
  expect(sent).toEqual(["b", "c"]);
  expect(next.view().projects[0].tasks.find((t) => t.assessment === "b")?.automatic).toContain(
    "Astra",
  );
});

test("automatic suggestions defer to manual picks, preserve cancellation, and check the credit limit at dispatch", async () => {
  const { loops, db, source, started, api, restart } = automaticExample();
  source.solutions = [solution("a"), solution("b", "a"), solution("c")];
  db.run("DELETE FROM fetched");
  await loops.tick();
  expect(loops.change(requestPicks("key-b"))).toBe("queued");
  expect(loops.change(new URLSearchParams("action=cancel&revision=0&confirm=key-b"))).toBe(
    "cancelled",
  );
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  api.check = async () => {
    loops.saveLimit(5, 0, 0);
    return true;
  };
  await loops.tick();
  api.check = async () => true;
  const next = restart();
  await next.tick();
  expect(started).toEqual([]);
  expect(
    next.change(new URLSearchParams("action=settings&confirm=settings&limit=1&revision=1")),
  ).toBe("saved");
  expect(next.capacity().automation[repo].enabled).toBeTrue();
  const form = requestPicks("key-c");
  form.set("revision", "2");
  expect(next.change(form)).toBe("queued");
  await next.tick();
  expect(started).toEqual(["c"]);
  source.tasks = [task("c", "COMPLETED")];
  next.saveLimit(5, 3, 48);
  await next.tick();
  expect(started).toEqual(["c"]);
});

test("pauses, sync errors, missing GitHub history and failed preflight stop automation", async () => {
  const { loops, db, pause, api, source, config, started, requests, discarded } =
    automaticExample();
  source.solutions.push({ ...solution("b"), risk: "HIGH" });
  source.tasks = [{ ...task("old", "COMPLETED"), title: "Proposal a", pr: 8 }];
  const metrics = new Metrics(db);
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    8,
    JSON.stringify({ repo, num: 8, state: "MERGED", base: "develop", title: "Proposal a" }),
  ]);
  pause();
  await loops.tick();
  pause(false);
  metrics.recordSync(repo, "error");
  await loops.tick();
  metrics.recordSync(repo, "ok");
  db.run("UPDATE fetched SET stamp=?", [new Date(Date.now() - 16 * 60_000).toISOString()]);
  await loops.tick();
  db.run("UPDATE fetched SET stamp=?", [new Date().toISOString()]);
  config.ready = () => false;
  await loops.tick();
  expect(requests).toHaveLength(0);
  config.ready = () => true;
  source.solutions[1].risk = "LOW";
  api.check = async () => false;
  await loops.tick();
  api.check = async () => {
    pause();
    return true;
  };
  await loops.tick();
  expect(started).toEqual([]);
  expect(discarded).toEqual([]);
});

test("Astra chooses only among Revisar alternatives and does not change PR review settings", async () => {
  const { loops, source, db, started, requests, discarded } = automaticExample({
    action: "start",
    choice: 2,
    reason: "Independiente.",
  });
  source.solutions = [solution("a"), solution("b", "a"), solution("c", "a")];
  source.tasks = [{ ...task("old", "BLOCKED"), title: "Proposal a" }];
  await loops.tick();
  expect(requests).toHaveLength(1);
  const request = JSON.parse(String(requests[0].body));
  expect(request).toMatchObject({
    model: "gpt-6.3-astra",
    store: false,
    tools: [],
    text: { format: { strict: true, name: "loop_decision" } },
  });
  expect(JSON.parse(request.input).options.map((v: { title: string }) => v.title)).toEqual([
    "Proposal b",
    "Proposal c",
  ]);
  expect(started).toEqual(["c"]);
  expect(discarded).toEqual([]);
  expect(loops.view().projects[0].tasks[0].automatic).toContain("Independiente.");
  expect(db.query("SELECT name FROM sqlite_master WHERE name='review_selectors'").get()).toBeNull();
});

test("automatic Loops escalate an inconclusive decision after a restart", async () => {
  const { loops, source, requests, restart } = automaticExample({
    action: "manual",
    choice: 0,
    reason: "Falta información.",
  });
  source.solutions[0].risk = "HIGH";
  await loops.tick();
  const next = restart();
  await next.tick();
  expect(next.view().projects[0].solutions[0]?.automatic ?? "").not.toContain("Revisión manual");
  expect(requests).toHaveLength(2);
  expect(JSON.parse(String(requests[0].body)).text.format.schema.properties.action.enum).toEqual([
    "start",
    "discard",
    "defer",
  ]);
  expect(JSON.parse(String(requests[1].body)).reasoning).toEqual({ effort: "high" });
});

test("a useful stronger opinion teaches only that workspace, goal, risk and scope for 30 days", async () => {
  const s = automaticExample({ action: "defer", choice: 0, reason: "Falta contexto." });
  s.source.solutions[0].risk = "HIGH";
  await s.loops.tick();
  expect(s.requests).toHaveLength(1);
  const env = { ...s.config.env, ANTHROPIC_API_KEY: "test" };
  s.config.env = env;
  let fable = 0;
  const first = s.config.request!;
  s.config.request = (async (url: string, init: RequestInit) => {
    if (url.includes("api.openai.com")) return first(url, init);
    fable++;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("claude-fable-5-2");
    expect(body.messages[0].content).not.toContain("Falta contexto.");
    return Response.json({
      model: body.model,
      role: "assistant",
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "private" },
        {
          type: "text",
          text: JSON.stringify({ action: "start", choice: 1, reason: "Es independiente." }),
        },
      ],
    });
  }) as typeof fetch;
  await s.restart().tick();
  expect(s.started).toEqual(["a"]);
  s.source.tasks = [task("a", "COMPLETED")];
  s.source.solutions = [{ ...solution("b"), risk: "HIGH" }];
  const next = s.restart();
  await next.tick();
  expect(s.started).toEqual(["a", "b"]);
  expect(next.view().projects[0].tasks.find((t) => t.assessment === "b")?.automatic).toContain(
    "Según el historial",
  );
  expect(fable).toBe(2);
  s.source.tasks.push(task("b", "COMPLETED"));
  for (const other of [{ risk: "CRITICAL" }, { size: "LARGE" }, { goals: ["different"] }]) {
    s.source.solutions = [{ ...solution("c" + s.requests.length), risk: "HIGH", ...other }];
    await s.restart().tick();
  }
  s.db.run("UPDATE loop_preferences SET learned=0");
  s.source.solutions = [{ ...solution("expired"), risk: "HIGH" }];
  await s.restart().tick();
  expect(s.requests).toHaveLength(5);
  expect(fable).toBe(2);
});

test("malformed or unavailable decisions wait without repeated billing", async () => {
  for (const response of [
    { action: "start", choice: 3, reason: "Elección inexistente." },
    { action: "discard", choice: 1, reason: "Inválida." },
    new Error("sensitive upstream error"),
    null,
  ]) {
    const { loops, source, started, config, requests, discarded, restart } =
      automaticExample(response);
    source.solutions[0].risk = "HIGH";
    if (response === null) config.env = {};
    await loops.tick();
    const next = restart();
    await next.tick();
    expect(next.view().projects[0].solutions[0].automatic).toContain("En espera");
    expect(JSON.stringify(next.view())).not.toContain("sensitive");
    expect(requests).toHaveLength(response === null ? 0 : 1);
    expect(started).toEqual([]);
    expect(discarded).toEqual([]);
  }
});

test("a lost receipt cannot trigger a dismissal or teach a preference after a change of context", async () => {
  for (const result of [
    null,
    JSON.stringify({ error: true }),
    JSON.stringify({
      action: "manual",
      choice: 0,
      reason: "No se pudo confirmar la decisión. Revisá la sugerencia.",
    }),
  ]) {
    const s = automaticExample({ action: "defer", choice: 0, reason: "Revisar." });
    s.source.solutions[0].risk = "HIGH";
    await s.loops.tick();
    s.db.run("UPDATE loop_decisions SET result=?", [result]);
    s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
    await s.restart().tick();
    s.source.tasks = [task("different")];
    await s.restart().tick();
    expect(s.requests).toHaveLength(1);
    expect(s.discarded).toEqual([]);
    expect(s.started).toEqual([]);
    expect(s.db.query("SELECT 1 FROM loop_preferences").get()).toBeNull();
  }
});

test("Stitch receives one discard reason per insight, including Astra decisions but never mixed alternatives", async () => {
  const { loops, source, started, requests, discarded, restart } = automaticExample({
    action: "discard",
    choice: 0,
    reason: "El mismo cambio ya está incluido.",
  });
  source.solutions = [solution("a"), solution("b", "a"), { ...solution("c"), risk: "HIGH" }];
  source.tasks = ["a", "b"].map((id) => ({
    ...task("other-" + id, "COMPLETED"),
    goals: ["other"],
    title: "Proposal " + id,
  }));
  await loops.tick();
  expect(started).toEqual([]);
  await loops.tick();
  expect(discarded.map((d) => d.id)).toEqual(["a", "c"]);
  expect(discarded[0].reason).toContain("Astra");
  expect(discarded[1].reason).toContain("Astra");
  await restart().tick();
  expect(requests).toHaveLength(2);
  expect(discarded).toHaveLength(2);
  const mixed = automaticExample();
  mixed.source.solutions.push(solution("b", "a"));
  mixed.source.tasks = [{ ...source.tasks[0], state: "BLOCKED" }];
  await mixed.loops.tick();
  expect(mixed.started).toEqual(["b"]);
  expect(mixed.discarded).toEqual([]);
});

test("a discarded insight is revalidated and dismissed with its etag and reason through Stitch", async () => {
  const { db } = new Queue();
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
  };
  const insight = {
    name: ws + "/insights/a",
    title: "Repeated",
    state: "ACTIVE",
    goals: ["goal"],
    etag: "etag1",
  };
  const item = { name: ws + "/assessments/a", title: "Repeated", insights: ["a"] };
  const posts: { path: string; body: unknown }[] = [];
  let changed = true;
  const client = new StitchLoops(
    "AQ.fixture",
    () => "w",
    () => false,
    (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.slice("/v2alpha/".length);
      if (init.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ ...insight, state: "DISMISSED" });
      }
      if (path === ws) return Response.json(workspace);
      if (path === insight.name)
        return Response.json(changed ? { ...insight, etag: "etag2" } : insight);
      if (path === item.name) return Response.json(item);
      if (path === ws + "/insights") return Response.json({ insights: [insight] });
      if (path === ws + "/goals")
        return Response.json({ goals: [{ name: "goal", title: "Loop" }] });
      if (path === ws + "/assessments") return Response.json({ assessments: [item] });
      if (path === ws + "/tasks") return Response.json({ tasks: [] });
      throw Error("Unexpected URL");
    }) as typeof fetch,
  );
  const loops = new Loops(
    db,
    [repo],
    client,
    () => false,
    new Metrics(db),
    undefined,
    undefined,
    automaticExample({
      action: "discard",
      choice: 0,
      reason: "El título coincide con un PR integrado.",
    }).config,
  );
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    1,
    JSON.stringify({ repo, num: 1, state: "MERGED", base: "develop", title: "Repeated" }),
  ]);
  await loops.tick();
  expect(posts).toHaveLength(0);
  changed = false;
  await loops.tick();
  expect(posts).toEqual([
    {
      path: insight.name + ":dismiss",
      body: { etag: "etag1", dismissReason: "Astra · El título coincide con un PR integrado." },
    },
  ]);
  expect(db.query("SELECT state FROM loop_dismissals").get()).toEqual({ state: "SENT" });
});

test("an unconfirmed dismissal cannot turn into an automatic start after restart", async () => {
  const { loops, restart, api, source, started, requests } = automaticExample({
    action: "discard",
    choice: 0,
    reason: "Trabajo duplicado.",
  });
  source.tasks = [task("other", "COMPLETED")];
  let sent = 0;
  api.dismiss = async () => {
    sent++;
    throw Error("lost response");
  };
  await loops.tick();
  source.tasks = [];
  const next = restart();
  await next.tick();
  expect(sent).toBe(1);
  expect(started).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(next.view().projects[0].solutions[0].automatic).toContain("sin confirmar");
});

test("a rate-limited dismissal rechecks all alternatives before retrying", async () => {
  const { db, loops, source, api, restart } = automaticExample(discardVote);
  source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  let sends = 0,
    checks = 0;
  api.check = async () => ++checks !== 3;
  api.dismiss = async () => {
    if (++sends === 1) throw new Refused("rate limited", 429);
  };
  await loops.tick();
  const next = restart();
  await next.tick();
  expect(sends).toBe(1);
  db.run("UPDATE loop_dismissals SET retry_at=0");
  await next.tick();
  expect(sends).toBe(1);
  await next.tick();
  await next.tick();
  expect(sends).toBe(2);
  expect(checks).toBe(4);
});

test("a rejected option cannot discard a shared insight from a wider proposal", async () => {
  const { loops, source, discarded } = automaticExample(discardVote);
  source.solutions.push({ ...solution("b"), insights: ["a", "b"], risk: "HIGH" });
  source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  await loops.tick();
  expect(discarded).toEqual([]);
  expect(loops.view().projects[0].solutions[0].automatic).toContain("comparte");
});

test("a second doubt waits for a new solution and does not rebill as tasks change", async () => {
  const { loops, restart, source, started, requests } = automaticExample({
    action: "manual",
    choice: 0,
    reason: "Requiere decisión.",
  });
  source.tasks = [task("other", "COMPLETED")];
  await loops.tick();
  source.tasks[0].state = "BLOCKED";
  await loops.tick();
  source.tasks = [];
  await restart().tick();
  expect(requests).toHaveLength(2);
  expect(started).toEqual([]);
  source.solutions[0].key = "a-v2";
  await loops.tick();
  expect(requests).toHaveLength(3);
  expect(started).toEqual([]);
});

test("nine same-goal suggestions only occupy one repository slot", async () => {
  const { loops, source, requests, started } = automaticExample();
  source.solutions = Array.from({ length: 9 }, (_, index) => solution(String(index)));
  source.solutions[1].title = "  proposal  0   ";
  for (let i = 0; i < 7; i++) await loops.tick();
  expect(started).toEqual(["0"]);
  expect(requests).toHaveLength(1);
  expect(loops.capacity()).toMatchObject({ active: 1, pending: 0 });
});

test("a manual alternative picked during automatic preflight wins the reservation", async () => {
  const { loops, source, started, api } = automaticExample();
  source.solutions.push(solution("b", "a"));
  api.check = async () => {
    loops.change(requestPicks("key-b"));
    return true;
  };
  await loops.tick();
  expect(started).toEqual([]);
  api.check = async () => true;
  await loops.tick();
  expect(started).toEqual(["b"]);
});

test("the orchestrator automates alongside configured batch projects", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const repos = [ownRepo, "asaichi-coffee", repo];
  for (const r of repos) db.run("INSERT INTO fetched VALUES(?,?)", [r, new Date().toISOString()]);
  const starts: string[] = [];
  const loops = new Loops(
    db,
    repos,
    {
      read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r)] }),
      check: async () => true,
      start: async (r) => {
        starts.push(r);
        return task(r);
      },
    },
    () => false,
    metrics,
    undefined,
    undefined,
    { ...automaticExample().config, env: { OPENAI_API_KEY: "test" }, repos: [repo, ownRepo] },
  );
  await loops.tick();
  await loops.tick();
  expect(starts).toEqual([ownRepo, repo]);
  expect(Object.keys(loops.capacity().automation)).toEqual([ownRepo, repo]);
});

test("a review pause disables new starts, paid decisions and discards together", async () => {
  const { loops, source, started, requests, discarded, config } = automaticExample();
  source.solutions.push(solution("b"), { ...solution("c"), risk: "HIGH" });
  source.tasks = [{ ...task("other", "BLOCKED"), goals: ["other"], title: "Proposal b" }];
  config.ready = () => false;
  await loops.tick();
  expect(loops.view().projects[0].solutions.map((s) => s.advice.verdict)).toEqual([
    "suggest",
    "reject",
    "review",
  ]);
  expect(started).toEqual([]);
  expect(requests).toEqual([]);
  expect(discarded).toEqual([]);
});

test("a GitHub sync that fails during preflight prevents both automatic starts and dismissals", async () => {
  for (const rejecting of [true, false]) {
    const { loops, db, api, source, started, discarded } = automaticExample();
    if (rejecting) source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
    api.check = async () => {
      new Metrics(db).recordSync(repo, "error");
      return true;
    };
    await loops.tick();
    expect(started).toEqual([]);
    expect(discarded).toEqual([]);
    expect(loops.view().projects[0].solutions[0].advice.verdict).toBe("stale");
  }
});

test("a stored legacy manual vote can be resolved without repeating the original evaluation", async () => {
  const s = automaticExample();
  s.source.solutions[0].risk = "HIGH";
  let calls = 0;
  s.api.check = async () => ++calls === 1;
  await s.loops.tick();
  s.db.run("UPDATE loop_decisions SET result=?", [
    JSON.stringify({ action: "manual", choice: 0, reason: "Revisar." }),
  ]);
  s.api.check = async () => true;
  const next = s.restart();
  await next.tick();
  await next.tick();
  expect(s.requests).toHaveLength(2);
  expect(s.started).toEqual(["a"]);
  expect(next.view().projects[0].tasks[0].automatic).toContain("Segunda opinión");
});

test("a failed legacy second opinion gets one fresh high-effort assessment across restarts", async () => {
  const s = automaticExample({ action: "defer", choice: 0, reason: "No alcanza." });
  s.source.solutions[0].risk = "HIGH";
  await s.loops.tick();
  await s.loops.tick();
  s.db.run(
    "UPDATE loop_decisions SET result=?,created=0,evidence='older' WHERE key LIKE 'strong:%'",
    [JSON.stringify({ error: true })],
  );
  s.config.env = { ...s.config.env, ANTHROPIC_API_KEY: "test" };
  await s.restart().tick();
  expect(s.requests).toHaveLength(3);
  expect(JSON.parse(String(s.requests[2].body)).reasoning).toEqual({ effort: "high" });
  expect(s.db.query("SELECT count(*) n FROM loop_decisions").get()).toEqual({ n: 3 });
  s.source.tasks = [task("different")];
  await s.restart().tick();
  expect(s.requests).toHaveLength(3);
  expect(s.discarded).toEqual([]);
  expect(s.started).toEqual([]);
});
test("confirmed escalation rejection gets a bounded fallback, unknown submissions never replay", async () => {
  for (const failure of ["rejected", "transport", "ambiguous", "pending"]) {
    const s = automaticExample({ action: "defer", choice: 0, reason: "Revisar." });
    s.source.solutions[0].risk = "HIGH";
    await s.loops.tick();
    s.config.env = { ...s.config.env, ANTHROPIC_API_KEY: "test" };
    const original = s.config.request!;
    let attempts = 0;
    s.config.request = (async (url: string, init: RequestInit) => {
      if (url.includes("api.openai.com")) return original(url, init);
      attempts++;
      if (failure === "transport") throw Error("private diagnostic");
      return new Response("private diagnostic", { status: failure === "ambiguous" ? 504 : 429 });
    }) as typeof fetch;
    await s.restart().tick();
    if (failure === "pending")
      s.db.run("UPDATE loop_decisions SET result=NULL WHERE key LIKE 'strong:%'");
    await s.restart().tick();
    expect(s.requests).toHaveLength(1);
    s.db.run("UPDATE loop_decisions SET created=0");
    await s.restart().tick();
    await s.restart().tick();
    expect(attempts).toBe(1);
    expect(s.requests).toHaveLength(failure === "rejected" ? 2 : 1);
    expect(JSON.stringify(s.db.query("SELECT result FROM loop_decisions").all())).not.toContain(
      "private diagnostic",
    );
    expect(s.started).toEqual([]);
  }
});

test("ambiguous Fable output never becomes a decision or a paid retry", async () => {
  for (const other of [{ type: "tool_use" }, { type: "text", text: "{}" }]) {
    const s = automaticExample({ action: "defer", choice: 0, reason: "Revisar." });
    s.source.solutions[0].risk = "HIGH";
    await s.loops.tick();
    s.config.env = { ...s.config.env, ANTHROPIC_API_KEY: "test" };
    let attempts = 0;
    s.config.request = (async (_url: string, _init: RequestInit) => {
      attempts++;
      return Response.json({
        model: "claude-fable-5-2",
        role: "assistant",
        stop_reason: "end_turn",
        content: [
          other,
          { type: "text", text: JSON.stringify({ action: "start", choice: 1, reason: "Vale." }) },
        ],
      });
    }) as typeof fetch;
    await s.restart().tick();
    s.db.run("UPDATE loop_decisions SET created=0");
    await s.restart().tick();
    expect(attempts).toBe(1);
    expect(s.started).toEqual([]);
    expect(
      s.db
        .query(
          "SELECT json_extract(result,'$.failure') failure FROM loop_decisions WHERE key LIKE 'strong:%'",
        )
        .get(),
    ).toEqual({ failure: "invalid_response" });
  }
});

test("an escalated retry can start once and never reuses an old decision when paused", async () => {
  const s = automaticExample({ action: "defer", choice: 0, reason: "Revisar." });
  s.source.solutions[0].risk = "HIGH";
  await s.loops.tick();
  await s.loops.tick();
  s.db.run("UPDATE loop_decisions SET result=?,created=0 WHERE key LIKE 'strong:%'", [
    JSON.stringify({ error: true }),
  ]);
  s.pause();
  await s.restart().tick();
  expect(s.requests).toHaveLength(2);
  s.pause(false);
  const original = s.config.request!;
  s.config.request = (async (url: string, init: RequestInit) => {
    const res = await original(url, init);
    const obj = await res.json();
    obj.output[0].content[0].text = JSON.stringify({
      action: "start",
      choice: 1,
      reason: "Ya se puede revisar.",
    });
    return Response.json(obj);
  }) as typeof fetch;
  await s.restart().tick();
  await s.restart().tick();
  expect(s.requests).toHaveLength(3);
  expect(s.started).toEqual(["a"]);
  expect(s.db.query("SELECT 1 FROM loop_preferences").get()).toBeNull();
});

test("dismissal failures (429, 4xx, network) keep snapshot ready, preserve board.solutions, allow loopPRs, and surface dismissalErrors", async () => {
  const cases = [
    {
      name: "429",
      error: new Refused("Stitch 429", 429),
      expectedState: "RETRY" as const,
      expectedMessage: "Stitch limitó los pedidos",
    },
    {
      name: "403",
      error: new Refused("Stitch 403", 403),
      expectedState: "REFUSED" as const,
      expectedMessage: "Stitch rechazó el descarte.",
    },
    {
      name: "network",
      error: new Error("lost connection"),
      expectedState: "UNKNOWN" as const,
      expectedMessage: "Descarte sin confirmar",
    },
  ];
  for (const tc of cases) {
    const s = automaticExample(discardVote);
    const failing = {
      ...solution("a"),
      problem: "Duplicated suggestion " + tc.name,
      goals: ["goal"],
    };
    const healthy = {
      ...solution("b"),
      problem: "Independent healthy suggestion",
      goals: ["goal2"],
    };
    s.source.goals = [
      { id: "goal", title: "Loop A" },
      { id: "goal2", title: "Loop B" },
    ];
    s.source.solutions = [failing, healthy];
    s.source.tasks = [
      { ...task("dup", "COMPLETED"), title: "Proposal a", goals: ["goal"] },
      { ...task("done", "COMPLETED"), pr: 42, title: "Completed work", goals: ["goal3"] },
    ];
    s.api.dismiss = async () => {
      throw tc.error;
    };
    await s.loops.tick();
    s.config.request = automaticExample().config.request;
    await s.loops.tick();
    const project = s.loops.view().projects[0];
    expect(project.error).toBeUndefined();
    expect(project.ready).toBeTrue();
    expect(s.loops.loopPRs(repo)).toEqual({ linked: new Set([42]) });
    // Failed suggestion stays in board.solutions until confirmed, while healthy suggestion still started.
    expect(project.solutions.some((item) => item.insights.includes("a"))).toBeTrue();
    expect(s.started).toEqual(["b"]);
    expect(project.dismissalErrors).toHaveLength(1);
    expect(project.dismissalErrors[0]).toMatchObject({
      insight: "a",
      title: "Duplicated suggestion " + tc.name,
      goals: ["goal"],
      state: tc.expectedState,
    });
    expect(project.dismissalErrors[0].error).toContain(tc.expectedMessage);
    if (tc.expectedState === "RETRY") {
      expect(
        project.solutions.find((item) => item.insights.includes("a"))?.retryConsultation,
      ).toBeUndefined();
      expect(project.dismissals).toEqual([]);
    } else {
      expect(project.dismissals).toHaveLength(1);
      expect(project.dismissals[0]).toMatchObject({
        insight: "a",
        title: "Duplicated suggestion " + tc.name,
        goals: ["goal"],
        state: tc.expectedState,
      });
    }
  }
});

test("successful dismissal removes suggestion only after SENT and exposes title, goals, reason, and state in Loops.view()", async () => {
  const s = automaticExample(discardVote);
  s.source.solutions = [{ ...solution("a"), problem: "Redundant card fix", goals: ["goal"] }];
  s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  let presentDuringDismiss = false;
  s.api.dismiss = async (_repo, board, insight) => {
    presentDuringDismiss = board.solutions.some((item) => item.insights.includes(insight));
  };
  await s.loops.tick();
  expect(presentDuringDismiss).toBeTrue();
  const project = s.loops.view().projects[0];
  expect(project.error).toBeUndefined();
  expect(project.ready).toBeTrue();
  expect(project.solutions).toEqual([]);
  expect(project.dismissalErrors).toEqual([]);
  expect(project.dismissals).toHaveLength(1);
  expect(project.dismissals[0]).toMatchObject({
    insight: "a",
    title: "Redundant card fix",
    goals: ["goal"],
    state: "SENT",
  });
  expect(project.dismissals[0].reason).toContain("mismo título");
  expect(project.dismissals[0].created).toBeGreaterThan(0);
});

test("loop_dismissals migration adds title and goals columns idempotently without losing legacy rows", async () => {
  const { db } = new Queue();
  db.run(`
    CREATE TABLE loop_dismissals (
      workspace TEXT NOT NULL, insight TEXT NOT NULL, repo TEXT NOT NULL,
      reason TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(workspace, insight)
    );
  `);
  db.run(
    "INSERT INTO loop_dismissals(workspace,insight,repo,reason,created,state) VALUES('w','legacy-1',?,'Motivo previo',12345,'SENT')",
    [repo],
  );
  const api: LoopAPI = {
    read: async () => ({
      workspace: "w",
      goals: [{ id: "goal", title: "Loop" }],
      solutions: [],
      tasks: [],
    }),
    check: async () => true,
    start: async () => task("x"),
  };
  const first = new Loops(db, [repo], api, () => false, new Metrics(db), undefined, undefined, {
    repos: [repo],
  });
  await first.tick();
  // Re-running constructor on already migrated table must be idempotent.
  const second = new Loops(db, [repo], api, () => false, new Metrics(db), undefined, undefined, {
    repos: [repo],
  });
  await second.tick();
  expect(second.view().projects[0].dismissals).toEqual([
    {
      insight: "legacy-1",
      title: "",
      goals: [],
      reason: "Motivo previo",
      created: 12345,
      state: "SENT",
    },
  ]);
});

test("manual retry clears failed or timed-out Loop consultations, wakes the poller, and never overrides confirmed decisions", async () => {
  for (const mode of ["error", "timeout"] as const) {
    const s = automaticExample(new Error("upstream 503"));
    s.source.solutions[0].risk = "HIGH";
    await s.loops.tick();
    if (mode === "timeout") {
      s.db.run("UPDATE loop_decisions SET result=NULL");
    }
    const stalled = s.restart();
    await stalled.tick();
    // No automatic second call without operator click.
    expect(s.requests).toHaveLength(1);
    const viewBefore = stalled.view();
    const sol = viewBefore.projects[0].solutions[0] as {
      key: string;
      automatic?: string;
      retryConsultation?: boolean;
    };
    expect(sol.retryConsultation).toBe(true);
    expect(sol.automatic).toContain("Podés reintentarla manualmente.");

    let woke = 0;
    stalled.wake = () => {
      woke++;
    };
    // Reject invalid confirmation or stale revision.
    expect(
      stalled.mutate(
        new URLSearchParams({
          action: "retry",
          revision: String(viewBefore.revision),
          pick: sol.key,
          confirm: "wrong",
        }),
      ).result,
    ).toBe("invalid");
    expect(
      stalled.mutate(
        new URLSearchParams({
          action: "retry",
          revision: String(viewBefore.revision + 1),
          pick: sol.key,
          confirm: "retry:" + sol.key,
        }),
      ).result,
    ).toBe("stale");
    expect(woke).toBe(0);

    // Valid manual retry clears the failed row and wakes the poller.
    const retried = stalled.mutate(
      new URLSearchParams({
        action: "retry",
        revision: String(viewBefore.revision),
        pick: sol.key,
        confirm: "retry:" + sol.key,
      }),
    );
    expect(retried.result).toBe("retried");
    expect(woke).toBe(1);
    expect(
      (retried.board?.projects[0].solutions[0] as { retryConsultation?: boolean } | undefined)
        ?.retryConsultation,
    ).toBeUndefined();

    // Now the next tick performs one fresh paid call and starts the task.
    s.config.request = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        status: "completed",
        model: body.model,
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  action: "start",
                  choice: 1,
                  reason: "Aprobada en reintento.",
                }),
              },
            ],
          },
        ],
      });
    }) as typeof fetch;
    await stalled.tick();
    expect(s.started).toEqual(["a"]);
  }

  // Confirmed decisions cannot be cleared via action=retry.
  const confirmed = automaticExample({ action: "defer", choice: 0, reason: "Duda real." });
  confirmed.source.solutions[0].risk = "HIGH";
  await confirmed.loops.tick();
  await confirmed.loops.tick();
  const v = confirmed.loops.view();
  const sol = v.projects[0].solutions[0] as { key: string; retryConsultation?: boolean };
  expect(sol.retryConsultation).toBeUndefined();
  expect(
    confirmed.loops.mutate(
      new URLSearchParams({
        action: "retry",
        revision: String(v.revision),
        pick: sol.key,
        confirm: "retry:" + sol.key,
      }),
    ).result,
  ).toBe("stale");
});

test("automatic view attaches automatic note only to the lower-ranked chosen alternative on start and to all options on non-start", async () => {
  const s = automaticExample({ action: "start", choice: 2, reason: "Alternativa más segura." });
  s.source.solutions = [
    { ...solution("a"), rank: 1, risk: "HIGH" },
    { ...solution("b", "a"), rank: 2, risk: "HIGH" },
  ];
  // Hold dispatch during preflight so Astra records { action: "start", choice: 2 } while solutions remain pending.
  let checks = 0;
  s.api.check = async () => ++checks <= 2;

  await s.loops.tick();
  expect(s.started).toEqual([]);

  // Now plan.action is "start" with plan.item pointing to the rank-2 option ("b"):
  // only "b" carries the automatic note, while rank-1 ("a") has automatic undefined.
  const after = s.loops.view().projects[0].solutions;
  expect(after.find((x) => x.id === "a")?.automatic).toBeUndefined();
  expect(after.find((x) => x.id === "b")?.automatic).toContain("Inicio automático");
  expect(after.find((x) => x.id === "b")?.automatic).toContain("Alternativa más segura.");

  // For non-start states ("ask" and "wait"), every option in the group carries the automatic note.
  const deferred = automaticExample({ action: "defer", choice: 0, reason: "Falta contexto." });
  deferred.source.solutions = [
    { ...solution("a"), rank: 1, risk: "HIGH" },
    { ...solution("b", "a"), rank: 2, risk: "HIGH" },
  ];
  await deferred.loops.tick();
  const asking = deferred.loops.view().projects[0].solutions;
  expect(asking.find((x) => x.id === "a")?.automatic).toContain("En evaluación");
  expect(asking.find((x) => x.id === "b")?.automatic).toContain("En evaluación");

  await deferred.loops.tick();
  const waiting = deferred.loops.view().projects[0].solutions;
  expect(waiting.find((x) => x.id === "a")?.automatic).toContain("En espera");
  expect(waiting.find((x) => x.id === "b")?.automatic).toContain("En espera");
});

test("Loops.view() attaches classified PR status metadata and retains stale or errored open PRs without archiveKey", async () => {
  const sha = (n: number) => String(n).padStart(40, "a");
  const history: Batch[] = [
    {
      id: "batch-ci",
      repo,
      base_sha: sha(0),
      items: [{ pr: 30, head_sha: sha(30), paths: ["src/a.ts"], lines: 10 }],
      attempt: 1,
      started: Date.now(),
      state: "checking",
      pr: 300,
      head: sha(30),
    },
    {
      id: "batch-review",
      repo,
      base_sha: sha(0),
      items: [{ pr: 40, head_sha: sha(40), paths: ["src/b.ts"], lines: 10 }],
      attempt: 1,
      started: Date.now(),
      state: "awaiting",
    },
  ];
  const { loops, source, db } = example(history);
  const insertPR = (num: number, extra: Record<string, unknown> = {}) =>
    db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      num,
      JSON.stringify({
        repo,
        num,
        sha: sha(num),
        base: "develop",
        state: "OPEN",
        draft: false,
        conflict: false,
        rejected: false,
        reviewed: false,
        updated: new Date().toISOString(),
        ...extra,
      }),
    ]);

  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  insertPR(10, { conflict: true });
  insertPR(20, { rejected: true, reviewDecision: "CHANGES_REQUESTED" });
  insertPR(30);
  insertPR(40);
  insertPR(50);
  insertPR(60, { state: "CLOSED" });

  source.solutions = [];
  source.tasks = [
    { ...task("conflict", "COMPLETED"), pr: 10 },
    { ...task("rejected", "COMPLETED"), pr: 20 },
    { ...task("ci", "COMPLETED"), pr: 30 },
    { ...task("review", "COMPLETED"), pr: 40 },
    { ...task("ready", "COMPLETED"), pr: 50 },
    { ...task("closed", "COMPLETED"), pr: 60 },
  ];
  await loops.tick();

  const freshTasks = loops.view().projects[0].tasks;
  expect(freshTasks[0]).toMatchObject({
    readyForReview: true,
    prStatus: { conflict: true, base: "develop" },
  });
  expect(freshTasks[0].prStatus?.stale).toBeUndefined();
  expect(freshTasks[1]).toMatchObject({
    readyForReview: true,
    prStatus: { rejected: true, base: "develop" },
  });
  expect(freshTasks[2]).toMatchObject({
    readyForReview: true,
    prStatus: { batchStage: "checking", base: "develop" },
  });
  expect(freshTasks[3]).toMatchObject({
    readyForReview: true,
    prStatus: { batchStage: "awaiting", base: "develop" },
  });
  expect(freshTasks[4]).toMatchObject({
    readyForReview: true,
    prStatus: { base: "develop" },
  });
  expect(freshTasks[5].readyForReview).toBeUndefined();
  expect(freshTasks[5].archiveKey).toBeDefined();

  // When GitHub sync reports an error, open PRs stay in readyForReview marked stale,
  // while closed PRs lose archiveKey until sync recovers.
  db.run("INSERT OR REPLACE INTO sync_status VALUES(?,?,?,?)", [
    repo,
    "error",
    new Date().toISOString(),
    "HTTP 503",
  ]);
  const erroredTasks = loops.view().projects[0].tasks;
  expect(erroredTasks[0].readyForReview).toBeTrue();
  expect(erroredTasks[0].prStatus?.stale).toBeTrue();
  expect(erroredTasks[0].archiveKey).toBeUndefined();
  expect(erroredTasks[4].readyForReview).toBeTrue();
  expect(erroredTasks[4].prStatus?.stale).toBeTrue();
  expect(erroredTasks[5].archiveKey).toBeUndefined();
});

test("Loops.capacity() uses idx_loop_orders_state_repo_workspace and matches snapshot() across all states", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const repos = [repo, "asaichi-coffee", "spoty-stats"];
  let failRepo = "";
  const paused = new Set<string>(["asaichi-coffee"]);
  const boards: Record<string, Board> = {
    [repo]: {
      workspace: "w1",
      goals: [
        { id: "g1", title: "Goal 1", health: 3 },
        { id: "g2", title: "Goal 2", health: 3, blocked: true },
        { id: "g3", title: "Goal 3", health: 3, progressTone: "error" },
      ],
      solutions: [],
      tasks: [
        task("active-board", "ACTIVE"),
        task("pending-board", "PENDING"),
        task("matched-accepted", "COMPLETED"),
        task("failed-board", "FAILED"),
      ],
    },
    "asaichi-coffee": {
      workspace: "w2",
      goals: [{ id: "g2", title: "Goal 2" }],
      solutions: [],
      tasks: [task("paused-active", "QUEUED")],
    },
    "spoty-stats": {
      workspace: "w3",
      goals: [{ id: "g3", title: "Goal 3" }],
      solutions: [],
      tasks: [task("err-active", "BLOCKED")],
    },
  };
  const loops = new Loops(
    db,
    repos,
    {
      read: async (r) => {
        if (r === failRepo) throw new Error("Stitch 500");
        return structuredClone(boards[r]);
      },
      check: async () => true,
      start: async () => task("started"),
    },
    (r) => paused.has(r),
    metrics,
    4,
    undefined,
    { repos: [repo], env: { OPENAI_API_KEY: "test-key" } },
  );

  // Sync spoty-stats first, then trigger an error on it while retaining its board.
  await loops.tick();
  failRepo = "spoty-stats";
  await loops.tick();

  // Seed active, pending, accepted (matched + unmatched), unknown, and historical orders.
  const insertOrder = (r: string, workspace: string, assessment: string, state: string) => {
    db.run("INSERT OR REPLACE INTO loop_orders VALUES(?,?,?,?,?,?)", [
      r,
      workspace,
      assessment,
      JSON.stringify(solution(assessment)),
      Date.now(),
      state,
    ]);
  };
  insertOrder(repo, "w1", "matched-accepted", "ACCEPTED"); // already in board.tasks -> not double-counted
  insertOrder(repo, "w1", "unmatched-accepted", "ACCEPTED"); // active +1
  insertOrder(repo, "w1", "unknown-order", "UNKNOWN"); // active +1
  insertOrder(repo, "w1", "pending-order-1", "PENDING"); // pending +1
  insertOrder(repo, "w1", "pending-order-2", "PENDING"); // pending +1
  insertOrder(repo, "w1", "seen-order", "SEEN");
  insertOrder(repo, "w1", "skipped-order", "SKIPPED");
  insertOrder(repo, "w1", "refused-order", "REFUSED");
  insertOrder(repo, "w1", "cancelled-order", "CANCELLED");
  insertOrder("spoty-stats", "w3", "err-pending", "PENDING"); // pending +1 (errored repo with retained board)
  insertOrder("asaichi-coffee", "w2", "paused-order", "PENDING"); // board never synced (paused) -> ignored

  const plan = db
    .query<{ detail: string }, []>(
      "EXPLAIN QUERY PLAN SELECT repo, workspace, assessment, state FROM loop_orders WHERE state IN ('PENDING', 'ACCEPTED', 'UNKNOWN')",
    )
    .all()
    .map((r) => r.detail)
    .join(" ");
  expect(plan).toContain("idx_loop_orders_state_repo_workspace");
  expect(plan).not.toContain("SCAN loop_orders");

  // Compare Loops.capacity() directly against full snapshot() computation.
  const full = (loops as any).snapshot();
  const expectedPending = full.projects.reduce(
    (n: number, p: any) => n + p.tasks.filter((t: any) => t.state === "PENDING").length,
    0,
  );
  const cap = loops.capacity();
  expect(cap).toEqual({
    limit: full.limit,
    revision: full.revision,
    automation: full.automation,
    credit: full.credit,
    stitchRetryAt: 0,
    active: full.active,
    pending: expectedPending,
    projects: {
      [repo]: {
        at: full.projects[0].at,
        failed: false,
        readOnly: false,
        goals: 3,
        optimal: 1,
        blocked: 1,
        errors: 1,
        active: 3,
        pending: 3,
      },
      "spoty-stats": {
        at: full.projects[2].at,
        failed: true,
        readOnly: false,
        goals: 1,
        optimal: 0,
        blocked: 0,
        errors: 0,
        active: 1,
        pending: 1,
      },
    },
  });
  const jobs = loops.activeTasks();
  expect(jobs).toHaveLength(cap.active);
  expect(jobs.map((j) => j.state).sort()).toEqual(["ACCEPTED", "ACTIVE", "BLOCKED", "UNKNOWN"]);
  expect(jobs.find((j) => j.repo === "spoty-stats")?.stale).toBeTrue();
  expect(jobs.find((j) => j.state === "ACCEPTED")?.title).toBe("Proposal unmatched-accepted");
  insertOrder("asaichi-coffee", "w2", "unseen", "ACCEPTED");
  insertOrder(repo, "other-workspace", "foreign", "UNKNOWN");
  const after = loops.activeTasks();
  expect(after).toHaveLength(cap.active + 1);
  expect(after.find((j) => j.repo === "asaichi-coffee")).toMatchObject({
    title: "Proposal unseen",
    paused: true,
    stale: true,
  });
  expect(cap.active).toBe(4); // active-board + unmatched-accepted + unknown-order + err-active
  expect(cap.pending).toBe(4); // pending-board + pending-order-1 + pending-order-2 + err-pending
});

test("Loops.view() memoizes by viewVersion(now) and invalidates on every state and time-threshold transition", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const baseTime = Date.now();
  metrics.recordSync(repo, "ok", new Date(baseTime - 60_000).toISOString());
  db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [
    repo,
    new Date(baseTime - 60_000).toISOString(),
  ]);

  let paused = false;
  let automationReady = true;
  const board: Board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop" }],
    solutions: [{ ...solution("a"), risk: "HIGH" }],
    tasks: [task("done", "COMPLETED")],
  };
  const loops = new Loops(
    db,
    [repo],
    {
      read: async () => structuredClone(board),
      check: async () => true,
      start: async () => task("a"),
    },
    () => paused,
    metrics,
    4,
    undefined,
    {
      repos: [repo],
      ready: () => automationReady,
      env: { OPENAI_API_KEY: "test-key" },
      request: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch,
    },
  );
  await loops.tick();
  const now = Date.now();

  let snapshotCalls = 0;
  const origSnapshot = (loops as any).snapshot.bind(loops);
  (loops as any).snapshot = (...args: any[]) => {
    snapshotCalls++;
    return origSnapshot(...args);
  };
  let planCalls = 0;
  const decisions = (loops as any).decisions;
  const origPlan = decisions.plan.bind(decisions);
  decisions.plan = (...args: any[]) => {
    planCalls++;
    return origPlan(...args);
  };

  // First view computes; second view with unchanged state returns cached instance without running snapshot/plan.
  const v1 = loops.view(true, now);
  expect(snapshotCalls).toBe(1);
  expect(planCalls).toBe(1);
  const v2 = loops.view(true, now);
  expect(v2).toBe(v1);
  expect(snapshotCalls).toBe(1);
  expect(planCalls).toBe(1);

  const expectInvalidates = (mutate: () => void, at = now) => {
    const prevKey = loops.viewVersion(at);
    const prevSnaps = snapshotCalls;
    mutate();
    expect(loops.viewVersion(at)).not.toBe(prevKey);
    loops.view(true, at);
    expect(snapshotCalls).toBe(prevSnaps + 1);
  };

  // 1. loop_orders mutation
  expectInvalidates(() => {
    db.run("INSERT INTO loop_orders VALUES(?,?,?,?,?,?)", [
      repo,
      "w",
      "other-ord",
      JSON.stringify(solution("other-ord")),
      now,
      "PENDING",
    ]);
  });

  // 2. loop_settings mutation
  expectInvalidates(() => {
    loops.saveLimit(7, loops.settings().revision);
  });

  // 3. loop_archive mutation
  expectInvalidates(() => {
    db.run("INSERT INTO loop_archive VALUES(?,?)", ["arch-key-1", now]);
  });

  // 4. loop_dismissals mutation
  expectInvalidates(() => {
    db.run(
      "INSERT INTO loop_dismissals(workspace,insight,repo,reason,created,state) VALUES(?,?,?,?,?,'SENT')",
      ["w", "ins-1", repo, "reason", now],
    );
  });

  // 5. loop_decisions mutation + 5-minute retry cooldown expiry
  const decisionCreated = now - 60_000;
  expectInvalidates(() => {
    db.run("INSERT INTO loop_decisions VALUES(?,?,?,?,?)", [
      "strong:test-key",
      repo,
      decisionCreated,
      "ev",
      JSON.stringify({ error: true, failure: "http_429" }),
    ]);
  });
  const keyInCooldown = loops.viewVersion(decisionCreated + 4 * 60_000);
  const keyAfterCooldown = loops.viewVersion(decisionCreated + 5 * 60_000 + 1);
  expect(keyAfterCooldown).not.toBe(keyInCooldown);

  // 6. syncRevision mutation
  expectInvalidates(() => {
    loops.syncRevision++;
  });

  // 7. pause state mutation
  expectInvalidates(() => {
    paused = true;
  });
  paused = false;

  // 8. automation readiness mutation
  expectInvalidates(() => {
    automationReady = false;
  });
  automationReady = true;

  // 9. githubSyncing transition
  let finishGithub!: () => void;
  loops.refreshGitHub = () =>
    new Promise<void>((resolve) => {
      finishGithub = resolve;
    });
  expectInvalidates(() => {
    loops.requestSync(now + 30_000);
  });
  finishGithub();
  await Bun.sleep(0);

  // 10. 15-minute recentSync boundary for Stitch and GitHub timestamps
  const freshKey = loops.viewVersion(now);
  const staleKey = loops.viewVersion(now + 15 * 60_000 + 1);
  expect(staleKey).not.toBe(freshKey);
  const snapsBeforeExpiry = snapshotCalls;
  const staleView = loops.view(true, now + 15 * 60_000 + 1);
  expect(snapshotCalls).toBe(snapsBeforeExpiry + 1);
  expect(staleView.projects[0].githubStale).toBeTrue();
});

test("loop_orders indexes satisfy unseen, created, and pending queries without temp B-trees", () => {
  const { db } = new Queue();
  new Loops(
    db,
    [repo],
    {
      read: async () => sample(),
      check: async () => true,
      start: async () => task("a"),
    },
    () => false,
  );

  const explain = (sql: string) =>
    db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((r) => r.detail)
      .join(" ");

  const unseenPlan = explain(
    "SELECT * FROM loop_orders WHERE repo='nihongo-renshuu' AND workspace='w' AND state != 'SEEN' ORDER BY created, rowid",
  );
  expect(unseenPlan).toContain("idx_loop_orders_unseen");
  expect(unseenPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  const createdPlan = explain("SELECT * FROM loop_orders ORDER BY created, rowid");
  expect(createdPlan).toContain("idx_loop_orders_created");
  expect(createdPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  const pendingPlan = explain(
    "SELECT * FROM loop_orders WHERE state='PENDING' AND repo='nihongo-renshuu' AND workspace='w'",
  );
  expect(pendingPlan).toContain("idx_loop_orders_state_repo_workspace");
  expect(pendingPlan).not.toContain("SCAN loop_orders");
  expect(pendingPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

test("Loops.sync() preserves SEEN receipts across absent reads so reappearing suggestions stay reserved, and retains expired orders", async () => {
  const { db } = new Queue();
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  let started = 0;

  let board: Board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop" }],
    solutions: [solution("sol-live", "ins-sol")],
    waiting: [],
    tasks: [task("seen-in-tasks", "COMPLETED")],
  };

  const loops = new Loops(
    db,
    [repo],
    {
      read: async () => structuredClone(board),
      check: async () => true,
      start: async () => {
        started++;
        return task("started");
      },
    },
    () => false,
  );

  const insertOrder = (
    assessment: string,
    state: string,
    created: number,
    insight = assessment,
    automatic?: string,
  ) => {
    const item = { ...solution(assessment, insight), ...(automatic ? { automatic } : {}) };
    db.run("INSERT OR REPLACE INTO loop_orders VALUES(?,?,?,?,?,?)", [
      repo,
      "w",
      assessment,
      JSON.stringify(item),
      created,
      state,
    ]);
  };

  // SEEN order whose task and suggestion are absent from the first board read.
  insertOrder("seen-absent", "SEEN", now - 40 * day, "ins-absent");
  // SEEN order referenced by a completed task with an automatic label.
  insertOrder("seen-in-tasks", "SEEN", now - 40 * day, "ins-task-gone", "Auto label");

  // Expired (>30 days) terminal orders absent from the board (must be preserved).
  insertOrder("old-skipped", "SKIPPED", now - 45 * day, "ins-old-1");
  insertOrder("old-cancelled", "CANCELLED", now - 45 * day, "ins-old-2");
  insertOrder("old-refused", "REFUSED", now - 45 * day, "ins-old-3");

  // Sync 1: seen-absent and all expired terminal orders are absent from the board.
  await loops.tick();

  const remainingAfterFirstSync = db
    .query<{ assessment: string; state: string }, []>(
      "SELECT assessment, state FROM loop_orders ORDER BY assessment",
    )
    .all();
  expect(remainingAfterFirstSync).toEqual([
    { assessment: "old-cancelled", state: "CANCELLED" },
    { assessment: "old-refused", state: "REFUSED" },
    { assessment: "old-skipped", state: "SKIPPED" },
    { assessment: "seen-absent", state: "SEEN" },
    { assessment: "seen-in-tasks", state: "SEEN" },
  ]);

  // Sync 2: the suggestion for seen-absent reappears (by assessment ID and by overlapping insight).
  board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop" }],
    solutions: [
      solution("sol-live", "ins-sol"),
      solution("seen-absent", "ins-new"),
      solution("sol-overlap-reappeared", "ins-absent"),
    ],
    waiting: [{ id: "ins-absent", title: "Reappeared waiting", goals: ["goal"], updated: 2 }],
    tasks: [task("seen-in-tasks", "COMPLETED")],
  };
  await loops.tick();

  const view = loops.view();
  const proj = view.projects[0];
  // The preserved SEEN receipt must still reserve both reappearing solutions and the waiting insight.
  expect(proj.solutions.map((s) => s.id)).toEqual(["sol-live"]);
  expect(proj.waiting).toEqual([]);
  expect(proj.tasks.find((t) => t.assessment === "seen-in-tasks")?.automatic).toBe("Auto label");

  // Attempting to manually start the reappeared suggestion must be rejected as stale.
  const startRes = loops.change(
    new URLSearchParams({
      action: "start",
      revision: String(view.revision),
      pick: "key-seen-absent",
      confirm: "1",
    }),
  );
  expect(startRes).toBe("stale");
  await loops.tick();
  expect(started).toBe(0);

  // All expired orders and SEEN receipts remain intact after subsequent syncs.
  const remainingAfterSecondSync = db
    .query<{ assessment: string; state: string }, []>(
      "SELECT assessment, state FROM loop_orders ORDER BY assessment",
    )
    .all();
  expect(remainingAfterSecondSync).toEqual(remainingAfterFirstSync);
});

test("Loops.snapshot() Set/Map lookups match reference linear scan across all order states", async () => {
  const { db } = new Queue();
  const board: Board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop" }],
    solutions: [
      solution("sol-free", "ins-free"),
      solution("sol-by-id", "ins-other"),
      solution("sol-by-ins", "ins-shared"),
      solution("sol-skipped-ok", "ins-skipped"),
      solution("sol-cancelled-ok", "ins-cancelled"),
      solution("sol-refused-ok", "ins-refused"),
    ],
    waiting: [
      { id: "ins-wait-free", title: "W1", goals: ["goal"], updated: 1 },
      { id: "ins-wait-reserved", title: "W2", goals: ["goal"], updated: 2 },
      { id: "ins-skipped", title: "W3", goals: ["goal"], updated: 3 },
    ],
    tasks: [task("acc-matched", "ACTIVE"), task("seen-auto", "COMPLETED")],
  };

  const loops = new Loops(
    db,
    [repo],
    {
      read: async () => structuredClone(board),
      check: async () => true,
      start: async () => task("x"),
    },
    () => false,
  );
  await loops.tick();

  const orders: Array<{
    assessment: string;
    state: string;
    created: number;
    item: Solution & { automatic?: string };
  }> = [
    { assessment: "pend-2", state: "PENDING", created: 200, item: solution("pend-2", "ins-p2") },
    { assessment: "pend-1", state: "PENDING", created: 100, item: solution("pend-1", "ins-p1") },
    {
      assessment: "unk-1",
      state: "UNKNOWN",
      created: 150,
      item: solution("unk-1", "ins-wait-reserved"),
    },
    {
      assessment: "acc-matched",
      state: "ACCEPTED",
      created: 120,
      item: { ...solution("acc-matched", "ins-am"), automatic: "Auto active" },
    },
    {
      assessment: "acc-unmatched",
      state: "ACCEPTED",
      created: 130,
      item: solution("acc-unmatched", "ins-shared"),
    },
    {
      assessment: "sol-by-id",
      state: "SEEN",
      created: 140,
      item: solution("sol-by-id", "ins-sbid"),
    },
    {
      assessment: "seen-auto",
      state: "SEEN",
      created: 145,
      item: { ...solution("seen-auto", "ins-sa"), automatic: "Auto done" },
    },
    {
      assessment: "ord-skip",
      state: "SKIPPED",
      created: 160,
      item: solution("ord-skip", "ins-skipped"),
    },
    {
      assessment: "ord-cancel",
      state: "CANCELLED",
      created: 170,
      item: solution("ord-cancel", "ins-cancelled"),
    },
    {
      assessment: "ord-refuse",
      state: "REFUSED",
      created: 180,
      item: solution("ord-refuse", "ins-refused"),
    },
  ];
  for (const o of orders) {
    db.run("INSERT OR REPLACE INTO loop_orders VALUES(?,?,?,?,?,?)", [
      repo,
      "w",
      o.assessment,
      JSON.stringify(o.item),
      o.created,
      o.state,
    ]);
  }

  const snap = loops[loopsInternal.snapshot]();
  const proj = snap.projects[0];

  // Solutions filtered by reserved assessment ID (sol-by-id) and reserved insight (ins-shared),
  // while SKIPPED/CANCELLED/REFUSED do not block solutions.
  expect(proj.solutions.map((s) => s.id)).toEqual([
    "sol-free",
    "sol-skipped-ok",
    "sol-cancelled-ok",
    "sol-refused-ok",
  ]);
  // Waiting filtered by reserved insight (ins-wait-reserved), not by SKIPPED (ins-skipped).
  expect(proj.waiting.map((w) => w.id)).toEqual(["ins-wait-free", "ins-skipped"]);
  // Pending ordered by created ascending.
  expect(snap.pending.map((o) => o.item.id)).toEqual(["pend-1", "pend-2"]);
  // Automatic labels attached to board tasks.
  expect(proj.tasks.find((t) => t.assessment === "acc-matched")?.automatic).toBe("Auto active");
  expect(proj.tasks.find((t) => t.assessment === "seen-auto")?.automatic).toBe("Auto done");
  // Matched ACCEPTED is not duplicated; unmatched ACCEPTED, UNKNOWN, PENDING, SKIPPED, CANCELLED, REFUSED appear.
  const localIds = proj.tasks.filter((t) => t.id.startsWith("key-")).map((t) => t.id);
  expect(localIds).toEqual([
    "key-pend-1",
    "key-acc-unmatched",
    "key-unk-1",
    "key-ord-skip",
    "key-ord-cancel",
    "key-ord-refuse",
    "key-pend-2",
  ]);
  // active: acc-matched (ACTIVE board task) + acc-unmatched (ACCEPTED) + unk-1 (UNKNOWN) = 3
  expect(snap.active).toBe(3);
});

test("Loops.runChange() skips snapshot() on settings/cancel, runs snapshot() outside BEGIN IMMEDIATE, and detects concurrent staleness", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loops-lock-"));
  const dbPath = join(dir, "queue.sqlite");
  const db1 = new Database(dbPath);
  const db2 = new Database(dbPath);
  try {
    db1.run("PRAGMA journal_mode=WAL");
    const metrics = new Metrics(db1);
    const now = Date.now();
    metrics.recordSync(repo, "ok", new Date(now).toISOString());
    db1.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date(now).toISOString()]);

    const board: Board = {
      workspace: "w",
      goals: [{ id: "goal", title: "Loop" }],
      solutions: [solution("a"), solution("b")],
      tasks: [task("done", "CANCELLED")],
    };
    const loops = new Loops(
      db1,
      [repo],
      {
        read: async () => structuredClone(board),
        check: async () => true,
        start: async () => task("a"),
      },
      () => false,
      metrics,
    );
    await loops.tick();

    let snapshotCalls = 0;
    let inTxDuringSnapshot: boolean[] = [];
    let onSnapshot: (() => void) | undefined;
    const origSnapshot = loops[loopsInternal.snapshot].bind(loops);
    loops[loopsInternal.snapshot] = (...args) => {
      snapshotCalls++;
      inTxDuringSnapshot.push(db1.inTransaction);
      const res = origSnapshot(...args);
      onSnapshot?.();
      return res;
    };

    // 1. settings skips snapshot() completely.
    snapshotCalls = 0;
    const saveRes = loops.change(
      new URLSearchParams({
        action: "settings",
        revision: "0",
        limit: "8",
        confirm: "settings",
      }),
    );
    expect(saveRes).toBe("saved");
    expect(snapshotCalls).toBe(0);
    expect(loops.settings()).toMatchObject({ limit: 8, revision: 1 });

    // 2. start runs snapshot() outside BEGIN IMMEDIATE.
    snapshotCalls = 0;
    inTxDuringSnapshot = [];
    const startRes = loops.change(
      new URLSearchParams({
        action: "start",
        revision: "1",
        pick: "key-a",
        confirm: "1",
      }),
    );
    expect(startRes).toBe("queued");
    expect(snapshotCalls).toBe(1);
    expect(inTxDuringSnapshot).toEqual([false]);

    // 3. cancel skips snapshot() completely and cancels the PENDING order.
    snapshotCalls = 0;
    const cancelRes = loops.change(
      new URLSearchParams({
        action: "cancel",
        revision: "1",
        confirm: "key-a",
      }),
    );
    expect(cancelRes).toBe("cancelled");
    expect(snapshotCalls).toBe(0);
    expect(
      db1
        .query<{ state: string }, [string]>("SELECT state FROM loop_orders WHERE assessment=?")
        .get("a")?.state,
    ).toBe("CANCELLED");

    // 4. archive runs snapshot() outside BEGIN IMMEDIATE.
    const archiveKey = loops.view().projects[0].tasks.find((t) => t.id === "t-done")!.archiveKey!;
    snapshotCalls = 0;
    inTxDuringSnapshot = [];
    const archRes = loops.change(
      new URLSearchParams({
        action: "archive",
        revision: "1",
        pick: archiveKey,
        confirm: "archive:1",
      }),
    );
    expect(archRes).toBe("archived");
    expect(snapshotCalls).toBe(1);
    expect(inTxDuringSnapshot).toEqual([false]);

    // 5. Concurrent write from a second SQLite connection (PRAGMA data_version) triggers "stale".
    onSnapshot = () => {
      db2.run("INSERT OR REPLACE INTO loop_orders VALUES(?,?,?,?,?,?)", [
        repo,
        "w",
        "concurrent",
        JSON.stringify(solution("concurrent")),
        Date.now(),
        "SEEN",
      ]);
    };
    const staleByDataVersion = loops.change(
      new URLSearchParams({
        action: "start",
        revision: "1",
        pick: "key-b",
        confirm: "1",
      }),
    );
    onSnapshot = undefined;
    expect(staleByDataVersion).toBe("stale");
    expect(
      db1
        .query<{ state: string }, [string]>("SELECT state FROM loop_orders WHERE assessment=?")
        .get("b"),
    ).toBeNull();

    // 6. Concurrent settings().revision bump between snapshot() and BEGIN IMMEDIATE triggers "stale".
    onSnapshot = () => {
      db2.run("UPDATE loop_settings SET data=? WHERE id=1", [
        JSON.stringify({ limit: 9, revision: 2 }),
      ]);
    };
    const staleByRevision = loops.change(
      new URLSearchParams({
        action: "start",
        revision: "1",
        pick: "key-b",
        confirm: "1",
      }),
    );
    onSnapshot = undefined;
    expect(staleByRevision).toBe("stale");
    expect(
      db1
        .query<{ state: string }, [string]>("SELECT state FROM loop_orders WHERE assessment=?")
        .get("b"),
    ).toBeNull();
  } finally {
    db2.close();
    db1.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Loops.snapshot() and Loops.sync() stay indexed and preserve all 3,000 historical orders", async () => {
  const { db } = new Queue();
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const board: Board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop" }],
    solutions: Array.from({ length: 40 }, (_, i) => solution(`sol-${i}`, `ins-sol-${i}`)),
    waiting: Array.from({ length: 40 }, (_, i) => ({
      id: `ins-wait-${i}`,
      title: `W ${i}`,
      goals: ["goal"],
      updated: 1,
    })),
    tasks: Array.from({ length: 40 }, (_, i) => task(`live-task-${i}`, "COMPLETED")),
  };
  const loops = new Loops(
    db,
    [repo],
    {
      read: async () => structuredClone(board),
      check: async () => true,
      start: async () => task("x"),
    },
    () => false,
  );
  await loops.tick();

  // Seed 3,000 historical orders (2,500 stale SEEN + 460 expired terminal + 40 live SEEN).
  db.transaction(() => {
    const stmt = db.query("INSERT OR REPLACE INTO loop_orders VALUES(?,?,?,?,?,?)");
    for (let i = 0; i < 2500; i++) {
      stmt.run(
        repo,
        "w",
        `stale-seen-${i}`,
        JSON.stringify(solution(`stale-seen-${i}`, `ins-stale-${i}`)),
        now - (60 + (i % 30)) * day,
        "SEEN",
      );
    }
    for (let i = 0; i < 460; i++) {
      const state = i % 3 === 0 ? "SKIPPED" : i % 3 === 1 ? "CANCELLED" : "REFUSED";
      stmt.run(
        repo,
        "w",
        `expired-${i}`,
        JSON.stringify(solution(`expired-${i}`, `ins-exp-${i}`)),
        now - 45 * day,
        state,
      );
    }
    for (let i = 0; i < 40; i++) {
      stmt.run(
        repo,
        "w",
        `live-task-${i}`,
        JSON.stringify({ ...solution(`live-task-${i}`, `ins-live-${i}`), automatic: "Auto" }),
        now - i * 1000,
        "SEEN",
      );
    }
  })();

  let allOrdersCalls = 0;
  const origAllOrders = loops[loopsInternal.allOrders].bind(loops);
  loops[loopsInternal.allOrders] = (...args) => {
    allOrdersCalls++;
    return origAllOrders(...args);
  };

  const unseenRowCounts: number[] = [];
  const origUnseenOrders = loops[loopsInternal.unseenOrders].bind(loops);
  loops[loopsInternal.unseenOrders] = (...args) => {
    const rows = origUnseenOrders(...args);
    unseenRowCounts.push(rows.length);
    return rows;
  };

  // With 3,000 historical orders present, SQLite still uses the targeted indexes without temp B-trees.
  const explain = (sql: string) =>
    db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((r) => r.detail)
      .join(" ");
  const createdPlan = explain("SELECT * FROM loop_orders ORDER BY created, rowid");
  expect(createdPlan).toContain("idx_loop_orders_created");
  expect(createdPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  const unseenPlan = explain(
    "SELECT * FROM loop_orders WHERE repo='nihongo-renshuu' AND workspace='w' AND state != 'SEEN' ORDER BY created, rowid",
  );
  expect(unseenPlan).toContain("idx_loop_orders_unseen");
  expect(unseenPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  // With all 3,000 rows retained, snapshot() reads loop_orders once via idx_loop_orders_created
  // and computes filtered views and automatic labels in a single pass.
  const snapBefore = loops[loopsInternal.snapshot]();
  expect(allOrdersCalls).toBe(1);
  expect(snapBefore.projects[0].solutions).toHaveLength(40);
  expect(snapBefore.projects[0].waiting).toHaveLength(40);
  expect(snapBefore.projects[0].tasks).toHaveLength(500);
  expect(
    snapBefore.projects[0].tasks.filter((t) => t.id.startsWith("t-") && t.automatic === "Auto"),
  ).toHaveLength(40);
  expect(snapBefore.pending).toHaveLength(0);
  expect(snapBefore.active).toBe(0);

  // Sync scans only the 460 non-SEEN rows (skipping all 2,540 SEEN rows), performs zero writes in
  // steady state, and preserves all 3,000 rows without deleting SEEN or expired terminal orders.
  const changesBeforeSync = db
    .query<{ changes: number }, []>("SELECT total_changes() AS changes")
    .get()!.changes;
  await loops[loopsInternal.sync](repo);
  const changesAfterSync = db
    .query<{ changes: number }, []>("SELECT total_changes() AS changes")
    .get()!.changes;
  expect(unseenRowCounts).toEqual([460]);
  expect(changesAfterSync).toBe(changesBeforeSync);
  const remaining = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM loop_orders").get()!.c;
  expect(remaining).toBe(3000);

  // Steady-state snapshot() after sync() remains single-query and produces identical counts.
  allOrdersCalls = 0;
  const snapAfter = loops[loopsInternal.snapshot]();
  expect(allOrdersCalls).toBe(1);
  expect(snapAfter.projects[0].solutions).toHaveLength(40);
  expect(snapAfter.projects[0].waiting).toHaveLength(40);
  expect(snapAfter.projects[0].tasks).toHaveLength(500);
  expect(snapAfter.pending).toHaveLength(0);
  expect(snapAfter.active).toBe(0);
});

test("a stale Stitch alternative prevents a paid consultation, including escalation", async () => {
  const s = automaticExample({ action: "defer", choice: 0, reason: "Duda." });
  s.source.solutions = ["a", "b"].map((id) => ({ ...solution(id, "a"), risk: "HIGH" }));
  s.api.check = async (_r, _b, option) => option.id !== "b";
  await s.loops.tick();
  expect(s.requests).toHaveLength(0);
  s.api.check = async () => true;
  await s.loops.tick();
  expect(s.requests).toHaveLength(1);
  s.api.check = async () => false;
  await s.restart().tick();
  expect(s.requests).toHaveLength(1);
});

test("a Stitch 429 is retried after a durable cooldown with fresh policy and no repeated opinion", async () => {
  const s = automaticExample();
  s.source.solutions[0].risk = "HIGH";
  const send = s.api.start;
  const read = s.api.read;
  let attempts = 0;
  let readsAfterCooldown = 0;
  s.api.start = async (...args) => {
    if (++attempts === 1) throw new Refused("Stitch 429", 429);
    return send(...args);
  };
  await s.loops.tick();
  expect(attempts).toBe(1);
  expect(s.loops.view().projects[0].solutions[0].automatic).toContain("Stitch limitó");
  s.api.read = async (...args) => {
    readsAfterCooldown++;
    return read(...args);
  };
  const next = s.restart();
  await next.tick();
  expect(attempts).toBe(1);
  expect(readsAfterCooldown).toBe(0);
  expect(next.view().stitchRetryAt).toBeGreaterThan(Date.now());
  s.db.run("UPDATE loop_backoff SET until=0");
  s.pause();
  await next.tick();
  expect(attempts).toBe(1);
  s.pause(false);
  await next.tick();
  await next.tick();
  expect(s.started).toEqual(["a"]);
  expect(s.requests).toHaveLength(1);
});

test("automatic pickup rotates across busy projects in a cycle and after restart", async () => {
  const { db } = new Queue();
  const repos = ["first", "second", "third"];
  const starts: string[] = [];
  const metrics = new Metrics(db);
  for (const r of repos) db.run("INSERT INTO fetched VALUES(?,?)", [r, new Date().toISOString()]);
  let finished = false;
  const boot = () =>
    new Loops(
      db,
      repos,
      {
        read: async (r) => ({
          ...sample(),
          workspace: r,
          solutions: ["1", "2", "3"].map((n) => solution(r + n)),
          tasks: finished
            ? starts.filter((id) => id.startsWith(r)).map((id) => task(id, "COMPLETED"))
            : [],
        }),
        check: async () => true,
        start: async (_r, _b, s) => {
          starts.push(s.id);
          return task(s.id);
        },
      },
      () => false,
      metrics,
      4,
      undefined,
      { ...automaticExample().config, env: { OPENAI_API_KEY: "test" }, repos },
    );
  const loops = boot();
  loops.saveLimit(2, 0);
  await loops.tick();
  await loops.tick();
  expect(starts).toEqual(["first1", "second1"]);
  finished = true;
  await boot().tick();
  await boot().tick();
  expect(starts).toEqual(["first1", "second1", "third1", "first2"]);
});

test("three slow Loop scans leave three PC turns free beside one running CI", async () => {
  const { db } = new Worker(new Queue()).q;
  const repos = ["one", "two", "three"];
  const metrics = new Metrics(db);
  for (const r of [...repos, "ci", "fifth"]) {
    registeredProject(db, r, r);
    db.run("INSERT INTO fetched VALUES(?,?)", [r, new Date().toISOString()]);
  }
  db.run("UPDATE project_registry SET ci_at=?,ci_pr=9 WHERE repo='ci'", [Date.now()]);
  const google = new StitchLoops(
    "test",
    (r) => r,
    () => false,
  );
  google.read = async (workspace) => ({
    workspace,
    tasks: [{ ...task(workspace, "COMPLETED"), pr: 1 }],
    goals: [],
    solutions: [],
  });
  const loops = new Loops(db, repos, google, () => false, metrics, 4, undefined, {
    repos,
    cycle: { google, writer: () => true },
  });
  loops.turns.planner = { db, limit: () => 4 };
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const advance = spyOn(LoopCycle.prototype, "advance").mockImplementation(async () => {
    if (advance.mock.calls.length === 3) started.resolve();
    await finish.promise;
  });
  const tick = loops.tick();
  try {
    await Promise.race([started.promise, tick]);
    expect(advance).toHaveBeenCalledTimes(3);
    expect(projectUsage(db).reserved).toEqual([]);
    for (const r of repos) {
      expect(loops.turns.claim(r, "batch")).toBeUndefined();
      expect(pcReviewBlocked(db, r, 1)).toBeFalse();
      db.run("UPDATE project_registry SET ci_at=?,ci_pr=1 WHERE repo=?", [Date.now(), r]);
    }
    expect(
      projectUsage(db)
        .active.map((p) => p.repo)
        .sort(),
    ).toEqual([...repos, "ci"].sort());
    expect(pcReviewBlocked(db, "fifth", 1)).toBeTrue();
  } finally {
    finish.resolve();
    await tick;
    advance.mockRestore();
  }
});

test("independent Loop checks fill the configured project capacity", async () => {
  for (const capacity of [4, 2]) {
    const { db } = new Queue();
    const repos = ["one", "two", "three", "four", "five"];
    const metrics = new Metrics(db);
    for (const r of repos) db.run("INSERT INTO fetched VALUES(?,?)", [r, new Date().toISOString()]);
    const google = new StitchLoops(
      "test",
      (r) => r,
      () => false,
    );
    google.read = async (workspace) => ({ workspace, tasks: [], goals: [], solutions: [] });
    const loops = new Loops(db, repos, google, () => false, metrics, 4, undefined, {
      repos,
      cycle: { google, writer: (r) => repos.includes(r) },
    });
    loops.parallelProjects = () => capacity;
    let busy = 0;
    let peak = 0;
    const advance = spyOn(LoopCycle.prototype, "advance").mockImplementation(async () => {
      peak = Math.max(peak, ++busy);
      await Bun.sleep(0);
      busy--;
    });
    try {
      await loops.tick();
      expect(peak).toBe(capacity);
      expect(advance).toHaveBeenCalledTimes(repos.length);
    } finally {
      advance.mockRestore();
    }
  }
});

test("Loop reviews rotate across restarts when a direct claim follows a full subscription queue", async () => {
  const { db } = new Queue();
  const repos = ["one", "two", "three", "four", "five", "direct"];
  const metrics = new Metrics(db);
  for (const r of repos) db.run("INSERT INTO fetched VALUES(?,?)", [r, new Date().toISOString()]);
  const google = new StitchLoops(
    "test",
    (r) => r,
    () => false,
  );
  google.read = async (workspace) => ({ workspace, tasks: [], goals: [], solutions: [] });
  let paused = "";
  const boot = () =>
    new Loops(db, repos, google, (r) => r === paused, metrics, 4, undefined, {
      repos,
      cycle: { google, writer: undefined },
    });
  const starts: string[] = [];
  const claimed: string[] = [];
  const advance = spyOn(LoopCycle.prototype, "advance").mockImplementation(
    async ({ repo, claimReview }) => {
      starts.push(repo);
      const subscription = repo !== "direct";
      for (let i = 0; i < (subscription ? 4 : 1); i++)
        if (claimReview(subscription)) claimed.push(repo);
    },
  );
  try {
    for (const first of repos) {
      starts.length = 0;
      claimed.length = 0;
      await boot().tick();
      expect(starts[0]).toBe(first);
      expect(claimed).toHaveLength(13);
      expect(claimed).toContain("direct");
      expect(claimed).toContain(first);
      expect(starts).not.toContain(paused);
      // Pausing the previous starting project must not reset the rotation.
      if (first === "two") paused = first;
    }
  } finally {
    advance.mockRestore();
  }
});

test("an explicit Astra 429 can use a configured independent provider on the next authorized selection", async () => {
  const s = automaticExample();
  const calls: string[] = [];
  s.config.env!.ANTHROPIC_API_KEY = "test";
  s.config.request = (async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url.includes("openai")) return new Response("", { status: 429 });
    const body = JSON.parse(String(init.body));
    return Response.json({
      model: body.model,
      role: "assistant",
      stop_reason: "end_turn",
      content: [
        { type: "text", text: JSON.stringify({ action: "start", choice: 1, reason: "Es útil." }) },
      ],
    });
  }) as typeof fetch;
  s.loops.saveLimit(2, 0, 1);
  await s.loops.tick();
  await s.restart().tick();
  expect(calls).toHaveLength(1);
  s.loops.saveLimit(2, 1, 2);
  await s.restart().tick();
  expect(calls).toEqual([
    "https://api.openai.com/v1/responses",
    "https://api.anthropic.com/v1/messages",
  ]);
  expect(s.started).toEqual(["a"]);
  expect(s.loops.capacity().credit).toMatchObject({ used: 2, limit: 2, remaining: 0, errors: 1 });
});

test("a selection HTTP 429 cools down across restart, then rechecks and counts both attempts", async () => {
  const s = automaticExample();
  const send = s.config.request;
  s.config.request = (async (_url: string) => new Response("", { status: 429 })) as typeof fetch;
  await s.loops.tick();
  s.config.request = send;
  const next = s.restart();
  await next.tick();
  expect(next.capacity().credit).toMatchObject({ used: 1, errors: 1 });
  expect(s.requests).toHaveLength(0);
  s.db.run("UPDATE loop_decisions SET created=0");
  s.db.run("UPDATE loop_provider_cooldown SET until=0");
  await next.tick();
  expect(s.started).toEqual(["a"]);
  expect(next.capacity().credit).toMatchObject({ used: 2, remaining: 46, errors: 1 });
});

test("read-only projects match PRs against their workspace baseBranch and keep backward-compatible suggest verdict when clean", async () => {
  const { loops, source, db } = example();
  source.readOnly = true;
  source.baseBranch = "main";
  source.solutions = [
    { ...solution("open-main"), title: "Optimizar carga inicial" },
    { ...solution("closed-main"), title: "Ajustar contraste de botones" },
    { ...solution("high-risk"), title: "Reescribir capa de datos", risk: "HIGH" },
    { ...solution("clean"), title: "Mejorar texto de ayuda" },
  ];
  const nowIso = new Date().toISOString();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, nowIso]);
  const insertPR = (num: number, title: string, state: string, base: string) =>
    db.run("INSERT INTO metrics VALUES(?,?,?)", [
      repo,
      num,
      JSON.stringify({
        repo,
        num,
        sha: "sha-" + num,
        title,
        updated: nowIso,
        state,
        base,
        reviewed: false,
        modified: false,
        rejected: false,
        conflict: false,
      }),
    ]);
  insertPR(48, "Optimizar carga inicial", "OPEN", "main");
  insertPR(49, "Ajustar contraste de botones", "CLOSED", "main");
  insertPR(50, "Mejorar texto de ayuda", "OPEN", "develop");

  await loops.tick();
  const project = loops.view().projects[0];
  expect(project.readOnly).toBeTrue();
  expect(project.baseBranch).toBe("main");
  const allowedVerdicts = new Set(["suggest", "review", "reject", "stale"]);
  for (const item of project.solutions) {
    expect(allowedVerdicts.has(item.advice.verdict)).toBeTrue();
  }
  const byId = new Map(project.solutions.map((s) => [s.id, s.advice]));
  expect(byId.get("open-main")).toMatchObject({ verdict: "reject", pr: 48 });
  expect(byId.get("closed-main")).toMatchObject({ verdict: "review", pr: 49 });
  expect(byId.get("high-risk")).toMatchObject({ verdict: "review" });
  expect(byId.get("clean")?.verdict).toBe("suggest");
  expect(byId.get("clean")?.reason).toContain("main");
  expect(byId.get("clean")?.reason).toContain("develop");
});

test("advisorFor only emits pre-existing API verdicts across read-only and writable states", () => {
  const allowedVerdicts = new Set(["suggest", "review", "reject", "stale"]);
  const now = Date.now();
  const baseSolution = solution("clean");
  const cases = [
    advisorFor(
      { paused: true, ready: true, at: now, tasks: [], readOnly: true },
      [],
      now,
    )(baseSolution),
    advisorFor(
      { paused: false, ready: false, at: 0, tasks: [], readOnly: true },
      [],
      now,
    )(baseSolution),
    advisorFor(
      { paused: false, ready: true, at: now, tasks: [], readOnly: true },
      undefined,
      now,
    )(baseSolution),
    advisorFor({ paused: false, ready: true, at: now, tasks: [] }, [], now)(baseSolution),
    advisorFor(
      { paused: false, ready: true, at: now, tasks: [], readOnly: true, baseBranch: "main" },
      [],
      now,
    )(baseSolution),
    advisorFor(
      { paused: false, ready: true, at: now, tasks: [], readOnly: true },
      [],
      now,
    )(baseSolution),
    advisorFor(
      { paused: false, ready: true, at: now, tasks: [], readOnly: true, baseBranch: "main" },
      [],
      now,
    )({ ...baseSolution, risk: "HIGH" }),
    advisorFor(
      { paused: false, ready: true, at: now, tasks: [], readOnly: true, baseBranch: "main" },
      [],
      now,
    )({ ...baseSolution, risk: "" }),
  ];
  for (const advice of cases) {
    expect(allowedVerdicts.has(advice.verdict)).toBeTrue();
  }
  expect(cases[4].verdict).toBe("suggest");
  expect(cases[4].reason).toContain("main");
  expect(cases[5].verdict).toBe("suggest");
  expect(cases[5].reason).toContain("develop");
});

test("removing an app mid-sync does not skip subsequent repositories in the same cycle", async () => {
  const { db } = new Queue();
  const repos = ["alpha", "beta", "gamma"];
  const synced: string[] = [];
  let loops!: Loops;
  const api: LoopAPI = {
    read: async (r) => {
      synced.push(r);
      if (r === "alpha") {
        repos.splice(repos.indexOf("alpha"), 1);
        loops.forgetRepo("alpha");
      }
      return { ...sample(), workspace: r, solutions: [solution(r + "-1")] };
    },
    check: async () => true,
    start: async (_r, _b, s) => task(s.id),
  };
  loops = new Loops(db, repos, api, () => false, new Metrics(db), 1);
  await loops.tick();

  expect(synced).toEqual(["alpha", "beta", "gamma"]);
  expect(loops.view().projects.map((p) => p.repo)).toEqual(["beta", "gamma"]);
  expect(loops.view().projects.every((p) => p.ready)).toBe(true);
});

test("late Loop acceptance keeps the receipt without occupying the replacement workspace", async () => {
  for (const reimportFirst of [true, false]) {
    const { loops, db, api } = example();
    const apps = registeredProject(db, repo);
    const gate = new WorkerRollout(db, () => loops.busy);
    const sha = "a".repeat(40);
    gate.command(["stage", sha, "b".repeat(40), "1"]);
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<LoopTask>();
    api.start = async () => {
      sent.resolve();
      return reply.promise;
    };
    await loops.tick();
    expect(loops.change(requestPicks("key-a"))).toBe("queued");
    const tick = loops.tick();
    await sent.promise;
    expect(apps.removeSelected([repo], () => true)).toBe("removed");
    loops.forgetRepo(repo);
    if (reimportFirst) registeredProject(db, repo, "other");
    reply.resolve(task("a"));
    await tick;
    if (!reimportFirst) registeredProject(db, repo, "other");
    expect(db.query("SELECT workspace,state FROM loop_orders").all()).toEqual([
      { workspace: "w", state: "ACCEPTED" },
    ]);
    expect(db.query("SELECT tasks,last_turn FROM project_registry").get()).toEqual({
      tasks: 0,
      last_turn: 0,
    });
    expect(gate.command(["lock", sha, "c".repeat(32)])).toBe("locked");
  }
});

test("removing and reimporting an app while api.read is pending discards the obsolete sync result and error", async () => {
  // Case 1: Pre-removal read resolves after removal + reimport -> stale board is discarded.
  const { db } = new Queue();
  const repos = ["alpha"];
  let readCalls = 0;
  let releaseOldRead!: () => void;
  const oldReadPending = new Promise<void>((resolve) => {
    releaseOldRead = resolve;
  });
  let oldReadStarted!: () => void;
  const oldReadReady = new Promise<void>((resolve) => {
    oldReadStarted = resolve;
  });

  const loops = new Loops(
    db,
    repos,
    {
      read: async () => {
        readCalls++;
        if (readCalls === 1) {
          oldReadStarted();
          await oldReadPending;
          return { ...sample(), workspace: "ws-old", solutions: [solution("old-1")] };
        }
        return { ...sample(), workspace: "ws-new", solutions: [solution("new-1")] };
      },
      check: async () => true,
      start: async (_r, _b, s) => task(s.id),
    },
    () => false,
    new Metrics(db),
  );

  const firstTick = loops.tick();
  await oldReadReady;

  repos.splice(repos.indexOf("alpha"), 1);
  loops.forgetRepo("alpha");
  repos.push("alpha");
  const revisionAfterForget = loops.syncRevision;

  releaseOldRead();
  await firstTick;

  expect(loops.syncRevision).toBe(revisionAfterForget);
  const afterStaleRead = loops.view().projects.find((p) => p.repo === "alpha");
  expect(afterStaleRead).toMatchObject({
    repo: "alpha",
    ready: false,
    error: undefined,
    at: 0,
    solutions: [],
    tasks: [],
  });

  // Subsequent sync reads the new registration cleanly.
  await loops.tick();
  const afterNewRead = loops.view().projects.find((p) => p.repo === "alpha");
  expect(afterNewRead?.ready).toBe(true);
  expect(afterNewRead?.solutions.map((s) => s.key)).toEqual(["key-new-1"]);

  // Case 2: Pre-removal read rejects after removal + reimport -> previous board and error are NOT restored.
  const db2 = new Queue().db;
  const repos2 = ["alpha"];
  let readCalls2 = 0;
  let releaseFailingRead!: () => void;
  const failingReadPending = new Promise<void>((resolve) => {
    releaseFailingRead = resolve;
  });
  let failingReadStarted!: () => void;
  const failingReadReady = new Promise<void>((resolve) => {
    failingReadStarted = resolve;
  });

  const loops2 = new Loops(
    db2,
    repos2,
    {
      read: async () => {
        readCalls2++;
        if (readCalls2 === 1) {
          return { ...sample(), workspace: "ws-old", solutions: [solution("old-1")] };
        }
        if (readCalls2 === 2) {
          failingReadStarted();
          await failingReadPending;
          throw new Error("Stitch 500");
        }
        return { ...sample(), workspace: "ws-new", solutions: [solution("new-1")] };
      },
      check: async () => true,
      start: async (_r, _b, s) => task(s.id),
    },
    () => false,
    new Metrics(db2),
  );

  await loops2.tick();
  expect(loops2.view().projects[0]?.solutions.map((s) => s.key)).toEqual(["key-old-1"]);

  const failingTick = loops2.tick();
  await failingReadReady;

  repos2.splice(repos2.indexOf("alpha"), 1);
  loops2.forgetRepo("alpha");
  repos2.push("alpha");
  const revisionAfterForget2 = loops2.syncRevision;

  releaseFailingRead();
  await failingTick;

  expect(loops2.syncRevision).toBe(revisionAfterForget2);
  const afterStaleError = loops2.view().projects.find((p) => p.repo === "alpha");
  expect(afterStaleError).toMatchObject({
    repo: "alpha",
    ready: false,
    error: undefined,
    at: 0,
    solutions: [],
    tasks: [],
  });

  await loops2.tick();
  const afterRecovery = loops2.view().projects.find((p) => p.repo === "alpha");
  expect(afterRecovery?.ready).toBe(true);
  expect(afterRecovery?.solutions.map((s) => s.key)).toEqual(["key-new-1"]);
});

test("removing an app while a pending order check is in flight prevents submission and still processes other repos", async () => {
  const { db } = new Queue();
  const repos = ["alpha", "beta"];
  const started: string[] = [];
  const checked: string[] = [];
  let removeDuringCheck = false;
  let loops!: Loops;
  const api: LoopAPI = {
    read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r + "-1")] }),
    check: async (r) => {
      checked.push(r);
      if (r === "alpha" && removeDuringCheck) {
        repos.splice(repos.indexOf("alpha"), 1);
        loops.forgetRepo("alpha");
      }
      return true;
    },
    start: async (r, _b, s) => {
      started.push(`${r}:${s.id}`);
      return task(s.id);
    },
  };
  loops = new Loops(db, repos, api, () => false, new Metrics(db));
  await loops.tick();
  expect(loops.change(requestPicks("key-alpha-1", "key-beta-1"))).toBe("queued");

  removeDuringCheck = true;
  await loops.tick();

  expect(checked).toEqual(["alpha", "beta"]);
  expect(started).toEqual(["beta:beta-1"]);
  expect(loops.view().projects.map((p) => p.repo)).toEqual(["beta"]);

  // Also verify error path when api.check rejects after the repo was removed mid-flight.
  const db2 = new Queue().db;
  const repos2 = ["alpha", "beta"];
  const started2: string[] = [];
  let remove2 = false;
  let loops2!: Loops;
  loops2 = new Loops(
    db2,
    repos2,
    {
      read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r + "-1")] }),
      check: async (r) => {
        if (r === "alpha" && remove2) {
          repos2.splice(repos2.indexOf("alpha"), 1);
          loops2.forgetRepo("alpha");
          throw new Error("check failed");
        }
        return true;
      },
      start: async (r, _b, s) => {
        started2.push(`${r}:${s.id}`);
        return task(s.id);
      },
    },
    () => false,
    new Metrics(db2),
  );
  await loops2.tick();
  expect(loops2.change(requestPicks("key-alpha-1", "key-beta-1"))).toBe("queued");
  remove2 = true;
  await loops2.tick();
  expect(started2).toEqual(["beta:beta-1"]);
});

test("removing an app with a pending review stops Stitch/GitHub actions for it and still processes other projects", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const repos = ["alpha", "beta"];
  const now = new Date().toISOString();
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  for (const r of repos) {
    db.run("INSERT INTO fetched VALUES(?,?)", [r, now]);
    db.run("INSERT INTO metrics VALUES(?,?,?)", [
      r,
      8,
      JSON.stringify({
        repo: r,
        num: 8,
        title: "Task " + r,
        state: "OPEN",
        base: "develop",
        sha: head,
        scope: { status: "ok" },
        updated: now,
      }),
    ]);
  }

  const events: string[] = [];
  let releaseAlphaReview!: () => void;
  const alphaReviewPending = new Promise<void>((resolve) => {
    releaseAlphaReview = resolve;
  });
  let alphaEntered!: () => void;
  const alphaReady = new Promise<void>((resolve) => {
    alphaEntered = resolve;
  });

  const makeBoard = (r: string): Board => ({
    workspace: "ws-" + r,
    goals: [{ id: "goal", title: "Loop", updated: "1" }],
    solutions: [],
    activeInsights: [{ id: "ins-" + r, title: "Insight " + r, goals: ["goal"], updated: 1 }],
    etags: new Map([["ins-" + r, "etag-1"]]),
    tasks: [
      {
        id: "task-" + r,
        assessment: "ass-" + r,
        goals: ["goal"],
        insights: ["ins-" + r],
        title: "Task " + r,
        state: "COMPLETED",
        updated: 10,
        pr: 8,
      },
    ],
  });

  const google = {
    read: async (r: string) => makeBoard(r),
    check: async () => true,
    start: async (r: string, _b: Board, s: Solution) => {
      events.push(`start:${r}:${s.id}`);
      return task(s.id);
    },
    readGoal: async () => ({ id: "goal", title: "Loop", updated: "1" }),
    readTask: async (r: string) => {
      events.push(`readTask:${r}`);
      if (r === "alpha") {
        alphaEntered();
        await alphaReviewPending;
      }
      return makeBoard(r).tasks[0];
    },
    workspaceBranch: async () => "develop",
    generation: async () => undefined,
    generate: async (r: string) => {
      events.push(`generate:${r}`);
      return "1";
    },
    assess: async (r: string) => {
      events.push(`assess:${r}`);
    },
    insight: async (r: string) => {
      events.push(`insight:${r}`);
      return { state: "ACTIVE", etag: "etag-1" };
    },
    resolve: async (r: string) => {
      events.push(`resolve:${r}`);
    },
    dismiss: async (r: string) => {
      events.push(`dismiss:${r}`);
    },
    archiveTask: async (r: string) => {
      events.push(`archive:${r}`);
    },
    message: async (r: string) => {
      events.push(`message:${r}`);
      return "msg";
    },
  };

  const client =
    (r: string) =>
    async (path: string, method = "GET") => {
      events.push(`github:${r}:${method}:${path}`);
      const pr = {
        number: 8,
        state: "open",
        draft: false,
        merged: false,
        labels: [],
        changed_files: 1,
        additions: 1,
        deletions: 1,
        head: { sha: head, ref: "stitch/test", repo: { full_name: "franprince/" + r } },
        base: { sha: base, ref: "develop" },
        mergeable: true,
        mergeable_state: "clean",
      };
      const files = [
        {
          filename: "src/calc.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-return x;\n+return x+1;",
        },
      ];
      if (path === "pulls/8") return pr;
      if (path === "branches/develop") return { commit: pr.base };
      if (path === "pulls/8/files?per_page=100") return files;
      if (path.startsWith("compare/"))
        return { base_commit: pr.base, merge_base_commit: pr.base, files };
      if (path.includes("check-runs?")) return { check_runs: [], total_count: 0 };
      if (path.startsWith("actions/workflows?")) return { workflows: [], total_count: 0 };
      if (path.startsWith("actions/runs?")) return { workflow_runs: [], total_count: 0 };
      return [];
    };

  const reviewRequest = (async (_url: string, init: RequestInit) => {
    const name = JSON.parse(String(init.body)).text.format.name;
    const answer =
      name === "loop_decision"
        ? { action: "start", choice: 1, reason: "Arreglar." }
        : { verdict: "repair", path: "src/calc.ts", reason: "Falta corregir." };
    return Response.json({
      status: "completed",
      model: "gpt-6.3-astra",
      output: [
        {
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: JSON.stringify(answer) }],
        },
      ],
    });
  }) as typeof fetch;

  const env = { OPENAI_API_KEY: "test" };
  const loops = new Loops(
    db,
    repos,
    google,
    () => false,
    metrics,
    4,
    () => [],
    {
      repos,
      env,
      request: reviewRequest,
      cycle: {
        env,
        writer: undefined,
        client,
        google,
        request: reviewRequest,
      },
    },
  );

  const running = loops.tick();
  await alphaReady;
  // Remove alpha while its review verification is pending in-flight.
  repos.splice(repos.indexOf("alpha"), 1);
  loops.forgetRepo("alpha");
  releaseAlphaReview();
  await running;

  // Alpha must not send any subsequent Stitch writes or GitHub writes after removal.
  expect(
    events.filter(
      (e) =>
        e.includes(":alpha") &&
        (e.startsWith("message:") ||
          e.startsWith("archive:") ||
          e.startsWith("resolve:") ||
          e.startsWith("dismiss:") ||
          e.startsWith("start:") ||
          e.includes(":POST:") ||
          e.includes(":PATCH:")),
    ),
  ).toEqual([]);
  // Beta must still complete its review and send its repair message in the same cycle.
  expect(events).toContain("message:beta");
  expect(loops.view().projects.map((p) => p.repo)).toEqual(["beta"]);
});

test("removing an app whose review throws does not crash on the deleted board or abort other projects", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const repos = ["alpha", "beta"];
  const now = new Date().toISOString();
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  for (const r of repos) {
    db.run("INSERT INTO fetched VALUES(?,?)", [r, now]);
    db.run("INSERT INTO metrics VALUES(?,?,?)", [
      r,
      8,
      JSON.stringify({
        repo: r,
        num: 8,
        title: "Task " + r,
        state: "OPEN",
        base: "develop",
        sha: head,
        scope: { status: "ok" },
        updated: now,
      }),
    ]);
  }
  const makeBoard = (r: string): Board => ({
    workspace: "ws-" + r,
    goals: [{ id: "goal", title: "Loop", updated: "1" }],
    solutions: [],
    activeInsights: [{ id: "ins-" + r, title: "Insight " + r, goals: ["goal"], updated: 1 }],
    etags: new Map([["ins-" + r, "etag-1"]]),
    tasks: [
      {
        id: "task-" + r,
        assessment: "ass-" + r,
        goals: ["goal"],
        insights: ["ins-" + r],
        title: "Task " + r,
        state: "COMPLETED",
        updated: 10,
        pr: 8,
      },
    ],
  });
  const events: string[] = [];
  let loops!: Loops;
  const google = {
    read: async (r: string) => makeBoard(r),
    check: async () => true,
    start: async (_r: string, _b: Board, s: Solution) => task(s.id),
    readGoal: async () => ({ id: "goal", title: "Loop", updated: "1" }),
    readTask: async (r: string) => {
      if (r === "alpha") {
        repos.splice(repos.indexOf("alpha"), 1);
        loops.forgetRepo("alpha");
        throw new Error("boom after removal");
      }
      return makeBoard(r).tasks[0];
    },
    workspaceBranch: async () => "develop",
    generation: async () => undefined,
    generate: async () => "1",
    assess: async () => {},
    insight: async () => ({ state: "ACTIVE" as const, etag: "etag-1" }),
    resolve: async () => {},
    dismiss: async () => {},
    archiveTask: async () => {},
    message: async (r: string) => {
      events.push(`message:${r}`);
      return "msg";
    },
  };
  const client = (r: string) => async (path: string) => {
    const pr = {
      number: 8,
      state: "open",
      draft: false,
      merged: false,
      labels: [],
      changed_files: 1,
      additions: 1,
      deletions: 1,
      head: { sha: head, ref: "stitch/test", repo: { full_name: "franprince/" + r } },
      base: { sha: base, ref: "develop" },
      mergeable: true,
      mergeable_state: "clean",
    };
    const files = [
      {
        filename: "src/calc.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-return x;\n+return x+1;",
      },
    ];
    if (path === "pulls/8") return pr;
    if (path === "branches/develop") return { commit: pr.base };
    if (path === "pulls/8/files?per_page=100") return files;
    if (path.startsWith("compare/"))
      return { base_commit: pr.base, merge_base_commit: pr.base, files };
    if (path.includes("check-runs?")) return { check_runs: [], total_count: 0 };
    if (path.startsWith("actions/workflows?")) return { workflows: [], total_count: 0 };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [], total_count: 0 };
    return [];
  };
  const reviewRequest = (async () =>
    Response.json({
      status: "completed",
      model: "gpt-6.3-astra",
      output: [
        {
          type: "message",
          status: "completed",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({ verdict: "repair", path: "src/calc.ts", reason: "Fix." }),
            },
          ],
        },
      ],
    })) as unknown as typeof fetch;
  const env = { OPENAI_API_KEY: "test" };
  loops = new Loops(
    db,
    repos,
    google,
    () => false,
    metrics,
    4,
    () => [],
    {
      repos,
      env,
      request: reviewRequest,
      cycle: { env, writer: undefined, client, google, request: reviewRequest },
    },
  );

  await loops.tick();
  expect(events).toEqual(["message:beta"]);
  expect(loops.view().projects.map((p) => p.repo)).toEqual(["beta"]);
});

test("removing an app during automate stops actions for it and continues processing remaining repos", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const repos = ["alpha", "beta"];
  const now = new Date().toISOString();
  for (const r of repos) db.run("INSERT INTO fetched VALUES(?,?)", [r, now]);
  const started: string[] = [];
  let loops!: Loops;
  loops = new Loops(
    db,
    repos,
    {
      read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r + "-1")] }),
      check: async (r) => {
        if (r === "alpha") {
          repos.splice(repos.indexOf("alpha"), 1);
          loops.forgetRepo("alpha");
        }
        return true;
      },
      start: async (r, _b, s) => {
        started.push(`${r}:${s.id}`);
        return task(s.id);
      },
    },
    () => false,
    metrics,
    4,
    undefined,
    { ...automaticExample().config, env: { OPENAI_API_KEY: "test" }, repos },
  );

  await loops.tick();
  expect(started).toEqual(["beta:beta-1"]);
  expect(loops.view().projects.map((p) => p.repo)).toEqual(["beta"]);
});

test("removing an app during manual submit cancels the order on 429 even after re-importing, while active apps still retry", async () => {
  // Case 1: App is removed during api.start(), Stitch returns 429, then app is re-imported later.
  const { db } = new Queue();
  const repos = ["alpha"];
  let startCalls = 0;
  let loops!: Loops;
  loops = new Loops(
    db,
    repos,
    {
      read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r + "-1")] }),
      check: async () => true,
      start: async (_r, _b, s) => {
        startCalls++;
        if (startCalls === 1) {
          repos.splice(repos.indexOf("alpha"), 1);
          loops.forgetRepo("alpha");
          throw new Refused("Stitch 429", 429);
        }
        return task(s.id);
      },
    },
    () => false,
    new Metrics(db),
  );

  await loops.tick();
  expect(loops.change(requestPicks("key-alpha-1"))).toBe("queued");
  await loops.tick();

  expect(startCalls).toBe(1);
  expect(
    db.query<{ state: string }, []>("SELECT state FROM loop_orders WHERE repo='alpha'").get()
      ?.state,
  ).toBe("CANCELLED");
  expect(loops.capacity().stitchRetryAt).toBeGreaterThan(Date.now());

  // Re-import alpha and clear backoff: the old manual order must NOT be retried without new confirmation.
  repos.push("alpha");
  db.run("DELETE FROM loop_backoff");
  await loops.tick();
  expect(startCalls).toBe(1);
  expect(loops.view().projects.map((p) => p.repo)).toEqual(["alpha"]);
  expect(loops.view().projects[0].solutions.map((s) => s.key)).toEqual(["key-alpha-1"]);

  // Case 2: App is removed AND re-imported while api.start() is still in-flight before 429 rejects.
  const db2 = new Queue().db;
  const repos2 = ["alpha"];
  let startCalls2 = 0;
  let loops2!: Loops;
  loops2 = new Loops(
    db2,
    repos2,
    {
      read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r + "-1")] }),
      check: async () => true,
      start: async (_r, _b, s) => {
        startCalls2++;
        if (startCalls2 === 1) {
          repos2.splice(repos2.indexOf("alpha"), 1);
          loops2.forgetRepo("alpha");
          repos2.push("alpha");
          throw new Refused("Stitch 429", 429);
        }
        return task(s.id);
      },
    },
    () => false,
    new Metrics(db2),
  );

  await loops2.tick();
  expect(loops2.change(requestPicks("key-alpha-1"))).toBe("queued");
  await loops2.tick();

  expect(startCalls2).toBe(1);
  expect(
    db2.query<{ state: string }, []>("SELECT state FROM loop_orders WHERE repo='alpha'").get()
      ?.state,
  ).toBe("CANCELLED");

  db2.run("DELETE FROM loop_backoff");
  await loops2.tick();
  expect(startCalls2).toBe(1);

  // Case 3: App stays active during api.start() 429 -> order returns to PENDING and retries after backoff.
  const db3 = new Queue().db;
  const repos3 = ["alpha"];
  let startCalls3 = 0;
  const loops3 = new Loops(
    db3,
    repos3,
    {
      read: async (r) => ({ ...sample(), workspace: r, solutions: [solution(r + "-1")] }),
      check: async () => true,
      start: async (_r, _b, s) => {
        startCalls3++;
        if (startCalls3 === 1) throw new Refused("Stitch 429", 429);
        return task(s.id);
      },
    },
    () => false,
    new Metrics(db3),
  );

  await loops3.tick();
  expect(loops3.change(requestPicks("key-alpha-1"))).toBe("queued");
  await loops3.tick();

  expect(startCalls3).toBe(1);
  expect(
    db3.query<{ state: string }, []>("SELECT state FROM loop_orders WHERE repo='alpha'").get()
      ?.state,
  ).toBe("PENDING");

  db3.run("DELETE FROM loop_backoff");
  await loops3.tick();
  expect(startCalls3).toBe(2);
  expect(
    db3.query<{ state: string }, []>("SELECT state FROM loop_orders WHERE repo='alpha'").get()
      ?.state,
  ).toBe("ACCEPTED");
});

test("Loops.view and Loops.automaticPRs batch metrics SQLite queries across chunks instead of O(N) queries", async () => {
  const { db } = new Queue();
  const repo = "nihongo-renshuu";
  const metrics = new Metrics(db);
  const now = new Date().toISOString();
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, now]);

  const totalPRs = 600;
  const openCount = 50;
  const tasks: LoopTask[] = [];
  db.transaction(() => {
    for (let num = 1; num <= totalPRs; num++) {
      const state = num <= openCount ? "OPEN" : "MERGED";
      db.run("INSERT INTO metrics VALUES(?,?,?)", [
        repo,
        num,
        JSON.stringify({
          repo,
          num,
          sha: String(num).padStart(40, "0"),
          base: "develop",
          state,
          draft: false,
          conflict: false,
          rejected: false,
          reviewed: false,
          updated: "2026-12-18T00:00:00Z",
        }),
      ]);
      tasks.push({
        id: `t-${num}`,
        title: `Task ${num}`,
        goals: ["g"],
        insights: ["i"],
        updated: 1,
        state: "COMPLETED",
        pr: num,
      });
    }
  })();

  const google = {
    read: async () => ({ workspace: "w", goals: [], solutions: [], tasks }),
    check: async () => false,
    start: async () => {
      throw Error("unexpected");
    },
    readGoal: async () => {
      throw Error("unexpected");
    },
    generation: async () => {
      throw Error("unexpected");
    },
    generate: async () => {
      throw Error("unexpected");
    },
    assess: async () => {
      throw Error("unexpected");
    },
    insight: async () => {
      throw Error("unexpected");
    },
    resolve: async () => {
      throw Error("unexpected");
    },
    dismiss: async () => {
      throw Error("unexpected");
    },
    readTask: async () => {
      throw Error("unexpected");
    },
    message: async () => {
      throw Error("unexpected");
    },
    archiveTask: async () => {
      throw Error("unexpected");
    },
    workspaceBranch: async () => "develop",
  };

  const loops = new Loops(
    db,
    [repo],
    google,
    () => false,
    metrics,
    4,
    () => [],
    {
      repos: [repo],
      cycle: {
        google,
        env: {},
        writer: (r) => r === repo,
        client: () => async () => {
          throw Error("No GitHub response");
        },
      },
    },
  );
  await loops.tick();

  let metricsQueries = 0;
  const wrapped = new WeakSet<object>();
  const origQuery = db.query.bind(db);
  db.query = ((sql: string) => {
    const stmt = origQuery(sql);
    if (sql.includes("FROM metrics") && !wrapped.has(stmt)) {
      wrapped.add(stmt);
      const origGet = stmt.get.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      stmt.get = ((...args: unknown[]) => {
        metricsQueries++;
        return origGet(...(args as []));
      }) as typeof stmt.get;
      stmt.all = ((...args: unknown[]) => {
        metricsQueries++;
        return origAll(...(args as []));
      }) as typeof stmt.all;
    }
    return stmt;
  }) as typeof db.query;

  try {
    // Loops.view(): ceil(600/500) = 2 queries for loopPRStates + ceil(50/500) = 1 query for loopPRRows = 3.
    metricsQueries = 0;
    const view = loops.view();
    expect(metricsQueries).toBe(3);
    expect(view.projects[0].tasks.filter((t) => t.readyForReview)).toHaveLength(openCount);
    expect(view.projects[0].tasks.filter((t) => Boolean(t.archiveKey))).toHaveLength(
      totalPRs - openCount,
    );

    // Loops.automaticPRs(): ceil(600/500) = 2 queries for loopPRRows.
    metricsQueries = 0;
    const auto = loops.automaticPRs(repo);
    expect(metricsQueries).toBe(2);
    expect(auto.size).toBe(0);
  } finally {
    db.query = origQuery;
  }
});

test("requestSync preempts stalled selection loopOpinion, wakes immediately, and leaves no permanent error in loop_decisions", async () => {
  let stallFirst = true;
  let startedModel!: () => void;
  const modelInFlight = new Promise<void>((resolve) => {
    startedModel = resolve;
  });
  let seenSignal: AbortSignal | undefined;
  let calls = 0;
  const answer = { action: "start", choice: 1, reason: "Alcance acotado." };
  const request = (async (_url: string, init?: RequestInit) => {
    calls++;
    if (stallFirst) {
      stallFirst = false;
      seenSignal = init?.signal ?? undefined;
      startedModel();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }
    return Response.json({
      model: "gpt-6.3-astra",
      status: "completed",
      output: [
        {
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: JSON.stringify(answer) }],
        },
      ],
    });
  }) as unknown as typeof fetch;

  const app = example([], {
    repos: [repo],
    env: { NIHONGO_RENSHUU_ASTRA_API_KEY: "fixture" },
    request,
  });
  app.db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  app.source.solutions = [solution("a")];
  let reads = 0;
  const origRead = app.api.read;
  app.api.read = async (r) => {
    reads++;
    return origRead(r);
  };
  let wakes = 0;
  app.loops.wake = () => {
    wakes++;
  };

  const firstTick = app.loops.tick();
  await modelInFlight;
  expect(seenSignal).toBeInstanceOf(AbortSignal);
  expect(seenSignal?.aborted).toBeFalse();

  const t0 = Date.now();
  expect(app.loops.requestSync(t0)).toBe("syncing");
  expect(wakes).toBe(1);
  expect(seenSignal?.aborted).toBeTrue();
  await firstTick;
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(reads).toBe(1);
  expect(app.started).toEqual([]);
  // No permanent error row was written to loop_decisions.
  expect(app.db.query("SELECT * FROM loop_decisions").all()).toHaveLength(0);

  // Subsequent pass runs a fresh Stitch sync and succeeds without being poisoned.
  await app.loops.tick();
  expect(reads).toBe(2);
  expect(calls).toBe(2);
  expect(app.started).toEqual(["a"]);
  expect(app.db.query("SELECT * FROM loop_decisions").all()).toHaveLength(1);
});

test("mutate queuing a manual start preempts stalled loopOpinion and dispatches immediately on the next cycle", async () => {
  let startedModel!: () => void;
  const modelInFlight = new Promise<void>((resolve) => {
    startedModel = resolve;
  });
  let seenSignal: AbortSignal | undefined;
  const request = (async (_url: string, init?: RequestInit) => {
    seenSignal = init?.signal ?? undefined;
    startedModel();
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const app = example([], {
    repos: [repo],
    env: { NIHONGO_RENSHUU_ASTRA_API_KEY: "fixture" },
    request,
  });
  app.db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  app.source.solutions = [solution("a"), solution("c")];
  let wakes = 0;
  app.loops.wake = () => {
    wakes++;
  };

  const firstTick = app.loops.tick();
  await modelInFlight;
  expect(seenSignal?.aborted).toBeFalse();

  const t0 = Date.now();
  const { result } = app.loops.mutate(requestPicks("key-c"));
  expect(result).toBe("queued");
  expect(wakes).toBe(1);
  expect(seenSignal?.aborted).toBeTrue();
  await firstTick;
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(app.db.query("SELECT * FROM loop_decisions").all()).toHaveLength(0);

  // Next tick dispatches the manual order immediately.
  app.source.solutions = [solution("c")];
  await app.loops.tick();
  expect(app.started).toEqual(["c"]);
});

test("requestSync during in-flight selection fireRoutine preserves the receipt, avoids duplicate fires, and counts hourly quota", async () => {
  let startedRoutine!: () => void;
  const routineInFlight = new Promise<void>((resolve) => {
    startedRoutine = resolve;
  });
  let finishRoutine!: (response: Response) => void;
  let seenSignal: AbortSignal | undefined;
  let calls = 0;
  const request = (async (_url: string, init?: RequestInit) => {
    calls++;
    seenSignal = init?.signal ?? undefined;
    startedRoutine();
    return await new Promise<Response>((resolve, reject) => {
      finishRoutine = resolve;
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const app = example([], {
    repos: [repo],
    env: {
      NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_ID: "trig_select-test",
      NIHONGO_RENSHUU_LOOP_REVIEW_ROUTINE_TOKEN: "tok-test",
    },
    request,
    selectionClient: () => async (path: string) => {
      if (path === "branches/develop") return { commit: { sha: "a".repeat(40) } };
      throw Error("not found");
    },
  });
  app.db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  app.source.solutions = [solution("a")];
  const effects = new LoopEffects(app.db);
  const now = Date.now();
  for (let i = 0; i < 29; i++) {
    app.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      `prior-select-${i}`,
      repo,
      "routine-selection",
      `prior-${i}`,
      now - 1000,
      JSON.stringify({ id: `p${i}`, session: `cse_p${i}`, started: now - 1000 }),
    ]);
  }
  expect(effects.routineDelay(repo, "other-selection", now, true)).toBeUndefined();

  let wakes = 0;
  app.loops.wake = () => {
    wakes++;
  };

  const firstTick = app.loops.tick();
  await routineInFlight;
  expect(seenSignal).toBeInstanceOf(AbortSignal);
  expect(seenSignal?.aborted).toBeFalse();

  const t0 = Date.now();
  expect(app.loops.requestSync(t0)).toBe("syncing");
  expect(wakes).toBe(1);
  // Once POST /fire is in flight, caller cancellation must not abort it.
  expect(seenSignal?.aborted).toBeFalse();

  finishRoutine(Response.json({ claude_code_session_id: "cse_routine-1" }));
  await firstTick;
  expect(calls).toBe(1);
  const saved = app.db
    .query<{ state: string; result: string }, []>(
      "SELECT state, result FROM loop_effects WHERE kind='routine-selection' AND id NOT LIKE 'prior-select-%'",
    )
    .all();
  expect(saved).toHaveLength(1);
  expect(saved[0].state).toBe("sent");
  expect(JSON.parse(saved[0].result)).toMatchObject({ session: "cse_routine-1" });
  expect(effects.routineDelay(repo, "other-selection", Date.now(), true)).toMatchObject({
    limited: true,
  });

  // Next tick polls the saved session instead of firing a duplicate routine.
  await app.loops.tick();
  expect(calls).toBe(1);
});

test("requestSync preempts stalled LoopReview.opinion inside LoopCycle.advance without poisoning loop_effects", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);

  let stallFirst = true;
  let startedReview!: () => void;
  const reviewInFlight = new Promise<void>((resolve) => {
    startedReview = resolve;
  });
  let seenSignal: AbortSignal | undefined;
  let calls = 0;
  const reviewRequest = (async (_url: string, init?: RequestInit) => {
    calls++;
    if (stallFirst) {
      stallFirst = false;
      seenSignal = init?.signal ?? undefined;
      startedReview();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }
    return Response.json({
      model: "gpt-6.3-astra",
      status: "completed",
      output: [
        {
          type: "message",
          status: "completed",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                verdict: "complete",
                path: "",
                reason: "Objetivo cumplido sin cambios de codigo.",
              }),
            },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  const doneTask: LoopTask = {
    id: "t-done",
    assessment: "a1",
    goals: ["goal"],
    insights: ["i1"],
    title: "Audit summary",
    outcome: "Everything verified cleanly.",
    state: "COMPLETED",
    updated: 10,
  };
  const board: Board = {
    workspace: "w",
    goals: [{ id: "goal", title: "Loop", health: 2 }],
    activeInsights: [{ id: "i1", title: "Audit", goals: ["goal"], updated: 10 }],
    etags: new Map([["i1", "etag-1"]]),
    solutions: [],
    tasks: [doneTask],
  };
  let resolved = 0;
  const google = {
    read: async () => structuredClone(board),
    check: async () => true,
    start: async () => {
      throw Error("unexpected");
    },
    readGoal: async () => ({ id: "goal", title: "Loop", health: 2 }),
    generation: async () => undefined,
    generate: async () => {
      throw Error("unexpected");
    },
    assess: async () => {
      throw Error("unexpected");
    },
    insight: async () => ({ state: "ACTIVE", etag: "etag-1" }),
    resolve: async () => {
      resolved++;
    },
    dismiss: async () => {},
    readTask: async () => structuredClone(doneTask),
    message: async () => "",
    archiveTask: async () => {},
    workspaceBranch: async () => "develop",
  };
  const loops = new Loops(
    db,
    [repo],
    google,
    () => false,
    metrics,
    4,
    () => [],
    {
      repos: [repo],
      env: { NIHONGO_RENSHUU_ASTRA_API_KEY: "fixture" },
      cycle: {
        google,
        env: { NIHONGO_RENSHUU_ASTRA_API_KEY: "fixture" },
        request: reviewRequest,
        writer: undefined,
      },
    },
  );
  let wakes = 0;
  loops.wake = () => {
    wakes++;
  };

  const firstTick = loops.tick();
  await reviewInFlight;
  expect(seenSignal?.aborted).toBeFalse();

  const t0 = Date.now();
  expect(loops.requestSync(t0)).toBe("syncing");
  expect(wakes).toBe(1);
  expect(seenSignal?.aborted).toBeTrue();
  await firstTick;
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(db.query("SELECT * FROM loop_effects WHERE kind='review'").all()).toHaveLength(0);
  expect(resolved).toBe(0);

  // Subsequent tick completes the review cleanly.
  await loops.tick();
  expect(calls).toBe(2);
  expect(
    db.query<{ state: string }, []>("SELECT state FROM loop_effects WHERE kind='review'").all(),
  ).toEqual([{ state: "sent" }]);
  expect(resolved).toBe(1);
});

test("settings revision drift during run() review pass aborts further review actions", async () => {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const now = new Date().toISOString();
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, now]);
  db.run("INSERT INTO metrics VALUES(?,?,?)", [
    repo,
    8,
    JSON.stringify({
      repo,
      num: 8,
      title: "Task " + repo,
      state: "OPEN",
      base: "develop",
      sha: head,
      scope: { status: "ok" },
      updated: now,
    }),
  ]);

  const events: string[] = [];
  let loops!: Loops;
  const board: Board = {
    workspace: "ws-" + repo,
    goals: [{ id: "goal", title: "Loop", updated: "1" }],
    solutions: [],
    activeInsights: [{ id: "ins-1", title: "Insight", goals: ["goal"], updated: 1 }],
    etags: new Map([["ins-1", "etag-1"]]),
    tasks: [
      {
        id: "task-1",
        assessment: "ass-1",
        goals: ["goal"],
        insights: ["ins-1"],
        title: "Task " + repo,
        state: "COMPLETED",
        updated: 10,
        pr: 8,
      },
    ],
  };

  const google = {
    read: async () => board,
    check: async () => true,
    start: async (_r: string, _b: Board, s: Solution) => task(s.id),
    readGoal: async () => ({ id: "goal", title: "Loop", updated: "1" }),
    readTask: async () => {
      events.push("readTask");
      // Drift settings revision mid-review so current() becomes false.
      loops.saveLimit(4, loops.settings().revision);
      return board.tasks[0];
    },
    workspaceBranch: async () => "develop",
    generation: async () => undefined,
    generate: async () => "1",
    assess: async () => {},
    insight: async () => ({ state: "ACTIVE", etag: "etag-1" }),
    resolve: async () => {},
    dismiss: async () => {},
    archiveTask: async () => {},
    message: async () => {
      events.push("message");
      return "msg";
    },
  };

  const client = () => async (path: string) => {
    const pr = {
      number: 8,
      state: "open",
      draft: false,
      merged: false,
      labels: [],
      changed_files: 1,
      additions: 1,
      deletions: 1,
      head: { sha: head, ref: "stitch/test", repo: { full_name: "franprince/" + repo } },
      base: { sha: base, ref: "develop" },
      mergeable: true,
      mergeable_state: "clean",
    };
    const files = [
      {
        filename: "src/calc.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-return x;\n+return x+1;",
      },
    ];
    if (path === "pulls/8") return pr;
    if (path === "branches/develop") return { commit: pr.base };
    if (path === "pulls/8/files?per_page=100") return files;
    if (path.startsWith("compare/"))
      return { base_commit: pr.base, merge_base_commit: pr.base, files };
    if (path.includes("check-runs?")) return { check_runs: [], total_count: 0 };
    if (path.startsWith("actions/workflows?")) return { workflows: [], total_count: 0 };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [], total_count: 0 };
    return [];
  };

  let reviewCalls = 0;
  const reviewRequest = (async () => {
    reviewCalls++;
    return Response.json({
      status: "completed",
      model: "gpt-6.3-astra",
      output: [
        {
          type: "message",
          status: "completed",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                verdict: "repair",
                path: "src/calc.ts",
                reason: "Falta corregir.",
              }),
            },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;

  const env = { OPENAI_API_KEY: "test" };
  loops = new Loops(
    db,
    [repo],
    google,
    () => false,
    metrics,
    4,
    () => [],
    {
      repos: [repo],
      env,
      request: reviewRequest,
      cycle: { env, writer: undefined, client, google, request: reviewRequest },
    },
  );

  const initialRevision = loops.settings().revision;
  await loops.tick();
  expect(reviewCalls).toBe(0);
  expect(loops.settings().revision).toBe(initialRevision + 1);
  expect(events).toEqual(["readTask"]);
  expect(
    db.query<{ state: string }, []>("SELECT state FROM loop_effects WHERE kind='repair'").all(),
  ).toEqual([]);
});

test("syncAt staleness during automate() aborts preflight before starting work", async () => {
  const { loops, db, api, started } = automaticExample();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    api.check = async () => {
      // Advance clock past the 15m Stitch sync freshness window while keeping GitHub fresh.
      now += 16 * 60_000;
      db.run("UPDATE fetched SET stamp=?", [new Date(now).toISOString()]);
      return true;
    };
    await loops.tick();
    expect(started).toEqual([]);
  } finally {
    Date.now = realNow;
  }
});

test("verification errors mark only the live snapshot in run() and automate()", async () => {
  // 1. Manual order verification failure in Loops.run()
  {
    const { db } = new Queue();
    const source = sample();
    let failCheck = false;
    const loops = new Loops(
      db,
      [repo],
      {
        read: async () => structuredClone(source),
        check: async () => {
          if (failCheck) throw new Error("network");
          return true;
        },
        start: async (_r, _b, s) => task(s.id),
      },
      () => false,
    );
    await loops.tick();
    expect(loops.change(requestPicks("key-a"))).toBe("queued");
    failCheck = true;
    await loops.tick();
    expect(loops.view().projects[0].error).toBe("No se pudo verificar la solución.");
  }

  // 2. Selection preflight ("ask") verification failure in Loops.automate()
  {
    const { loops, api, source, started, requests } = automaticExample();
    source.solutions[0].risk = "HIGH";
    api.check = async () => {
      throw new Error("preflight failed");
    };
    await loops.tick();
    expect(started).toEqual([]);
    expect(requests).toEqual([]);
    expect(loops.view().projects[0].error).toBe("No se pudo verificar la solución.");
  }

  // 3. Selection execution verification failure in Loops.automate() and stale-snapshot guard
  {
    const { loops, api, started } = automaticExample();
    api.check = async () => {
      throw new Error("start verification failed");
    };
    await loops.tick();
    expect(started).toEqual([]);
    expect(loops.view().projects[0].error).toBe("No se pudo verificar la solución.");
  }

  // 4. Forgotten snapshot during verification error does not attach error to a removed repo
  {
    const { loops, api, started } = automaticExample();
    api.check = async () => {
      loops.forgetRepo(repo);
      throw new Error("removed mid-check");
    };
    await loops.tick();
    expect(started).toEqual([]);
    expect(loops.view().projects[0].error).toBeUndefined();
  }
});

test("GitHub sync error during automate() prevents starting work even while timestamp stays fresh", async () => {
  // 1. Mid-preflight sync_status error with an unchanged fresh fetched timestamp blocks starting work.
  {
    const { loops, db, api, started } = automaticExample();
    api.check = async () => {
      db.run("INSERT OR REPLACE INTO sync_status(repo,state,stamp,error) VALUES(?,?,?,?)", [
        repo,
        "error",
        new Date().toISOString(),
        "HTTP 503",
      ]);
      return true;
    };
    await loops.tick();
    expect(started).toEqual([]);
  }

  // 2. Explicit !errors.has(repo) guard in automate() blocks starting work even if fresh still contains repo.
  {
    const { loops, api, started } = automaticExample();
    type GithubFreshness = {
      stamps: Map<string, number>;
      errors: Map<string, string>;
      fresh: Set<string>;
    };
    const internal = loops as unknown as { githubFreshness(now: number): GithubFreshness };
    const realFreshness = internal.githubFreshness.bind(loops);
    let injectError = false;
    internal.githubFreshness = (now: number) => {
      const result = realFreshness(now);
      if (injectError) result.errors.set(repo, "HTTP 503");
      return result;
    };
    api.check = async () => {
      injectError = true;
      return true;
    };
    await loops.tick();
    expect(started).toEqual([]);
  }
});

test("StitchLoops.check verifies workspace before querying assessment, insights, and tasks concurrently", async () => {
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
  };
  const goals = [{ name: ws + "/goals/g1", title: "Goal 1", updateTime: "2026-01-01T00:00:00Z" }];
  const insights = [
    {
      name: ws + "/insights/i1",
      title: "Insight 1",
      state: "ACTIVE",
      goals: [ws + "/goals/g1"],
      updateTime: "2026-01-01T00:00:00Z",
      etag: "etag-1",
    },
    {
      name: ws + "/insights/i2",
      title: "Insight 2",
      state: "ACTIVE",
      goals: [ws + "/goals/g1"],
      updateTime: "2026-01-01T00:00:00Z",
      etag: "etag-2",
    },
  ];
  const assessment = {
    name: ws + "/assessments/a1",
    title: "Option 1",
    insights: [ws + "/insights/i1", ws + "/insights/i2"],
    spec: { summary: "Summary 1" },
    solutionSetInfo: { recommendedRank: 1 },
    comparisonData: { axes: [{ risk: { level: "LOW" } }, { scope: { level: "SMALL" } }] },
    updateTime: "2026-01-01T00:00:00Z",
  };

  let gateActive = false;
  let arrived = 0;
  let maxInFlight = 0;
  let inFlight = 0;
  let releaseGate!: () => void;
  let gatePromise = Promise.resolve();
  const resetGate = (expected: number) => {
    arrived = 0;
    maxInFlight = 0;
    inFlight = 0;
    gateActive = true;
    gatePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error(`StitchLoops.check serialized: only ${arrived}/${expected} arrived`)),
        300,
      );
      releaseGate = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  };
  const waitAtGate = async (expected: number) => {
    if (!gateActive) return;
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    arrived++;
    if (arrived === expected) releaseGate();
    await gatePromise;
    inFlight--;
  };

  let recording = false;
  let requestedPaths: string[] = [];
  let verifyCompleted = false;
  let workspaceOverride: Record<string, unknown> | undefined;

  const client = new StitchLoops(
    "AQ.test",
    () => "w",
    () => false,
    (async (url: string) => {
      const u = new URL(url);
      const path = u.pathname.slice("/v2alpha/".length);
      if (recording) requestedPaths.push(path);
      if (path === ws) {
        if (recording) await new Promise((r) => setTimeout(r, 10));
        if (workspaceOverride) return Response.json(workspaceOverride);
        verifyCompleted = true;
        return Response.json(workspace);
      }
      if (path === ws + "/goals") return Response.json({ goals });
      if (path === ws + "/insights") return Response.json({ insights });
      if (path === ws + "/assessments") return Response.json({ assessments: [assessment] });
      if (path === ws + "/assessments/a1") {
        if (recording) expect(verifyCompleted).toBeTrue();
        await waitAtGate(4);
        return Response.json(assessment);
      }
      if (path === ws + "/insights/i1") {
        if (recording) expect(verifyCompleted).toBeTrue();
        await waitAtGate(4);
        return Response.json(insights[0]);
      }
      if (path === ws + "/insights/i2") {
        if (recording) expect(verifyCompleted).toBeTrue();
        await waitAtGate(4);
        return Response.json(insights[1]);
      }
      if (path === ws + "/tasks") {
        if (recording) expect(verifyCompleted).toBeTrue();
        await waitAtGate(4);
        return Response.json({ tasks: [] });
      }
      throw Error("Unexpected request: " + path);
    }) as unknown as typeof fetch,
  );

  const board = await client.read(repo);
  expect(board.solutions).toHaveLength(1);
  const item = board.solutions[0];

  // Workspace verification must finish first; then assessment, 2 insights, and tasks run concurrently.
  recording = true;
  requestedPaths = [];
  verifyCompleted = false;
  resetGate(4);
  expect(await client.check(repo, board, item)).toBeTrue();
  expect(requestedPaths[0]).toBe(ws);
  expect(arrived).toBe(4);
  expect(maxInFlight).toBe(4);

  // Wrong repository must reject with WrongProject and issue zero resource queries.
  gateActive = false;
  requestedPaths = [];
  verifyCompleted = false;
  workspaceOverride = {
    name: ws,
    repositories: [{ url: "franprince/other-repo", config: { baseBranch: "develop" } }],
  };
  await expect(client.check(repo, board, item)).rejects.toThrow(WrongProject);
  expect(requestedPaths).toEqual([ws]);

  // Wrong base branch must also reject with WrongProject and issue zero resource queries.
  requestedPaths = [];
  verifyCompleted = false;
  workspaceOverride = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "main" } }],
  };
  await expect(client.check(repo, board, item)).rejects.toThrow(WrongProject);
  expect(requestedPaths).toEqual([ws]);

  // Invalid workspace ID must delegate to workspaceBranch (no duplicate pre-check in check())
  // and reject with WrongProject without issuing any network requests.
  requestedPaths = [];
  workspaceOverride = undefined;
  const branchSpy = spyOn(client, "workspaceBranch");
  try {
    await expect(client.check(repo, { ...board, workspace: "../bad" }, item)).rejects.toThrow(
      WrongProject,
    );
    expect(branchSpy).toHaveBeenCalledTimes(1);
    expect(branchSpy).toHaveBeenCalledWith(repo, "../bad");
    expect(requestedPaths).toEqual([]);
  } finally {
    branchSpy.mockRestore();
  }
});

test("Loops.automate verifies multiple options and goals concurrently in a single wave across ask, dismiss, and start", async () => {
  const createBarrier = (expected: number, label: string) => {
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error(`${label} serialized: only ${arrived}/${expected} arrived`)),
        300,
      );
      release = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    return {
      async arrive() {
        arrived++;
        if (arrived === expected) release();
        await gate;
      },
      count: () => arrived,
    };
  };

  const makeMultiOptionSetup = (
    answer: { action: string; choice: number; reason: string },
    waveSizes: number[],
  ) => {
    const db = new Database(":memory:");
    const metrics = new Metrics(db);
    db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
    const goals = [
      { id: "g1", title: "Goal 1", updated: "2026-01-01T00:00:00Z" },
      { id: "g2", title: "Goal 2", updated: "2026-01-01T00:00:00Z" },
    ];
    const options: Solution[] = [1, 2, 3].map((k) => ({
      ...solution(`a${k}`, "i1"),
      goals: ["g1", "g2"],
      rank: k,
    }));
    const board: Board = {
      workspace: "w",
      goals,
      solutions: [...options],
      tasks: [],
      etags: new Map([["i1", "etag-1"]]),
    };

    const waves = waveSizes.map((size, idx) => createBarrier(size, `wave-${idx + 1}`));
    let waveIndex = 0;
    let currentWaveCount = 0;
    const arriveAtWave = async () => {
      const wave = waves[waveIndex];
      const size = waveSizes[waveIndex];
      currentWaveCount++;
      if (currentWaveCount === size) {
        waveIndex++;
        currentWaveCount = 0;
      }
      await wave.arrive();
    };

    const dismissed: string[] = [];
    const started: string[] = [];
    const google = {
      read: async () => ({
        ...board,
        goals: [...board.goals],
        solutions: [...board.solutions],
        tasks: [...board.tasks],
        etags: new Map(board.etags),
      }),
      check: async () => {
        await arriveAtWave();
        return true;
      },
      start: async (_repo: string, _board: Board, item: Solution) => {
        started.push(item.id);
        return task(item.id);
      },
      dismiss: async (_repo: string, _board: Board, insight: string) => {
        dismissed.push(insight);
      },
      readGoal: async (_repo: string, _board: Board, key: string) => {
        await arriveAtWave();
        return goals.find((g) => g.id === key)!;
      },
      generation: async () => undefined,
      generate: async () => "e",
      assess: async () => {},
      insight: async () => {
        throw Error("unexpected");
      },
      resolve: async () => {},
      readTask: async () => {
        throw Error("unexpected");
      },
      message: async () => {
        throw Error("unexpected");
      },
      archiveTask: async () => {
        throw Error("unexpected");
      },
      workspaceBranch: async () => "develop",
    };

    const loops = new Loops(
      db,
      [repo],
      google,
      () => false,
      metrics,
      4,
      () => [],
      {
        repos: [repo],
        env: { OPENAI_API_KEY: "test" },
        cycle: {
          google,
          env: {},
          writer: (r) => r === repo,
          client: () => async () => {
            throw Error("No GitHub response");
          },
        },
        request: (async () =>
          Response.json({
            model: "gpt-6.3-astra",
            status: "completed",
            output: [
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(answer) }],
              },
            ],
          })) as unknown as typeof fetch,
      },
    );

    return { loops, waves, dismissed, started };
  };

  // Direct ask-to-discard: pre-ask wave (3 options + 2 goals = 5) and dismiss wave (3 options + 2 goals = 5).
  const discardRun = makeMultiOptionSetup(discardVote, [5, 5]);
  await discardRun.loops.tick();
  expect(discardRun.waves.map((w) => w.count())).toEqual([5, 5]);
  expect(discardRun.dismissed).toEqual(["i1"]);

  // Direct ask-to-start: pre-ask wave (3 options + 2 goals = 5) and start wave (1 chosen option + 2 goals = 3).
  const startRun = makeMultiOptionSetup(
    { action: "start", choice: 1, reason: "Alcance acotado." },
    [5, 3],
  );
  await startRun.loops.tick();
  expect(startRun.waves.map((w) => w.count())).toEqual([5, 3]);
  expect(startRun.started).toEqual(["a1"]);
});

test("manual orders stay pending when validation hits a 429 or another job starts a cooldown", async () => {
  for (const source of ["validation", "another job"]) {
    const { loops, db, api, started } = example();
    await loops.tick();
    expect(loops.change(requestPicks("key-a"))).toBe("queued");
    let checks = 0;
    api.check = async () => {
      checks++;
      if (source === "validation") throw new Refused("Stitch 429", 429, 3600000);
      recordStitchBackoff(db, Date.now(), 3600000);
      return true;
    };
    const before = Date.now();
    await loops.tick();
    await loops.tick();
    expect(checks).toBe(1);
    expect(started).toEqual([]);
    expect(stitchBackoffUntil(db)).toBeGreaterThanOrEqual(before + 3600000);
    expect(loops.capacity().pending).toBe(1);
    db.run("DELETE FROM loop_backoff");
    api.check = async () => true;
    await loops.tick();
    expect(started).toEqual(["a"]);
  }
});

test("automatic validation records Stitch rate limits before the next poll", async () => {
  const { loops, db, api, started } = automaticExample();
  let checks = 0;
  api.check = async () => {
    checks++;
    throw new Refused("Stitch 429", 429, 60000);
  };
  await loops.tick();
  await loops.tick();
  expect(checks).toBe(1);
  expect(stitchBackoffUntil(db)).toBeGreaterThan(Date.now());
  expect(started).toEqual([]);
});

test("parallel automatic verification preserves 429 backoff and pauses when another concurrent query fails first", async () => {
  const cases = ["within-options", "options-then-goals", "goals-then-options"] as const;
  for (const mode of cases) {
    const db = new Database(":memory:");
    const metrics = new Metrics(db);
    const repos = ["alpha", "beta"];
    const now = new Date().toISOString();
    for (const r of repos) db.run("INSERT INTO fetched VALUES(?,?)", [r, now]);

    const goals = [
      { id: "g1", title: "Goal 1", updated: "2026-01-01T00:00:00Z" },
      { id: "g2", title: "Goal 2", updated: "2026-01-01T00:00:00Z" },
    ];
    const makeBoard = (r: string): Board => ({
      workspace: "ws-" + r,
      goals: [...goals],
      solutions: [
        { ...solution(`${r}-a1`, `${r}-i1`), goals: ["g1", "g2"], rank: 1 },
        { ...solution(`${r}-a2`, `${r}-i1`), goals: ["g1", "g2"], rank: 2 },
      ],
      tasks: [],
      etags: new Map([[`${r}-i1`, "etag-1"]]),
    });

    let reads = 0;
    let alphaChecks = 0;
    let betaChecks = 0;
    let alphaGoalReads = 0;
    let failed500 = 0;
    let failed429 = 0;
    let askCalls = 0;
    const started: string[] = [];

    const google = {
      read: async (r: string) => {
        reads++;
        return makeBoard(r);
      },
      check: async (r: string, _board: Board, item: Solution) => {
        if (r === "beta") {
          betaChecks++;
          return true;
        }
        alphaChecks++;
        if (mode === "within-options") {
          if (item.id === "alpha-a1") {
            failed500++;
            throw Error("Stitch 500");
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
          failed429++;
          throw new Refused("Stitch 429", 429, 60_000);
        }
        if (mode === "options-then-goals") {
          failed500++;
          throw Error("Stitch 500");
        }
        // mode === "goals-then-options"
        await new Promise((resolve) => setTimeout(resolve, 15));
        failed429++;
        throw new Refused("Stitch 429", 429, 60_000);
      },
      start: async (r: string, _board: Board, item: Solution) => {
        started.push(`${r}:${item.id}`);
        return task(item.id);
      },
      readGoal: async (r: string, _board: Board, key: string) => {
        if (r === "alpha") {
          alphaGoalReads++;
          if (mode === "options-then-goals") {
            await new Promise((resolve) => setTimeout(resolve, 15));
            failed429++;
            throw new Refused("Stitch 429", 429, 60_000);
          }
          if (mode === "goals-then-options") {
            failed500++;
            throw Error("Stitch 500");
          }
        }
        return goals.find((g) => g.id === key)!;
      },
      generation: async () => undefined,
      generate: async () => "e",
      assess: async () => {},
      insight: async () => {
        throw Error("unexpected");
      },
      resolve: async () => {},
      dismiss: async () => {},
      readTask: async () => {
        throw Error("unexpected");
      },
      message: async () => {
        throw Error("unexpected");
      },
      archiveTask: async () => {
        throw Error("unexpected");
      },
      workspaceBranch: async () => "develop",
    };

    const loops = new Loops(
      db,
      repos,
      google,
      () => false,
      metrics,
      4,
      () => [],
      {
        repos,
        env: { OPENAI_API_KEY: "test" },
        cycle: {
          google,
          env: {},
          writer: (r) => repos.includes(r),
          client: () => async () => {
            throw Error("No GitHub response");
          },
        },
        request: (async () => {
          askCalls++;
          return Response.json({
            model: "gpt-6.3-astra",
            status: "completed",
            output: [
              {
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({ action: "start", choice: 1, reason: "Ok." }),
                  },
                ],
              },
            ],
          });
        }) as unknown as typeof fetch,
      },
    );

    const before = Date.now();
    await loops.tick();
    const readsAfterFirstTick = reads;
    const checksAfterFirstTick = alphaChecks;
    const goalReadsAfterFirstTick = alphaGoalReads;

    // Both failing queries must have executed, and the 429 backoff must be recorded
    // even though a 500 failed earlier, halting beta in the same tick and pausing the next poll.
    expect(readsAfterFirstTick).toBe(repos.length);
    expect(checksAfterFirstTick).toBeGreaterThan(0);
    expect(goalReadsAfterFirstTick).toBeGreaterThan(0);
    expect(failed500).toBeGreaterThan(0);
    expect(failed429).toBeGreaterThan(0);
    expect(stitchBackoffUntil(db)).toBeGreaterThanOrEqual(before + 60_000);
    expect(betaChecks).toBe(0);
    expect(askCalls).toBe(0);
    expect(started).toEqual([]);

    await loops.tick();
    expect(reads).toBe(readsAfterFirstTick);
    expect(alphaChecks).toBe(checksAfterFirstTick);
    expect(alphaGoalReads).toBe(goalReadsAfterFirstTick);
    expect(betaChecks).toBe(0);
  }
});

test("StitchLoops.check preserves 429 rate limit when another concurrent query fails first with 500", async () => {
  const db = new Database(":memory:");
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
  };
  const goals = [{ name: ws + "/goals/g1", title: "Goal 1", updateTime: "2026-01-01T00:00:00Z" }];
  const insights = [
    {
      name: ws + "/insights/i1",
      title: "Insight 1",
      state: "ACTIVE",
      goals: [ws + "/goals/g1"],
      updateTime: "2026-01-01T00:00:00Z",
      etag: "etag-1",
    },
  ];
  const assessment = {
    name: ws + "/assessments/a1",
    title: "Option 1",
    insights: [ws + "/insights/i1"],
    spec: { summary: "Summary 1" },
    solutionSetInfo: { recommendedRank: 1 },
    comparisonData: { axes: [{ risk: { level: "LOW" } }, { scope: { level: "SMALL" } }] },
    updateTime: "2026-01-01T00:00:00Z",
  };

  let failCheck = false;
  let failed500 = 0;
  let failed429 = 0;
  const client = new StitchLoops(
    "AQ.test",
    () => "w",
    () => false,
    (async (url: string) => {
      const path = new URL(url).pathname.slice("/v2alpha/".length);
      if (path === ws) return Response.json(workspace);
      if (path === ws + "/goals") return Response.json({ goals });
      if (path === ws + "/insights") return Response.json({ insights });
      if (path === ws + "/assessments") return Response.json({ assessments: [assessment] });
      if (path === ws + "/assessments/a1") {
        if (failCheck) {
          failed500++;
          return new Response("boom", { status: 500 });
        }
        return Response.json(assessment);
      }
      if (path === ws + "/insights/i1") return Response.json(insights[0]);
      if (path === ws + "/tasks") {
        if (failCheck) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          failed429++;
          return new Response("limited", { status: 429, headers: { "retry-after": "60" } });
        }
        return Response.json({ tasks: [] });
      }
      throw Error("Unexpected request: " + path);
    }) as unknown as typeof fetch,
  );
  client.bindBackoff(db);

  const board = await client.read(repo);
  const item = board.solutions[0];

  failCheck = true;
  const before = Date.now();
  let caught: unknown;
  try {
    await client.check(repo, board, item);
  } catch (err) {
    caught = err;
  }
  expect(failed500).toBe(1);
  expect(failed429).toBe(1);
  expect(caught).toBeInstanceOf(Refused);
  expect((caught as Refused).status).toBe(429);
  expect(stitchBackoffUntil(db)).toBeGreaterThanOrEqual(before + 60_000);
});

test("Loops.dismiss runs api.dismiss concurrently with bounded concurrency and stops queued insights on error", async () => {
  const runMultiDismiss = async (failWith?: { insight: string; error: Error }) => {
    const s = automaticExample(discardVote);
    const insightIds = ["i1", "i2", "i3", "i4", "i5"];
    s.source.solutions = [
      {
        ...solution("a", "i1"),
        insights: insightIds,
        problem: "Multi-insight discard",
        goals: ["goal"],
      },
    ];
    s.source.etags = new Map(insightIds.map((id) => [id, `etag-${id}`]));
    s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];

    let inFlight = 0;
    let maxInFlight = 0;
    const attempted: string[] = [];
    const delay = (ms = 25) => new Promise((r) => setTimeout(r, ms));
    s.api.dismiss = async (_repo, _board, insight) => {
      attempted.push(insight);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(failWith && insight === failWith.insight ? 5 : 25);
      try {
        if (failWith && insight === failWith.insight) throw failWith.error;
      } finally {
        inFlight--;
      }
    };
    await s.loops.tick();
    return { s, attempted, maxInFlight };
  };

  // All 5 insights dismiss concurrently with concurrency capped at 4 and remove board.solutions.
  const ok = await runMultiDismiss();
  expect(ok.maxInFlight).toBe(4);
  expect(ok.attempted).toHaveLength(5);
  const okProject = ok.s.loops.view().projects[0];
  expect(okProject.solutions).toEqual([]);
  expect(okProject.dismissalErrors).toEqual([]);
  expect(okProject.dismissals.filter((d) => d.state === "SENT")).toHaveLength(5);

  // HTTP 429 on i2 (with healthy siblings in wave 1) stops queued i5 from being claimed or dismissed
  // and records RETRY with retry_at in loop_dismissals while finishing healthy siblings as SENT.
  const limited = await runMultiDismiss({
    insight: "i2",
    error: new Refused("Stitch 429", 429, 30_000, Date.now()),
  });
  expect(limited.attempted).toHaveLength(4);
  expect(limited.attempted).not.toContain("i5");
  const limitedRows = limited.s.db
    .query<{ insight: string; state: string; retry_at: number }, []>(
      "SELECT insight, state, retry_at FROM loop_dismissals ORDER BY insight",
    )
    .all();
  expect(limitedRows.map((r) => r.insight)).toEqual(["i1", "i2", "i3", "i4"]);
  expect(limitedRows.find((r) => r.insight === "i2")?.state).toBe("RETRY");
  expect(limitedRows.find((r) => r.insight === "i2")?.retry_at).toBeGreaterThan(Date.now());
  expect(limitedRows.filter((r) => r.state === "SENT").map((r) => r.insight)).toEqual([
    "i1",
    "i3",
    "i4",
  ]);

  // Refusal across wave 1 preserves board.solutions, stops queued i5, and surfaces dismissalErrors in view().
  const sRefused = automaticExample(discardVote);
  const insightIds = ["i1", "i2", "i3", "i4", "i5"];
  sRefused.source.solutions = [
    {
      ...solution("a", "i1"),
      insights: insightIds,
      problem: "Multi-insight discard refused",
      goals: ["goal"],
    },
  ];
  sRefused.source.etags = new Map(insightIds.map((id) => [id, `etag-${id}`]));
  sRefused.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  const refusedAttempted: string[] = [];
  sRefused.api.dismiss = async (_repo, _board, insight) => {
    refusedAttempted.push(insight);
    await new Promise((r) => setTimeout(r, insight === "i1" ? 5 : 25));
    throw new Refused("Stitch 403", 403);
  };
  await sRefused.loops.tick();
  expect(refusedAttempted).toHaveLength(4);
  expect(refusedAttempted).not.toContain("i5");
  const refusedProject = sRefused.loops.view().projects[0];
  expect(refusedProject.solutions).toHaveLength(1);
  expect(refusedProject.dismissalErrors.find((e) => e.insight === "i1")).toMatchObject({
    insight: "i1",
    state: "REFUSED",
  });
});

test("StitchLoops.check selects the 429 error with the longest retry deadline across concurrent queries", async () => {
  const workspace = {
    name: ws,
    repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
  };
  const goals = [{ name: ws + "/goals/g1", title: "Goal 1", updateTime: "2026-01-01T00:00:00Z" }];
  const insights = [
    {
      name: ws + "/insights/i1",
      title: "Insight 1",
      state: "ACTIVE",
      goals: [ws + "/goals/g1"],
      updateTime: "2026-01-01T00:00:00Z",
      etag: "etag-1",
    },
  ];
  const assessment = {
    name: ws + "/assessments/a1",
    title: "Option 1",
    insights: [ws + "/insights/i1"],
    spec: { summary: "Summary 1" },
    solutionSetInfo: { recommendedRank: 1 },
    comparisonData: { axes: [{ risk: { level: "LOW" } }, { scope: { level: "SMALL" } }] },
    updateTime: "2026-01-01T00:00:00Z",
  };

  for (const [firstSec, secondSec] of [
    [30, 120],
    [120, 30],
  ] as const) {
    const db = new Database(":memory:");
    let failCheck = false;
    let failed429 = 0;
    const client = new StitchLoops(
      "AQ.test",
      () => "w",
      () => false,
      (async (url: string) => {
        const path = new URL(url).pathname.slice("/v2alpha/".length);
        if (path === ws) return Response.json(workspace);
        if (path === ws + "/goals") return Response.json({ goals });
        if (path === ws + "/insights") return Response.json({ insights });
        if (path === ws + "/assessments") return Response.json({ assessments: [assessment] });
        if (path === ws + "/assessments/a1") {
          if (failCheck) {
            failed429++;
            return new Response("limited", {
              status: 429,
              headers: { "retry-after": String(firstSec) },
            });
          }
          return Response.json(assessment);
        }
        if (path === ws + "/insights/i1") return Response.json(insights[0]);
        if (path === ws + "/tasks") {
          if (failCheck) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            failed429++;
            return new Response("limited", {
              status: 429,
              headers: { "retry-after": String(secondSec) },
            });
          }
          return Response.json({ tasks: [] });
        }
        throw Error("Unexpected request: " + path);
      }) as unknown as typeof fetch,
    );
    client.bindBackoff(db);

    const board = await client.read(repo);
    const item = board.solutions[0];

    failCheck = true;
    const before = Date.now();
    let caught: unknown;
    try {
      await client.check(repo, board, item);
    } catch (err) {
      caught = err;
    }
    expect(failed429).toBe(2);
    expect(caught).toBeInstanceOf(Refused);
    expect((caught as Refused).status).toBe(429);
    expect((caught as Refused).retryAfterMs).toBe(120_000);
    expect(stitchBackoffUntil(db)).toBeGreaterThanOrEqual(before + 120_000);
  }
});

test("Loops.verifyEach and Loops.verifyParallel select the 429 error with the longest retry deadline", async () => {
  type VerificationHelpers = {
    verifyEach<T>(
      items: readonly T[],
      current: () => boolean,
      check: (item: T) => Promise<boolean>,
    ): Promise<boolean>;
    verifyParallel(checks: readonly Promise<boolean>[]): Promise<boolean>;
  };

  for (const [firstMs, secondMs] of [
    [30_000, 120_000],
    [120_000, 30_000],
  ] as const) {
    const now = Date.now();
    const firstErr = new Refused("Stitch 429 first", 429, firstMs, now);
    const secondErr = new Refused("Stitch 429 second", 429, secondMs, now + 15);
    const expected = firstMs > secondMs ? firstErr : secondErr;

    // Loops.verifyEach
    const eachExample = automaticExample();
    const eachVerifier = eachExample.loops as unknown as VerificationHelpers;
    let caughtEach: unknown;
    try {
      await eachVerifier.verifyEach(
        ["first", "second"],
        () => true,
        async (item) => {
          if (item === "first") throw firstErr;
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw secondErr;
        },
      );
    } catch (err) {
      caughtEach = err;
    }
    expect(caughtEach).toBe(expected);
    expect(stitchBackoffUntil(eachExample.db, now)).toBeGreaterThanOrEqual(now + 120_000);

    // Loops.verifyParallel
    const parallelExample = automaticExample();
    const parallelVerifier = parallelExample.loops as unknown as VerificationHelpers;
    let caughtParallel: unknown;
    try {
      await parallelVerifier.verifyParallel([
        Promise.reject(firstErr),
        new Promise<boolean>((_resolve, reject) => {
          setTimeout(() => reject(secondErr), 15);
        }),
      ]);
    } catch (err) {
      caughtParallel = err;
    }
    expect(caughtParallel).toBe(expected);
    expect(stitchBackoffUntil(parallelExample.db, now)).toBeGreaterThanOrEqual(now + 120_000);
  }
});

test("EXPLAIN QUERY PLAN uses time-window indexes for retryCooldownStmt and claudeLimit cap", () => {
  const { db } = new Queue();
  new LoopDecisions(db, { repos: [repo] });

  const retryPlan = db
    .query<{ detail: string }, [number]>(`
      EXPLAIN QUERY PLAN
      SELECT COUNT(*) AS count, MIN(created) AS earliest
      FROM loop_decisions
      WHERE (key LIKE 'strong:%' OR result LIKE '%http_429%') AND result IS NOT NULL AND created > ?`)
    .all(Date.now() - 5 * 60_000)
    .map((r) => r.detail)
    .join(" | ");
  expect(retryPlan).toContain("SEARCH loop_decisions USING INDEX idx_loop_decisions_created");
  expect(retryPlan).not.toContain("SCAN loop_decisions");

  const claudeLimitPlan = db
    .query<{ detail: string }, [string, number]>(`
      EXPLAIN QUERY PLAN
      SELECT count(*) n
      FROM loop_effects
      WHERE repo=? AND created>?
        AND kind IN ('routine-review','routine-scope','routine-opinion','routine-selection','routine-dependency')
        AND state IN ('sent','unknown') AND json_extract(result,'$.provider') IS NOT 'codex'`)
    .all(repo, Date.now() - 5 * 3600_000)
    .map((r) => r.detail)
    .join(" | ");
  expect(claudeLimitPlan).toContain(
    "SEARCH loop_effects USING INDEX idx_loop_effects_repo_kind_created",
  );
  expect(claudeLimitPlan).not.toContain("SCAN loop_effects");
});

test("retryCooldownKey and routineDelay preserve results on populated and re-initialized databases", () => {
  const dir = mkdtempSync(join(tmpdir(), "stitch-loop-indexes-"));
  const dbPath = join(dir, "loop.sqlite");
  const now = 1_750_000_000_000;
  const hour = 3600_000;
  const policy = {
    claudeLimit: 2,
    ci: "auto" as const,
    selection: "claude" as const,
    opinion: "claude" as const,
    reviewer: "claude" as const,
  };
  const automation: LoopAutomation = { repos: [repo] };

  try {
    // Simulate an existing pre-index database before the new indexes exist.
    const legacyDb = new Database(dbPath);
    legacyDb.run(`
      CREATE TABLE loop_decisions (
        key TEXT PRIMARY KEY, repo TEXT NOT NULL, created INTEGER NOT NULL, evidence TEXT NOT NULL, result TEXT
      );
      CREATE TABLE loop_effects (
        id TEXT PRIMARY KEY, repo TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
        created INTEGER NOT NULL, attempts INTEGER NOT NULL, state TEXT NOT NULL, result TEXT
      );
      CREATE INDEX loop_effects_subject ON loop_effects(repo,kind,subject,created);
      CREATE INDEX loop_effects_kind_created ON loop_effects(kind,created);
    `);

    const decisionRows: [string, string, number, string, string | null][] = [
      ["strong:old", repo, now - 6 * 60_000, "e", '{"action":"WAIT"}'],
      ["strong:null-result", repo, now - 60_000, "e", null],
      ["normal:ok", repo, now - 60_000, "e", '{"action":"WAIT"}'],
      ["strong:recent-1", repo, now - 4 * 60_000, "e", '{"action":"WAIT"}'],
      ["normal:recent-429", repo, now - 2 * 60_000, "e", '{"error":"http_429"}'],
    ];
    for (const row of decisionRows) {
      legacyDb.run("INSERT INTO loop_decisions VALUES(?,?,?,?,?)", row);
    }

    const effectRows: [string, string, string, string, number, number, string, string | null][] = [
      // Outside the 5-hour window: must not count toward claudeLimit.
      ["old-1", repo, "routine-review", `${repo}/1`, now - 5 * hour - 1, 1, "sent", '{"id":"o1"}'],
      // Different repo inside the 5-hour window: must not count toward repo's claudeLimit.
      ["other-repo", "other-app", "routine-review", "other-app/1", now - 1000, 1, "sent", "{}"],
      // Codex provider inside the 5-hour window: must not count toward claudeLimit.
      [
        "codex-1",
        repo,
        "routine-review",
        `${repo}/2`,
        now - 1000,
        1,
        "sent",
        '{"provider":"codex"}',
      ],
      // Retry/refused states: must not count toward claudeLimit.
      ["retry-1", repo, "routine-selection", "s1", now - 1000, 1, "retry", "{}"],
      ["refused-1", repo, "routine-opinion", "o1", now - 1000, 1, "refused", "{}"],
      // Two valid Claude claims within the 5-hour window (one sent, one unknown).
      ["claim-1", repo, "routine-review", `${repo}/3`, now - 4 * hour, 1, "sent", '{"id":"c1"}'],
      ["claim-2", repo, "routine-selection", "s2", now - 1000, 1, "unknown", null],
    ];
    for (const row of effectRows) {
      legacyDb.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,?,?,?)", row);
    }
    legacyDb.close();

    // First initialization on the existing database builds both indexes and returns exact outputs.
    const db1 = new Database(dbPath);
    const decisions1 = new LoopDecisions(db1, automation);
    const effects1 = new LoopEffects(db1);
    const indexes = new Set(
      db1
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index'")
        .all()
        .map((r) => r.name),
    );
    expect(indexes.has("idx_loop_decisions_created")).toBeTrue();
    expect(indexes.has("idx_loop_effects_repo_kind_created")).toBeTrue();
    expect(indexes.has("loop_effects_subject")).toBeTrue();
    expect(indexes.has("loop_effects_kind_created")).toBeTrue();

    const expectedCooldown = `2:${now - 4 * 60_000}`;
    expect(decisions1.retryCooldownKey(now)).toBe(expectedCooldown);
    expect(decisions1.retryCooldownKey(now + 10 * 60_000)).toBe("0");

    const capped1 = effects1.routineDelay(repo, "next-subject", now, true, undefined, policy);
    expect(capped1).toEqual({
      limited: false,
      note: "Se alcanzó el límite local de rutinas de Claude de este proyecto en 5 h.",
    });
    const uncapped1 = effects1.routineDelay(repo, "next-subject", now, true, undefined, {
      ...policy,
      claudeLimit: 3,
    });
    expect(uncapped1).toBeUndefined();
    db1.close();

    // Re-initializing an already-indexed database stays idempotent and returns identical outputs.
    const db2 = new Database(dbPath);
    const decisions2 = new LoopDecisions(db2, automation);
    const effects2 = new LoopEffects(db2);
    expect(decisions2.retryCooldownKey(now)).toBe(expectedCooldown);
    expect(decisions2.retryCooldownKey(now + 10 * 60_000)).toBe("0");
    expect(effects2.routineDelay(repo, "next-subject", now, true, undefined, policy)).toEqual(
      capped1,
    );
    expect(
      effects2.routineDelay(repo, "next-subject", now, true, undefined, {
        ...policy,
        claudeLimit: 3,
      }),
    ).toBeUndefined();
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry_dismissal resets REFUSED and UNKNOWN dismissals to RETRY, clears dismissalErrors, aborts consultations, wakes worker, and re-dismisses to SENT", async () => {
  for (const tc of [
    { name: "REFUSED", error: new Refused("Stitch 400", 400), initialState: "REFUSED" },
    { name: "UNKNOWN", error: new Error("network reset"), initialState: "UNKNOWN" },
  ] as const) {
    const s = automaticExample(discardVote);
    s.source.solutions = [{ ...solution("a"), problem: "Redundant " + tc.name, goals: ["goal"] }];
    s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
    s.api.dismiss = async () => {
      throw tc.error;
    };
    await s.loops.tick();
    const before = s.loops.view();
    expect(before.projects[0].dismissalErrors).toHaveLength(1);
    expect(before.projects[0].dismissalErrors[0].state).toBe(tc.initialState);

    let wakes = 0;
    s.loops.wake = () => {
      wakes++;
    };
    const abortController = new AbortController();
    (s.loops as unknown as { automationAbort?: AbortController }).automationAbort = abortController;

    const form = new URLSearchParams({
      action: "retry_dismissal",
      revision: String(before.revision),
      repo,
      insight: "a",
      confirm: `retry_dismissal:${repo}:a`,
    });
    const res = s.loops.mutate(form);
    expect(res.result).toBe("retried");
    expect(wakes).toBe(1);
    expect(abortController.signal.aborted).toBeTrue();
    expect(res.board?.projects[0].dismissalErrors).toEqual([]);
    const row = s.db
      .query<{ state: string; retry_at: number }, [string]>(
        "SELECT state, retry_at FROM loop_dismissals WHERE insight=?",
      )
      .get("a");
    expect(row).toEqual({ state: "RETRY", retry_at: 0 });

    // Next worker pass re-evaluates and completes dismissal when Stitch accepts it.
    let dismissedCount = 0;
    s.api.dismiss = async () => {
      dismissedCount++;
    };
    await s.loops.tick();
    expect(dismissedCount).toBe(1);
    const after = s.loops.view().projects[0];
    expect(after.dismissalErrors).toEqual([]);
    expect(after.solutions).toEqual([]);
    expect(after.dismissals).toHaveLength(1);
    expect(after.dismissals[0].state).toBe("SENT");
  }
});

test("clear_dismissal marks REFUSED and UNKNOWN dismissals ACKNOWLEDGED, removes alert, preserves history, and keeps LoopDecisions.plan from auto-retrying", async () => {
  const s = automaticExample(discardVote);
  s.source.solutions = [{ ...solution("a"), problem: "Permanently refused", goals: ["goal"] }];
  s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  s.api.dismiss = async () => {
    throw new Refused("Stitch 400", 400);
  };
  await s.loops.tick();
  const before = s.loops.view();
  expect(before.projects[0].dismissalErrors).toHaveLength(1);
  expect(before.projects[0].dismissalErrors[0].state).toBe("REFUSED");

  let wakes = 0;
  s.loops.wake = () => {
    wakes++;
  };
  const form = new URLSearchParams({
    action: "clear_dismissal",
    revision: String(before.revision),
    repo,
    insight: "a",
    confirm: `clear_dismissal:${repo}:a`,
  });
  const res = s.loops.mutate(form);
  expect(res.result).toBe("cleared");
  expect(wakes).toBe(0);
  expect(res.board?.projects[0].dismissalErrors).toEqual([]);
  expect(res.board?.projects[0].dismissals).toHaveLength(1);
  expect(res.board?.projects[0].dismissals[0]).toMatchObject({
    insight: "a",
    state: "ACKNOWLEDGED",
  });

  // Subsequent ticks do not auto-retry the acknowledged refusal and keep alerts empty.
  let dismissCalls = 0;
  s.api.dismiss = async () => {
    dismissCalls++;
  };
  await s.loops.tick();
  expect(dismissCalls).toBe(0);
  const after = s.loops.view().projects[0];
  expect(after.dismissalErrors).toEqual([]);
  expect(after.dismissals[0].state).toBe("ACKNOWLEDGED");
  expect(after.solutions[0].automatic).toContain("Aviso de descarte ocultado.");
});

test("retry_dismissal and clear_dismissal enforce optimistic revision, confirm token, read-only guard, and state checks", async () => {
  const s = automaticExample(discardVote);
  s.source.solutions = [{ ...solution("a"), problem: "Refused insight", goals: ["goal"] }];
  s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  s.api.dismiss = async () => {
    throw new Refused("Stitch 400", 400);
  };
  await s.loops.tick();
  const rev = String(s.loops.view().revision);

  // Invalid confirm token -> invalid
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "retry_dismissal",
        revision: rev,
        repo,
        insight: "a",
        confirm: "wrong",
      }),
    ).result,
  ).toBe("invalid");

  // Missing insight -> invalid
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "clear_dismissal",
        revision: rev,
        repo,
        insight: "",
        confirm: `clear_dismissal:${repo}:`,
      }),
    ).result,
  ).toBe("invalid");

  // Stale revision -> stale
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "retry_dismissal",
        revision: String(Number(rev) + 1),
        repo,
        insight: "a",
        confirm: `retry_dismissal:${repo}:a`,
      }),
    ).result,
  ).toBe("stale");

  // Read-only project -> stale
  s.source.readOnly = true;
  await s.loops.tick();
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "clear_dismissal",
        revision: String(s.loops.view().revision),
        repo,
        insight: "a",
        confirm: `clear_dismissal:${repo}:a`,
      }),
    ).result,
  ).toBe("stale");

  // Restore writable and clear once; second clear returns stale because row is already ACKNOWLEDGED.
  s.source.readOnly = false;
  await s.loops.tick();
  const latestRev = String(s.loops.view().revision);
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "clear_dismissal",
        revision: latestRev,
        repo,
        insight: "a",
        confirm: `clear_dismissal:${repo}:a`,
      }),
    ).result,
  ).toBe("cleared");
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "clear_dismissal",
        revision: latestRev,
        repo,
        insight: "a",
        confirm: `clear_dismissal:${repo}:a`,
      }),
    ).result,
  ).toBe("stale");
});

test("retry_dismissal progresses a retried insight in a multi-insight proposal despite sibling receipts", async () => {
  const s = automaticExample(discardVote);
  const multi = {
    ...solution("a"),
    insights: ["a", "b"],
    problem: "Multi-insight duplicate",
    goals: ["goal"],
  };
  s.source.solutions = [multi];
  s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];
  const initialDismissed: string[] = [];
  s.api.dismiss = async (_r, _b, insight) => {
    initialDismissed.push(insight);
    throw new Refused("Stitch 403", 403);
  };
  await s.loops.tick();
  expect(initialDismissed.toSorted()).toEqual(["a", "b"]);
  const before = s.loops.view();
  expect(before.projects[0].dismissalErrors.map((e) => e.insight).toSorted()).toEqual(["a", "b"]);

  // Retry only insight "a" while sibling "b" remains REFUSED.
  const retryA = s.loops.mutate(
    new URLSearchParams({
      action: "retry_dismissal",
      revision: String(before.revision),
      repo,
      insight: "a",
      confirm: `retry_dismissal:${repo}:a`,
    }),
  );
  expect(retryA.result).toBe("retried");

  let checked = 0;
  const origCheck = s.api.check;
  s.api.check = async (...args) => {
    checked++;
    return origCheck(...args);
  };
  const retriedInsights: string[] = [];
  s.api.dismiss = async (_r, _b, insight) => {
    retriedInsights.push(insight);
  };
  await s.loops.tick();
  expect(checked).toBeGreaterThan(0);
  expect(retriedInsights).toEqual(["a"]);
  const statesAfterA = s.db
    .query<{ insight: string; state: string }, []>(
      "SELECT insight, state FROM loop_dismissals ORDER BY insight",
    )
    .all();
  expect(statesAfterA).toEqual([
    { insight: "a", state: "SENT" },
    { insight: "b", state: "REFUSED" },
  ]);

  // If Stitch still returns the multi-insight proposal because "b" failed, retrying "b"
  // must also execute even though sibling "a" is already SENT.
  s.source.solutions = [multi];
  await s.loops.tick();
  const mid = s.loops.view();
  expect(mid.projects[0].dismissalErrors.map((e) => e.insight)).toEqual(["b"]);
  const retryB = s.loops.mutate(
    new URLSearchParams({
      action: "retry_dismissal",
      revision: String(mid.revision),
      repo,
      insight: "b",
      confirm: `retry_dismissal:${repo}:b`,
    }),
  );
  expect(retryB.result).toBe("retried");

  retriedInsights.length = 0;
  await s.loops.tick();
  expect(retriedInsights).toEqual(["b"]);
  const statesAfterB = s.db
    .query<{ insight: string; state: string }, []>(
      "SELECT insight, state FROM loop_dismissals ORDER BY insight",
    )
    .all();
  expect(statesAfterB).toEqual([
    { insight: "a", state: "SENT" },
    { insight: "b", state: "SENT" },
  ]);
});

test("in-flight dismissals are hidden from recovery controls and reject retry_dismissal/clear_dismissal until settled", async () => {
  const s = automaticExample(discardVote);
  s.source.solutions = [{ ...solution("a"), problem: "Slow dismissal", goals: ["goal"] }];
  s.source.tasks = [{ ...task("other", "COMPLETED"), title: "Proposal a" }];

  let started!: () => void;
  const dismissalStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let rejectDismiss!: (err: Error) => void;
  s.api.dismiss = () => {
    started();
    return new Promise<void>((_resolve, reject) => {
      rejectDismiss = reject;
    });
  };

  const tickPromise = s.loops.tick();
  await dismissalStarted;

  // While api.dismiss() is still running, the UNKNOWN claim must not surface as a failed alert
  // or accept clear_dismissal / retry_dismissal mutations.
  const inflight = s.loops.view();
  expect(inflight.projects[0].dismissalErrors).toEqual([]);
  expect(inflight.projects[0].dismissals).toEqual([]);
  expect(inflight.projects[0].solutions[0].automatic).toContain("Descarte en curso.");

  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "clear_dismissal",
        revision: String(inflight.revision),
        repo,
        insight: "a",
        confirm: `clear_dismissal:${repo}:a`,
      }),
    ).result,
  ).toBe("stale");
  expect(
    s.loops.mutate(
      new URLSearchParams({
        action: "retry_dismissal",
        revision: String(inflight.revision),
        repo,
        insight: "a",
        confirm: `retry_dismissal:${repo}:a`,
      }),
    ).result,
  ).toBe("stale");

  // Once the request fails ambiguously (row stays UNKNOWN), view cache invalidates and
  // the completed UNKNOWN dismissal is exposed and clearable.
  rejectDismiss(new Error("socket hang up"));
  await tickPromise;

  const afterFail = s.loops.view();
  expect(afterFail.projects[0].dismissalErrors).toHaveLength(1);
  expect(afterFail.projects[0].dismissalErrors[0].state).toBe("UNKNOWN");
  expect(afterFail.projects[0].dismissals).toHaveLength(1);
  expect(afterFail.projects[0].dismissals[0].state).toBe("UNKNOWN");

  const cleared = s.loops.mutate(
    new URLSearchParams({
      action: "clear_dismissal",
      revision: String(afterFail.revision),
      repo,
      insight: "a",
      confirm: `clear_dismissal:${repo}:a`,
    }),
  );
  expect(cleared.result).toBe("cleared");
  expect(cleared.board?.projects[0].dismissalErrors).toEqual([]);
  expect(cleared.board?.projects[0].dismissals[0].state).toBe("ACKNOWLEDGED");
});

test("PC offers wait across restarts for every inherited Stitch task in their repo", async () => {
  const { loops, db, source, restart } = example();
  source.tasks = [task("a"), task("b")];
  await loops[loopsInternal.sync](repo);
  expect(pcReviewBlocked(db, repo, 172)).toBeTrue();
  expect(pcReviewBlocked(db, "other", 172)).toBeFalse();
  const next = restart();
  expect(next.occupied(repo)).toBeTrue();
  source.tasks[0].state = "COMPLETED";
  await next[loopsInternal.sync](repo);
  expect(pcReviewBlocked(db, repo, 172)).toBeTrue();
  source.tasks[1].state = "COMPLETED";
  await next[loopsInternal.sync](repo);
  expect(pcReviewBlocked(db, repo, 172)).toBeFalse();
});

test("Loop history ignores unchanged reads and notices task progress with the same count", async () => {
  const { loops, source, api } = example();
  const log = new Activity();
  loops.activity = log;
  source.solutions = [];
  await loops.tick();
  expect(log.snapshot().events).toHaveLength(0);
  source.tasks = [task("one")];
  await loops.tick();
  source.tasks[0].updated++;
  await loops.tick();
  expect(log.snapshot().events).toHaveLength(1);
  source.tasks[0].state = "COMPLETED";
  await loops.tick();
  expect(log.snapshot().events).toHaveLength(2);
  api.read = async () => {
    throw Error("private");
  };
  await loops.tick();
  expect(log.snapshot().events[0].description).toContain("Error al sincronizar tareas de Loop");
});

test("manual Loop history records accepted requests once, even without board changes", async () => {
  const { loops } = example();
  await loops.tick();
  const log = new Activity();
  loops.activity = log;
  expect(loops.requestSync()).toBe("syncing");
  expect(loops.requestSync()).toBe("cooldown");
  expect(loops.mutate(requestPicks("key-a", "key-b")).result).toBe("invalid");
  expect(loops.mutate(requestPicks("key-a")).result).toBe("queued");
  const cancel = new URLSearchParams({ action: "cancel", revision: "0", confirm: "key-a" });
  expect(loops.mutate(cancel).result).toBe("cancelled");
  expect(loops.mutate(cancel).result).toBe("stale");
  await loops.tick();
  expect(log.snapshot().events.map((e) => e.description)).toEqual([
    "Loop · Pedido cancelado",
    "Loop · Pedido en cola",
    "Loop · Sincronización solicitada",
  ]);
});

test("verification and submission errors are visible without reporting a board change on retry", async () => {
  const { loops, api } = example();
  await loops.tick();
  const log = new Activity();
  loops.activity = log;
  expect(loops.change(requestPicks("key-a"))).toBe("queued");
  api.check = async () => {
    throw Error("private");
  };
  await loops.tick();
  expect(log.snapshot().events[0].description).toContain("No se pudo verificar");
  api.check = async () => true;
  api.start = async () => {
    throw Error("private");
  };
  await loops.tick();
  expect(log.snapshot().events[0].description).toContain("Envío sin confirmar");
  await loops.tick();
  expect(log.snapshot().events).toHaveLength(3);
  expect(JSON.stringify(log.snapshot())).not.toContain("private");
  const read = api.read;
  api.read = async () => {
    throw Error("private");
  };
  await loops.tick();
  api.read = read;
  await loops.tick();
  expect(log.snapshot().events[0].description).toContain("Sincronización de Loop restablecida");
  expect(log.snapshot().events).toHaveLength(5);
});

test("local Loop progress does not turn identical remote boards into activity on either worker", async () => {
  for (const project of [repo, ownRepo]) {
    const { db } = new Worker(new Queue()).q;
    const metrics = new Metrics(db);
    registeredProject(db, project, project);
    db.run("INSERT INTO fetched VALUES(?,?)", [project, new Date().toISOString()]);
    db.run("INSERT INTO loop_other_pulls VALUES(?,'[]')", [project]);
    const google = new StitchLoops(
      "fixture",
      (r) => r,
      () => false,
    );
    const source: Board = {
      workspace: project,
      goals: [],
      solutions: [],
      activeInsights: [{ id: "same", title: "A", goals: ["goal"], updated: 10 }],
      tasks: [{ ...task("same"), updated: Date.now() }],
    };
    google.read = async () => structuredClone(source);
    const loops = new Loops(db, [project], google, () => false, metrics, 4, undefined, {
      repos: [project],
      cycle: { google, writer: () => true },
    });
    const log = new Activity();
    loops.activity = log;
    for (let i = 0; i < 3; i++) await loops.tick();
    expect(log.snapshot().events.map((e) => e.description)).toEqual([
      project + " · Tareas de Loop actualizadas",
    ]);
    google.read = async () => {
      throw Error("offline");
    };
    await loops.tick();
    google.read = async () => structuredClone(source);
    await loops.tick();
    expect(log.snapshot().events).toHaveLength(3);
    source.tasks[0].state = "PENDING";
    await loops.tick();
    expect(log.snapshot().events).toHaveLength(4);
    expect(log.snapshot().events[0].description).toContain("Tareas de Loop actualizadas");
  }
});
