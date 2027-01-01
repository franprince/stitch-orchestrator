import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { API } from "./github";
import {
  ASSESSMENT_TITLE_CONCURRENCY,
  type Board,
  type LoopAPI,
  type LoopTask,
  MAX_ASSESSMENT_TITLES,
  Refused,
  StitchContractError,
  StitchLoops,
} from "./loop-api";
import { LoopApps } from "./loop-apps";
import { LoopDecisions } from "./loop-automation";
import { type CycleConfig, LoopCycle } from "./loop-cycle";
import { LoopRegressions } from "./loop-regression";
import { LoopReview } from "./loop-review";
import { Loops } from "./loops";
import { notifyPolicy, syncPolicies } from "./policy";
import { fingerprint, LoopEffects } from "./review/receipts";
import { recordStitchBackoff, stitchBackoffUntil } from "./stitch";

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
    writer: (r) => r === "nihongo-renshuu",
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

function makeApprovalHandoffFixture() {
  const repo = "sample-app";
  const base = "b".repeat(40);
  const head = "a".repeat(40);
  const pr = {
    number: 8,
    state: "open",
    draft: false,
    merged: false,
    labels: [],
    changed_files: 2,
    additions: 2,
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
    {
      filename: "src/calc.test.ts",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: '@@ -0,0 +1 @@\n+test("zero", () => expect(calc(0)).toBe(1));',
    },
  ];
  const client: API = async (path) => {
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
  const request = (async () =>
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
              text: JSON.stringify({ verdict: "approve", path: "", reason: "OK" }),
            },
          ],
        },
      ],
    })) as unknown as typeof fetch;
  const task: LoopTask = {
    id: "t-1",
    title: "PR task",
    assessment: "a-1",
    state: "COMPLETED",
    goals: ["g-1"],
    insights: ["i-1"],
    updated: 100,
    pr: 8,
  };
  const board: Board = {
    workspace: "ws-1",
    goals: [{ id: "g-1", title: "Goal 1", health: 2 }],
    solutions: [],
    activeInsights: [{ id: "i-1", title: "Bug", goals: ["g-1"], updated: 1 }],
    etags: new Map([["i-1", "e-1"]]),
    tasks: [task],
  };
  const row = {
    repo,
    num: 8,
    title: task.title,
    state: "OPEN",
    base: "develop",
    sha: head,
    draft: false,
    reviewed: false,
    modified: false,
    rejected: false,
    scope: { status: "ok" as const },
    updated: "2026-12-12",
  };
  const google = makeGoogleMock({
    insight: async () => ({ state: "ACTIVE", etag: "e-1" }),
    readTask: async () => structuredClone(task),
  });
  return { repo, base, head, pr, client, request, task, board, row, google };
}

test("loop_approvals is persisted by LoopCycle.advance handoff, survives restart, and rejects stale base, task, or expired TTL", async () => {
  const db = makeLoopsDb();
  const f = makeApprovalHandoffFixture();
  const config: CycleConfig = {
    writer: (r) => r === f.repo,
    env: { OPENAI_API_KEY: "test" },
    client: () => f.client,
    request: f.request,
    google: f.google,
  };
  const first = new LoopCycle(db, config);
  await first.advance({
    claimReview: () => true,
    repo: f.repo,
    board: f.board,
    tasks: [f.task],
    rows: [f.row],
    history: [],
    current: () => true,
  });

  const saved = db
    .query<{ base: string; task: string; at: number }, [string]>(
      "SELECT base, task, at FROM loop_approvals WHERE key=?",
    )
    .get(`${f.repo}/8/${f.head}`);
  expect(saved?.base).toBe(f.base);

  const restarted = new LoopCycle(db, config);
  expect(restarted.admitted(f.board, f.repo, 8, f.head, f.base)).toBe(true);
  expect(restarted.admitted(f.board, f.repo, 8, f.head, "c".repeat(40))).toBe(false);

  const changedBoard: Board = {
    ...f.board,
    tasks: [{ ...f.task, updated: 200 }],
  };
  expect(restarted.admitted(changedBoard, f.repo, 8, f.head, f.base)).toBe(false);

  db.run("UPDATE loop_approvals SET at=? WHERE key=?", [
    Date.now() - 900_001,
    `${f.repo}/8/${f.head}`,
  ]);
  expect(restarted.admitted(f.board, f.repo, 8, f.head, f.base)).toBe(false);
});

