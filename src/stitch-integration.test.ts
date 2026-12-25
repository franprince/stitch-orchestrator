import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  ASSESSMENT_TITLE_CONCURRENCY,
  type Board,
  MAX_ASSESSMENT_TITLES,
  Refused,
  StitchContractError,
  StitchLoops,
} from "./loop-api";
import { LoopApps } from "./loop-apps";
import { type CycleConfig, LoopCycle } from "./loop-cycle";
import { fingerprint, LoopEffects } from "./loop-effects";
import { Loops } from "./loops";
import { notifyPolicy } from "./policy";
import { stitchBackoffUntil } from "./stitch";

function makeLoopsDb() {
  return new Database(":memory:");
}

function makeGoogleMock(overrides: Partial<CycleConfig["google"]> = {}): CycleConfig["google"] {
  return {
    read: async () => ({
      workspace: "ws-1",
      goals: [],
      tasks: [],
      solutions: [],
      waiting: [],
      activeInsights: [],
      etags: new Map(),
    }),
    readGoal: async () => ({ id: "g1", title: "Goal 1" }),
    generation: async () => undefined,
    generate: async () => "exec-1",
    assess: async () => {},
    insight: async () => ({ state: "ACTIVE", etag: "e1" }),
    resolve: async () => {},
    dismiss: async () => {},
    readTask: async () => ({
      id: "t1",
      title: "Task",
      state: "COMPLETED",
      goals: ["g1"],
      insights: [],
      updated: 1,
    }),
    message: async () => "workspaces/ws-1/tasks/t1/activities/a1",
    archiveTask: async () => {},
    workspaceBranch: async () => "develop",
    ...overrides,
  };
}

function makeCycle(db: Database, google: CycleConfig["google"]) {
  return new LoopCycle(db, {
    batches: ["nihongo-renshuu"],
    env: { OPENAI_API_KEY: "test" },
    google,
  });
}

function handleAssessmentRequest(
  url: string,
  state: { active: number; peak: number; calls: number },
): Promise<Response> {
  const path = new URL(url).pathname;
  if (path === "/v2alpha/workspaces/ws-1") {
    return Promise.resolve(
      Response.json({
        name: "workspaces/ws-1",
        repositories: [
          {
            url: "https://github.com/franprince/nihongo-renshuu",
            config: { baseBranch: "develop" },
          },
        ],
      }),
    );
  }
  if (path === "/v2alpha/workspaces/ws-1/goals") {
    return Promise.resolve(Response.json({ goals: [] }));
  }
  if (path === "/v2alpha/workspaces/ws-1/insights") {
    return Promise.resolve(Response.json({ insights: [] }));
  }
  if (path === "/v2alpha/workspaces/ws-1/tasks") {
    const tasks = Array.from({ length: 12 }, (_, idx) => ({
      name: `workspaces/ws-1/tasks/t-${idx}`,
      assessment: `a-${idx}`,
      state: "ACTIVE",
      goals: [],
      insights: [],
    }));
    return Promise.resolve(Response.json({ tasks }));
  }
  const aid = path.split("/").pop() ?? "unknown";
  state.calls++;
  state.active++;
  state.peak = Math.max(state.peak, state.active);
  return new Promise((resolve) => {
    setTimeout(() => {
      state.active--;
      resolve(
        Response.json({
          name: `workspaces/ws-1/assessments/${aid}`,
          title: `Title ${aid}`,
          insights: [],
        }),
      );
    }, 10);
  });
}

test("StitchLoops.read bounds missing assessment title fetches to concurrency 4", async () => {
  const state = { active: 0, peak: 0, calls: 0 };
  const api = new StitchLoops(
    "AQ.key",
    () => "ws-1",
    () => false,
    ((url: string) => handleAssessmentRequest(url, state)) as unknown as typeof fetch,
  );

  const board = await api.read("nihongo-renshuu");
  expect(state.calls).toBe(12);
  expect(state.peak).toBe(ASSESSMENT_TITLE_CONCURRENCY);
  expect(board.tasks[0].title).toBe("Title a-0");
  expect(board.tasks[11].title).toBe("Title a-11");
});

