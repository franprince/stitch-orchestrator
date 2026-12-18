import { test, expect } from "bun:test";
import { Queue } from "./queue";
import { Loops } from "./loops";
import {
  StitchLoops,
  ownRepo,
  type Board,
  type LoopAPI,
  type LoopTask,
  type Solution,
  WrongProject,
} from "./loop-api";
import { Metrics } from "./metrics";

const ws = "workspaces/w";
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
  keys.forEach((k) => form.append("pick", k));
  return form;
};
const example = () => {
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
  const restart = () => new Loops(db, [repo], api, () => paused, metrics);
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
      if (path === ws + "/insights") return Response.json({ insights: [insight] });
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
  expect(next.tasks[0].pr).toBe(2);
  workspace.repositories[0].config.baseBranch = "main";
  await expect(client.read(ownRepo)).rejects.toThrow(WrongProject);
  duplicate = true;
  await expect(client.read(ownRepo)).rejects.toThrow(WrongProject);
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
  expect(started).toEqual(["a"]);
  expect(loops.capacity()).toMatchObject({ active: 5, pending: 1 });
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
      JSON.stringify({ repo, num, state, updated: "2026-12-18" }),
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
  expect(tasks.map((t) => Boolean(t.archiveKey))).toEqual([
    true,
    false,
    false,
    true,
    false,
    false,
  ]);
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
  expect(next.view().projects[0].solutions).toHaveLength(0);
  db.run("UPDATE fetched SET stamp='2020-01-01'");
  pr(1, "CLOSED");
  expect(next.view().projects[0].tasks[0].archiveKey).toBeUndefined();
});