test("syncPolicies skips read-only imported workspaces and already-sent policies without posting", async () => {
  const db = makeLoopsDb();
  db.run(
    "CREATE TABLE policies(repo TEXT,workspace TEXT,version INTEGER,state TEXT,PRIMARY KEY(repo,workspace,version))",
  );
  db.run("INSERT INTO policies VALUES('sent-app','ws-sent',3,'sent')");
  const configuredMap: Record<string, string> = {
    "configured-app": "ws-configured",
    "sent-app": "ws-sent",
  };
  const importedMap: Record<string, string> = {
    "writable-import": "ws-writable",
    "readonly-main": "ws-main",
    "readonly-empty": "ws-empty",
  };
  const branches: Record<string, string> = {
    "writable-import": "develop",
    "readonly-main": "main",
    "readonly-empty": "",
  };
  const posted: string[] = [];
  const verified: string[] = [];
  const request = (async (url: string) => {
    posted.push(new URL(url).pathname);
    return Response.json({});
  }) as unknown as typeof fetch;

  await syncPolicies({
    db,
    repos: ["sent-app", "configured-app", "writable-import", "readonly-main", "readonly-empty"],
    configuredWorkspace: (repo) => configuredMap[repo] ?? "",
    importedWorkspace: (repo) => importedMap[repo] ?? "",
    verifyImportedWritable: async (repo) => {
      verified.push(repo);
      return branches[repo] === "develop";
    },
    token: "AQ.key",
    stopped: () => false,
    request,
    now: 5_000_000,
  });

  expect(verified).toEqual(["writable-import", "readonly-main", "readonly-empty"]);
  expect(posted).toEqual([
    "/v2alpha/workspaces/ws-configured/contexts",
    "/v2alpha/workspaces/ws-writable/contexts",
  ]);
});

test("Loops.tick skips polling all repositories while shared loop_backoff is active", async () => {
  const db = makeLoopsDb();
  recordStitchBackoff(db, Date.now(), 3_600_000);
  let reads = 0;
  const api: LoopAPI = {
    read: async () => {
      reads++;
      return { workspace: "ws", goals: [], solutions: [], tasks: [] };
    },
    check: async () => true,
    start: async () => {
      throw Error("unexpected start");
    },
  };
  const loops = new Loops(db, ["app-1", "app-2", "app-3", "app-4"], api, () => false);
  await loops.tick();
  expect(reads).toBe(0);
});

test("LoopEffects.once honors Retry-After on 429, records loop_backoff, and prevents premature retry", async () => {
  const db = makeLoopsDb();
  const effects = new LoopEffects(db);
  let calls = 0;
  const before = Date.now();
  const first = await effects.once("nihongo-renshuu", "assess", "s-ra", "rev", async () => {
    calls++;
    throw new Refused("Stitch 429", 429, 1_800_000);
  });
  expect(first.state).toBe("retry");
  expect(
    effects.receipt("nihongo-renshuu", "assess", "s-ra", "rev")?.retry_at,
  ).toBeGreaterThanOrEqual(before + 1_800_000);
  expect(stitchBackoffUntil(db, before)).toBeGreaterThanOrEqual(before + 1_800_000);

  db.run("UPDATE loop_effects SET created=? WHERE kind='assess' AND subject='s-ra'", [
    before - 10 * 60_000,
  ]);
  const second = await effects.once("nihongo-renshuu", "assess", "s-ra", "rev", async () => {
    calls++;
  });
  expect(second.state).toBe("retry");
  expect(calls).toBe(1);
});