test("StitchLoops caps cached assessment titles at MAX_ASSESSMENT_TITLES using LRU eviction", async () => {
  const count = MAX_ASSESSMENT_TITLES + 10;
  let round = 0;
  const requestedIds: string[] = [];
  const request = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/v2alpha/workspaces/ws-1") {
      return Response.json({
        name: "workspaces/ws-1",
        repositories: [
          {
            url: "https://github.com/franprince/nihongo-renshuu",
            config: { baseBranch: "develop" },
          },
        ],
      });
    }
    if (path === "/v2alpha/workspaces/ws-1/goals") {
      return Response.json({ goals: [] });
    }
    if (path === "/v2alpha/workspaces/ws-1/insights") {
      return Response.json({
        insights: [
          { name: "workspaces/ws-1/insights/i-1", state: "ACTIVE", title: "I1", goals: [] },
        ],
      });
    }
    if (path === "/v2alpha/workspaces/ws-1/assessments") {
      const assessments =
        round === 0
          ? Array.from({ length: count }, (_, idx) => ({
              name: `workspaces/ws-1/assessments/a-${idx}`,
              title: `T-${idx}`,
              insights: [],
            }))
          : [];
      round++;
      return Response.json({ assessments });
    }
    if (path === "/v2alpha/workspaces/ws-1/tasks") {
      return Response.json({
        tasks: [
          {
            name: "workspaces/ws-1/tasks/t-old",
            assessment: "a-0",
            state: "ACTIVE",
            goals: [],
            insights: [],
          },
          {
            name: "workspaces/ws-1/tasks/t-new",
            assessment: `a-${count - 1}`,
            state: "ACTIVE",
            goals: [],
            insights: [],
          },
        ],
      });
    }
    const aid = path.split("/").pop() ?? "";
    requestedIds.push(aid);
    return Response.json({ name: path.slice(9), title: "Fetched", insights: [] });
  }) as unknown as typeof fetch;

  const api = new StitchLoops(
    "AQ.key",
    () => "ws-1",
    () => false,
    request,
  );
  await api.read("nihongo-renshuu");
  await api.read("nihongo-renshuu");
  expect(requestedIds).toEqual(["a-0"]);
});

test("StitchLoops caches ETags, sends If-None-Match, and reuses cached JSON on 304", async () => {
  const seenIfNoneMatch: Array<string | undefined> = [];
  let goalsCalls = 0;
  const request = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (path === "/v2alpha/workspaces/ws-1") {
      return Response.json({
        name: "workspaces/ws-1",
        repositories: [
          {
            url: "https://github.com/franprince/nihongo-renshuu",
            config: { baseBranch: "develop" },
          },
        ],
      });
    }
    if (path === "/v2alpha/workspaces/ws-1/goals") {
      goalsCalls++;
      seenIfNoneMatch.push(headers["If-None-Match"]);
      if (goalsCalls === 1) {
        return new Response(
          JSON.stringify({
            goals: [{ name: "workspaces/ws-1/goals/g-1", title: "Cached Goal" }],
          }),
          { status: 200, headers: { ETag: '"etag-goals-1"' } },
        );
      }
      return new Response(null, { status: 304 });
    }
    if (path === "/v2alpha/workspaces/ws-1/insights") {
      return Response.json({ insights: [] });
    }
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  const api = new StitchLoops(
    "AQ.key",
    () => "ws-1",
    () => false,
    request,
  );
  const first = await api.read("nihongo-renshuu");
  const second = await api.read("nihongo-renshuu");

  expect(seenIfNoneMatch).toEqual([undefined, '"etag-goals-1"']);
  expect(first.goals[0].title).toBe("Cached Goal");
  expect(second.goals[0].title).toBe("Cached Goal");
});

test("StitchLoops GET 429 throws Refused with Retry-After and records shared loop_backoff via Loops.sync", async () => {
  const request = (async () =>
    new Response("too many", {
      status: 429,
      headers: { "Retry-After": "90" },
    })) as unknown as typeof fetch;

  const api = new StitchLoops(
    "AQ.key",
    () => "ws-1",
    () => false,
    request,
  );
  let captured: unknown;
  try {
    await api.read("nihongo-renshuu");
  } catch (err) {
    captured = err;
  }
  expect(captured).toBeInstanceOf(Refused);
  expect((captured as Refused).status).toBe(429);
  expect((captured as Refused).retryAfterMs).toBe(90_000);

  const db = makeLoopsDb();
  const before = Date.now();
  const loops = new Loops(db, ["nihongo-renshuu"], api, () => false);
  await loops.tick();
  const until = stitchBackoffUntil(db, before);
  expect(until).toBeGreaterThanOrEqual(before + 90_000);
});

test("StitchLoops throws StitchContractError with structured code and preserved message", async () => {
  const request = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/v2alpha/workspaces/ws-1") {
      return Response.json({
        name: "workspaces/ws-1",
        repositories: [
          {
            url: "https://github.com/franprince/nihongo-renshuu",
            config: { baseBranch: "develop" },
          },
        ],
      });
    }
    if (path === "/v2alpha/workspaces/ws-1/goals") {
      return Response.json({
        goals: [{ name: "workspaces/ws-1/goals/g-1", title: "Bad", health: 99 }],
      });
    }
    if (path === "/v2alpha/workspaces/ws-1/insights") {
      return Response.json({ insights: [] });
    }
    return Response.json({ tasks: [] });
  }) as unknown as typeof fetch;

  const api = new StitchLoops(
    "AQ.key",
    () => "ws-1",
    () => false,
    request,
  );
  let captured: unknown;
  try {
    await api.read("nihongo-renshuu");
  } catch (err) {
    captured = err;
  }
  expect(captured).toBeInstanceOf(StitchContractError);
  expect((captured as StitchContractError).code).toBe("invalid_goal_health");
  expect((captured as StitchContractError).message).toBe("Invalid goal health");
});

test("LoopEffects marks permanent 4xx Refused as terminal refused and keeps 429 as retry", async () => {
  const db = makeLoopsDb();
  const effects = new LoopEffects(db);
  let calls400 = 0;
  let calls404 = 0;
  let calls422 = 0;
  let calls429 = 0;

  const r400 = await effects.once("nihongo-renshuu", "assess", "s-400", "rev", async () => {
    calls400++;
    throw new Refused("Stitch 400", 400);
  });
  const r400Repeat = await effects.once("nihongo-renshuu", "assess", "s-400", "rev", async () => {
    calls400++;
  });
  const r404 = await effects.once("nihongo-renshuu", "assess", "s-404", "rev", async () => {
    calls404++;
    throw new Refused("Stitch 404", 404);
  });
  const r422 = await effects.once("nihongo-renshuu", "assess", "s-422", "rev", async () => {
    calls422++;
    throw new Refused("Stitch 422", 422);
  });
  const r429 = await effects.once("nihongo-renshuu", "assess", "s-429", "rev", async () => {
    calls429++;
    throw new Refused("Stitch 429", 429);
  });

  expect(r400.state).toBe("refused");
  expect(r400Repeat.state).toBe("refused");
  expect(r400.result).toBe(JSON.stringify({ status: 400 }));
  expect(r404.state).toBe("refused");
  expect(r422.state).toBe("refused");
  expect(r429.state).toBe("retry");
  expect(calls400).toBe(1);
  expect(calls404).toBe(1);
  expect(calls422).toBe(1);
  expect(calls429).toBe(1);
});

test("LoopCycle surfaces refused assess and generate receipts as errors without re-queuing", async () => {
  const db = makeLoopsDb();
  let assessCalls = 0;
  let generateCalls = 0;
  const google = makeGoogleMock({
    assess: async () => {
      assessCalls++;
      throw new Refused("Stitch 400", 400);
    },
    generate: async () => {
      generateCalls++;
      throw new Refused("Stitch 422", 422);
    },
    insight: async () => ({ state: "ACTIVE", etag: "etag-1" }),
    read: async () => ({
      workspace: "ws-1",
      goals: [{ id: "g-gen", title: "Gen Goal" }],
      tasks: [],
      solutions: [],
      waiting: [],
      activeInsights: [],
      etags: new Map(),
    }),
  });
  const cycle = makeCycle(db, google);
  const board: Board = {
    workspace: "ws-1",
    goals: [
      { id: "g-assess", title: "Assess Goal" },
      { id: "g-gen", title: "Gen Goal" },
    ],
    tasks: [],
    solutions: [],
    waiting: [{ id: "i-1", title: "Waiting", goals: ["g-assess"], updated: 1 }],
    activeInsights: [{ id: "i-1", title: "Waiting", goals: ["g-assess"], updated: 1 }],
    etags: new Map([["i-1", "etag-1"]]),
  };
  const ctx = {
    claimReview: () => true,
    repo: "nihongo-renshuu",
    board,
    tasks: [],
    rows: [],
    history: [],
    current: () => true,
  };

  await cycle.advance(ctx);
  await cycle.advance(ctx);

  expect(assessCalls).toBe(1);
  expect(generateCalls).toBe(1);
  expect(board.goals[0].progress).toBe("Stitch rechazó la solicitud.");
  expect(board.goals[0].progressTone).toBe("error");
  expect(board.goals[1].progress).toBe("Stitch rechazó la solicitud.");
  expect(board.goals[1].progressTone).toBe("error");
});