test("LoopDecisions persists dismissal 429 retry_at across restart and hides RETRY from allDismissals", () => {
  const db = makeLoopsDb();
  const now = 10_000_000;
  const decisions = new LoopDecisions(db, { repos: ["app-1"] });
  expect(decisions.claimDismissal("app-1", "ws-1", "i-1", "dup", "Title", ["g-1"])).toBe(true);
  decisions.finishDismissal("ws-1", "i-1", "RETRY", now + 600_000);
  expect(decisions.allDismissals().size).toBe(0);

  const restarted = new LoopDecisions(db, { repos: ["app-1"] });
  expect(restarted.dismissalRetryAt("ws-1", "i-1")).toBe(now + 600_000);
  expect(
    restarted.plan(
      "app-1",
      { workspace: "ws-1", goals: [], solutions: [], tasks: [] },
      [],
      [
        {
          id: "s-1",
          key: "k-1",
          title: "Title",
          summary: "",
          problem: "Title",
          goals: ["g-1"],
          insights: ["i-1"],
          updated: 1,
          advice: { verdict: "reject", reason: "dup" },
        },
      ],
      now + 60_000,
    ),
  ).toMatchObject({
    action: "wait",
    reason: "Stitch limitó los pedidos. Se volverá a verificar el descarte.",
  });

  restarted.clearDismissalRetries("app-1");
  expect(restarted.dismissalRetryAt("ws-1", "i-1")).toBe(0);
});

test("LoopReview surfaces terminal refused receipts for fix, repair-followup, and ci-completion", async () => {
  const f = makeApprovalHandoffFixture();
  const subject = `${f.board.workspace}/${f.task.id}`;
  const requestKey = fingerprint(8, f.head);
  const cases: Array<{ kind: string; revision: string; taskState: string; expected: string }> = [
    {
      kind: "fix",
      revision: requestKey,
      taskState: "COMPLETED",
      expected: "Stitch rechazó la solicitud.",
    },
    {
      kind: "ci-completion",
      revision: requestKey,
      taskState: "FAILED",
      expected: "Stitch rechazó la solicitud.",
    },
  ];
  for (const tc of cases) {
    const db = makeLoopsDb();
    new LoopRegressions(db);
    const effects = new LoopEffects(db);
    await effects.once(f.repo, tc.kind, subject, tc.revision, async () => {
      throw new Refused("Stitch 400", 400);
    });
    const review = new LoopReview(db, effects, {
      writer: (r) => r === f.repo,
      env: { OPENAI_API_KEY: "test" },
      client: () => f.client,
      request: f.request,
    });
    const result = await review.inspect(
      f.repo,
      f.board,
      { ...f.task, state: tc.taskState },
      f.row,
      false,
      () => true,
      async () => true,
      { claimRefresh: () => false },
    );
    expect(result.note).toBe(tc.expected);
  }

  const clarifyDb = makeLoopsDb();
  new LoopRegressions(clarifyDb);
  const clarifyEffects = new LoopEffects(clarifyDb);
  const fixId = fingerprint(f.repo, "fix", subject, requestKey);
  clarifyDb.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent','message')", [
    fixId,
    f.repo,
    "fix",
    subject,
    Date.now() - 20 * 60_000,
  ]);
  await clarifyEffects.once(f.repo, "repair-followup", subject, "once", async () => {
    throw new Refused("Stitch 400", 400);
  });
  const clarifyReview = new LoopReview(clarifyDb, clarifyEffects, {
    writer: (r) => r === f.repo,
    env: {
      OPENAI_API_KEY: "test",
      SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "routine-1",
      SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "token-1",
    },
    client: () => f.client,
    request: f.request,
  });
  const clarifyResult = await clarifyReview.inspect(
    f.repo,
    f.board,
    { ...f.task, state: "COMPLETED", updated: Date.now() - 16 * 60_000, outcome: "Done" },
    { ...f.row, scope: { status: "sensitive" as const, reason: "protected file" } },
    false,
    () => true,
    async () => true,
    { claimRefresh: () => false },
  );
  expect(clarifyResult.note).toBe("Stitch rechazó la solicitud.");
});