test("loop_approvals persists across LoopCycle restart and rejects stale base, task, or expired TTL", () => {
  const db = makeLoopsDb();
  const google = makeGoogleMock();
  const first = makeCycle(db, google);
  const board: Board = {
    workspace: "ws-1",
    goals: [],
    solutions: [],
    etags: new Map([["i-1", "e-1"]]),
    tasks: [
      {
        id: "t-1",
        title: "PR task",
        assessment: "a-1",
        state: "COMPLETED",
        goals: ["g-1"],
        insights: ["i-1"],
        updated: 100,
        pr: 42,
      },
    ],
  };
  const taskHash = fingerprint(board.workspace, "t-1", "a-1", 100, "COMPLETED", 42, [
    ["i-1", "e-1"],
  ]);
  const now = Date.now();
  db.run("INSERT OR REPLACE INTO loop_approvals(key,base,task,at) VALUES(?,?,?,?)", [
    "nihongo-renshuu/42/sha-1",
    "base-a",
    taskHash,
    now,
  ]);
  expect(first.admitted(board, "nihongo-renshuu", 42, "sha-1", "base-a")).toBe(true);

  const restarted = makeCycle(db, google);
  expect(restarted.admitted(board, "nihongo-renshuu", 42, "sha-1", "base-a")).toBe(true);
  expect(restarted.admitted(board, "nihongo-renshuu", 42, "sha-1", "base-b")).toBe(false);

  const changedBoard: Board = {
    ...board,
    tasks: [{ ...board.tasks[0], updated: 200 }],
  };
  expect(restarted.admitted(changedBoard, "nihongo-renshuu", 42, "sha-1", "base-a")).toBe(false);

  db.run("UPDATE loop_approvals SET at=? WHERE key=?", [now - 900_001, "nihongo-renshuu/42/sha-1"]);
  expect(restarted.admitted(board, "nihongo-renshuu", 42, "sha-1", "base-a")).toBe(false);
});

test("LoopApps.workspaceFor prefers configured workspace over imported workspace", () => {
  const db = makeLoopsDb();
  db.run("CREATE TABLE loop_imports(repo TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE)");
  db.run("INSERT INTO loop_imports(repo, workspace) VALUES(?, ?)", ["imported-app", "ws-imported"]);
  db.run("INSERT INTO loop_imports(repo, workspace) VALUES(?, ?)", [
    "configured-app",
    "ws-shadowed",
  ]);
  const apps = new LoopApps(
    db,
    ["configured-app"],
    (repo) => (repo === "configured-app" ? "ws-configured" : ""),
    () => false,
    "AQ.key",
  );

  expect(apps.workspaceFor("configured-app")).toBe("ws-configured");
  expect(apps.workspaceFor("imported-app")).toBe("ws-imported");
  expect(apps.workspaceFor("unknown-app")).toBe("");
});

test("notifyPolicy records loop_backoff on 429 and skips requests while cooldown is active", async () => {
  const db = makeLoopsDb();
  const now = 3_000_000;
  let calls = 0;
  const request = (async () => {
    calls++;
    return new Response("limited", {
      status: 429,
      headers: { "Retry-After": "180" },
    });
  }) as unknown as typeof fetch;

  const first = await notifyPolicy(db, "nihongo-renshuu", "ws-1", "AQ.key", request, now);
  expect(first).toBe("retry");
  expect(stitchBackoffUntil(db, now)).toBe(now + 180_000);
  expect(calls).toBe(1);

  const second = await notifyPolicy(db, "nihongo-renshuu", "ws-1", "AQ.key", request, now + 60_000);
  expect(second).toBe("pending");
  expect(calls).toBe(1);
});