test("assessment title lookup 429 aborts remaining fetches, records loop_backoff, and stops next poll", async () => {
  let titleCalls = 0;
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
    if (path === "/v2alpha/workspaces/ws-1/goals") return Response.json({ goals: [] });
    if (path === "/v2alpha/workspaces/ws-1/insights") return Response.json({ insights: [] });
    if (path === "/v2alpha/workspaces/ws-1/tasks") {
      const tasks = Array.from({ length: 12 }, (_, idx) => ({
        name: `workspaces/ws-1/tasks/t-${idx}`,
        assessment: `a-${idx}`,
        state: "ACTIVE",
        goals: [],
        insights: [],
      }));
      return Response.json({ tasks });
    }
    titleCalls++;
    return new Response("too many", { status: 429, headers: { "Retry-After": "3600" } });
  }) as unknown as typeof fetch;

  const db = makeLoopsDb();
  const api = new StitchLoops(
    "AQ.key",
    () => "ws-1",
    () => false,
    request,
  );
  const loops = new Loops(db, ["nihongo-renshuu"], api, () => false);
  const before = Date.now();
  await loops.tick();
  const firstCycleCalls = titleCalls;
  await loops.tick();

  expect(firstCycleCalls).toBeGreaterThanOrEqual(1);
  expect(firstCycleCalls).toBeLessThanOrEqual(ASSESSMENT_TITLE_CONCURRENCY);
  expect(titleCalls).toBe(firstCycleCalls);
  expect(stitchBackoffUntil(db, before)).toBeGreaterThanOrEqual(before + 3_599_000);
});

test("notifyPolicy and syncPolicies recheck cooldown, pause, and import removal after verifyWritable", async () => {
  let posts = 0;
  const request = (async () => {
    posts++;
    return Response.json({});
  }) as unknown as typeof fetch;

  // Cooldown activated during verifyWritable
  const db1 = makeLoopsDb();
  const t0 = 5_000_000;
  const r1 = await notifyPolicy(db1, "app-1", "ws-1", "AQ.key", {
    request,
    now: t0,
    verifyWritable: async () => {
      recordStitchBackoff(db1, t0, 600_000);
      return true;
    },
    canSend: () => true,
  });
  expect(r1).toBe("pending");
  expect(posts).toBe(0);
  expect(db1.query("SELECT * FROM policies").all()).toEqual([]);

  // Repo paused during verifyWritable
  const db2 = makeLoopsDb();
  let paused = false;
  await syncPolicies({
    db: db2,
    repos: ["app-2"],
    configuredWorkspace: () => "",
    importedWorkspace: () => "ws-2",
    verifyImportedWritable: async () => {
      paused = true;
      return true;
    },
    token: "AQ.key",
    stopped: () => paused,
    request,
    now: t0,
  });
  expect(posts).toBe(0);
  expect(db2.query("SELECT * FROM policies").all()).toEqual([]);

  // Import removed during verifyWritable
  const db3 = makeLoopsDb();
  let importedWs = "ws-3";
  await syncPolicies({
    db: db3,
    repos: ["app-3"],
    configuredWorkspace: () => "",
    importedWorkspace: () => importedWs,
    verifyImportedWritable: async () => {
      importedWs = "";
      return true;
    },
    token: "AQ.key",
    stopped: () => false,
    request,
    now: t0,
  });
  expect(posts).toBe(0);
  expect(db3.query("SELECT * FROM policies").all()).toEqual([]);
});

test("HTTP 410 and 415 writes become terminal refused receipts while 408 stays unknown", async () => {
  const db = makeLoopsDb();
  const effects = new LoopEffects(db);
  const statuses = [410, 415, 408];
  const results: string[] = [];
  for (const status of statuses) {
    const api = new StitchLoops(
      "AQ.key",
      () => "ws-1",
      () => false,
      (async () => new Response("err", { status })) as unknown as typeof fetch,
    );
    const receipt = await effects.once("nihongo-renshuu", "assess", `s-${status}`, "r1", () =>
      api.assess(
        "nihongo-renshuu",
        { workspace: "ws-1", goals: [], solutions: [], tasks: [] },
        "i-1",
      ),
    );
    results.push(receipt.state);
  }
  expect(results).toEqual(["refused", "refused", "unknown"]);
});

test("malformed workspace collection envelopes throw StitchContractError instead of TypeError", async () => {
  const payloads: Array<{ body: unknown; code: string }> = [
    { body: { workspaces: "bad" }, code: "invalid_collection" },
    { body: { workspaces: [null] }, code: "invalid_collection" },
    { body: null, code: "invalid_response" },
  ];
  const codes: string[] = [];
  for (const item of payloads) {
    const api = new StitchLoops(
      "AQ.key",
      () => "ws-1",
      () => false,
      (async () => Response.json(item.body)) as unknown as typeof fetch,
    );
    const caught = await api.workspaces().catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(StitchContractError);
    codes.push((caught as StitchContractError).code);
  }
  expect(codes).toEqual(["invalid_collection", "invalid_collection", "invalid_response"]);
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

  const first = await notifyPolicy(db, "nihongo-renshuu", "ws-1", "AQ.key", { request, now });
  expect(first).toBe("retry");
  expect(stitchBackoffUntil(db, now)).toBe(now + 180_000);
  expect(calls).toBe(1);

  const second = await notifyPolicy(db, "nihongo-renshuu", "ws-1", "AQ.key", {
    request,
    now: now + 60_000,
  });
  expect(second).toBe("pending");
  expect(calls).toBe(1);
});

test("a concurrent workspace failure cannot hide a 429 or let other pages start", async () => {
  const repo = "nihongo-renshuu";
  const db = makeLoopsDb();
  const release = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  let requests = 0;
  const request = (async (url: string) => {
    requests++;
    const path = new URL(url).pathname;
    if (path.endsWith("/goals"))
      return new Response("", { status: 429, headers: { "Retry-After": "90" } });
    if (path.endsWith("/ws")) return new Response("", { status: 503 });
    if (path.endsWith("/tasks") && !url.includes("pageToken=")) {
      received.resolve();
      await release.promise;
      return Response.json({ nextPageToken: "two" });
    }
    return Response.json({});
  }) as typeof fetch;
  const apps = new LoopApps(
    db,
    [repo],
    () => "ws",
    () => false,
    "token",
    request,
  );
  const loops = new Loops(db, [repo], apps.api, () => false);
  const before = Date.now();
  const tick = loops.tick();
  await received.promise;
  await Bun.sleep(0);
  const deadline = stitchBackoffUntil(db);
  release.resolve();
  await tick;
  await loops.tick();
  expect(deadline).toBeGreaterThanOrEqual(before + 90000);
  expect(stitchBackoffUntil(db)).toBe(deadline);
  expect(requests).toBe(4);
});

test("malformed nested task and activity values raise StitchContractError", async () => {
  const repo = "nihongo-renshuu";
  const board: Board = { workspace: "ws", goals: [], tasks: [], solutions: [] };
  for (const artifacts of [{}, [null], [{ pullRequest: { url: 123 } }]]) {
    const request = (async (_url: string) =>
      Response.json({ name: "t", artifacts })) as typeof fetch;
    const api = new StitchLoops(
      "mock",
      () => "ws",
      () => false,
      request,
    );
    await expect(api.readTask(repo, board, "t")).rejects.toBeInstanceOf(StitchContractError);
  }
  const request = (async (_url: string) => Response.json({ name: 123 })) as typeof fetch;
  const api = new StitchLoops(
    "mock",
    () => "ws",
    () => false,
    request,
  );
  await expect(api.message(repo, board, "t", "test")).rejects.toBeInstanceOf(StitchContractError);
});

test("only suggestion dismissals keep their own cooldown and shared waits block subsequent writes", async () => {
  const db = makeLoopsDb();
  let calls = 0;
  const request = (async (_url: string) => {
    calls++;
    return new Response("", { status: 429, headers: { "Retry-After": "300" } });
  }) as typeof fetch;
  const api = new StitchLoops(
    "mock",
    () => "ws",
    () => false,
    request,
  );
  api.bindBackoff(db);
  const board: Board = { workspace: "ws", goals: [], tasks: [], solutions: [] };
  await expect(api.dismiss("repo", board, "i", "dup", "suggestion")).rejects.toBeInstanceOf(
    Refused,
  );
  expect(stitchBackoffUntil(db)).toBe(0);
  await expect(api.dismiss("repo", board, "j", "closed")).rejects.toBeInstanceOf(Refused);
  const deadline = stitchBackoffUntil(db);
  expect(deadline).toBeGreaterThan(Date.now());
  await expect(api.message("repo", board, "t", "update")).rejects.toBeInstanceOf(Refused);
  expect(stitchBackoffUntil(db)).toBe(deadline);
  expect(calls).toBe(2);
});
