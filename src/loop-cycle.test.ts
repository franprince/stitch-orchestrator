import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { inspectSource } from "./candidate";
import { sensitivePatch } from "./eligibility";
import { checkRun, commitsWithRollup, rollup } from "./fixtures/ci-rollup";
import { registeredProject } from "./fixtures/project";
import { type API, GitHubError, selectionAPI } from "./github";
import {
  type Board,
  type Generation,
  type Goal,
  type LoopAPI,
  type LoopTask,
  ownRepo,
  Refused,
  StitchLoops,
} from "./loop-api";
import { LoopApps } from "./loop-apps";
import { confirmChecks, pendingChecks, requestChecks } from "./loop-checks";
import { loopCI } from "./loop-ci";
import { type CycleConfig, LoopCycle } from "./loop-cycle";
import { LoopReview } from "./loop-review";
import { Loops } from "./loops";
import { loopFallback } from "./managed-ci";
import { Metrics } from "./metrics";
import { prBlocks, savePRBlock } from "./pr-blocks";
import { hasReviewTurn, ProjectBatch } from "./project-batch";
import { batchState } from "./project-evidence";
import { occupiedSlots, projectUsage, recordTasks } from "./project-planner";
import { Queue } from "./queue";
import { ReviewControls } from "./quota";
import { AstraScope } from "./review/astra-scope";
import { LoopBudget, loopBudget } from "./review/loop-budget";
import { prepareReview } from "./review/primary-review";
import { fingerprint, LoopEffects, routineActivity } from "./review/receipts";
import { remoteReviewTimeout } from "./review/review-report";
import { selectWithRoutine } from "./review/selection";
import { confirmRoutine, routineReview, triggerRoutine } from "./review/sessions";
import { claimCodex, completeCodex } from "./review/workstation";
import { fromGitHub } from "./review-patch";
import { stitchBackoffUntil } from "./stitch";
import { type Batch, Worker } from "./worker";
import { bindRole } from "./worker-role";

const repo = "sample-app",
  base = "b".repeat(40),
  head = "a".repeat(40);
const issue = { id: "i", title: "Bug", goals: ["g"], updated: 1 };
function fixture() {
  const { db } = new Queue();
  const metrics = new Metrics(db);
  const events: string[] = [];
  const messages: string[] = [];
  const goal = { id: "g", title: "Fix", health: 2 };
  const task: LoopTask = {
    id: "t",
    assessment: "a",
    title: "Calculate",
    goals: ["g"],
    insights: ["i"],
    updated: 1,
    state: "COMPLETED",
    pr: 8,
  };
  const board: Board = {
    workspace: "w",
    tasks: [task],
    goals: [goal],
    activeInsights: [issue],
    etags: new Map([["i", "e"]]),
    solutions: [],
  };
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
  const addCheck = () => {
    files.push({
      filename: "src/calc.test.ts",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: '@@ -0,0 +1 @@\n+test("zero", () => expect(calc(0)).toBe(1));',
    });
    pr.changed_files++;
    pr.additions++;
  };
  const sync = () => {
    db.run("INSERT OR REPLACE INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
    db.run("INSERT OR REPLACE INTO loop_other_pulls VALUES(?,'[]')", [repo]);
    db.run("INSERT OR REPLACE INTO metrics VALUES(?,?,?)", [
      repo,
      8,
      JSON.stringify({
        repo,
        num: 8,
        title: task.title,
        state: pr.merged ? "MERGED" : pr.state.toUpperCase(),
        base: "develop",
        sha: pr.head.sha,
        scope: { status: "ok" },
        updated: "2026-12-12",
      }),
    ]);
  };
  sync();
  const control = {
    paused: false,
    verdict: "approve",
    respond: () => {},
    generation: { executionId: "1", state: "COMPLETED" } as Generation,
    branch: "develop",
    remote: "ACTIVE",
    ci: false,
  };
  const api: API = async (path, method = "GET", body) => {
    if (method === "PUT" && path === "pulls/8/merge") {
      events.push("merge " + JSON.stringify(body));
      pr.merged = true;
      pr.state = "closed";
      return { merged: true, sha: "f".repeat(40) };
    }
    if (method === "PATCH" && path === "pulls/8") {
      events.push("close");
      pr.state = "closed";
      return pr;
    }
    if (path === "pulls/8") return pr;
    if (path === "branches/develop") return { commit: pr.base };
    if (path === "pulls/8/files?per_page=100") return files;
    if (path.startsWith("compare/"))
      return { base_commit: pr.base, merge_base_commit: pr.base, files };
    if (path.includes("comments?") || path.includes("reviews?") || path.includes("statuses?"))
      return [];
    if (path.includes("check-runs?")) return { check_runs: [], total_count: 0 };
    if (path.startsWith("actions/workflows?"))
      return {
        workflows: control.ci ? [{ path: ".github/workflows/verify.yml" }] : [],
        total_count: control.ci ? 1 : 0,
      };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [], total_count: 0 };
    events.push("unexpected " + path);
    throw Error(path);
  };
  const google: CycleConfig["google"] & LoopAPI = {
    read: async () => structuredClone(board),
    readGoal: async () => structuredClone(goal),
    readTask: async () => structuredClone(task),
    workspaceBranch: async () => control.branch,
    generation: async () => control.generation,
    generate: async (_r, _b, id) => {
      events.push("generate " + id);
      return "2";
    },
    assess: async (_r, _b, id) => {
      events.push("assess " + id);
    },
    insight: async () => ({ state: control.remote, etag: "e" }),
    resolve: async () => {
      events.push("resolve");
      control.remote = "RESOLVED";
      board.activeInsights = [];
    },
    dismiss: async () => {
      events.push("dismiss");
      control.remote = "DISMISSED";
      board.activeInsights = [];
    },
    archiveTask: async () => {
      events.push("archive");
      task.remoteArchived = true;
    },
    message: async (_r, _b, id, text) => {
      messages.push(text);
      events.push((text.startsWith("Detené") ? "stop " : "fix ") + id);
      return "message";
    },
    check: async () => true,
    start: async () => {
      events.push("start");
      task.state = "ACTIVE";
      board.tasks.push(task);
      board.solutions = [];
      return structuredClone(task);
    },
  };
  const request = (async (_url: string, init: RequestInit) => {
    const name = JSON.parse(String(init.body)).text.format.name;
    events.push(name);
    control.respond();
    const answer =
      name === "loop_decision"
        ? { action: "start", choice: 1, reason: "Arreglar." }
        : { verdict: control.verdict, path: "", reason: "Comprobar el resultado." };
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
  const cycle: CycleConfig = { env, writer: undefined, request, client: () => api, google };
  const history: Batch[] = [];
  const selection = { client: api };
  const boot = () =>
    new Loops(
      db,
      [repo],
      google,
      () => control.paused,
      metrics,
      2,
      () => history,
      {
        env,
        request,
        repos: [repo],
        selectionClient: () => selection.client,
        cycle,
      },
    );
  const loops = boot();
  const add = () => {
    board.tasks = [];
    board.solutions = [
      {
        key: "k",
        id: "a",
        title: "Improve",
        problem: "Issue",
        summary: "Fix",
        goals: ["g"],
        insights: ["i"],
        updated: 2,
      },
    ];
  };
  return {
    db,
    events,
    messages,
    files,
    addCheck,
    goal,
    task,
    board,
    pr,
    sync,
    selection,
    control,
    google,
    api,
    boot,
    loops,
    cycle,
    add,
    history,
  };
}

test("no selection or provider can overdraw API credit, even with a legacy grant", async () => {
  const s = fixture();
  s.add();
  s.loops.saveLimit(2, 0, 1);
  s.db.run("INSERT INTO loop_model_calls(repo,purpose,started) VALUES(?,?,?)", [
    repo,
    "scope",
    Date.now(),
  ]);
  s.db.run(
    "CREATE TABLE IF NOT EXISTS loop_extra_selection (id INTEGER PRIMARY KEY, expires INTEGER NOT NULL)",
  );
  s.db.run("INSERT INTO loop_extra_selection VALUES(1,?)", [Date.now() + 300000]);
  expect(
    s.loops.change(
      new URLSearchParams("action=extra-selection&confirm=extra-selection&revision=1"),
    ),
  ).toBe("invalid");
  await s.boot().tick();
  expect(s.events).toEqual([]);
  for (const purpose of [
    "selection",
    "selection-escalation",
    "review",
    "scope",
    "repair",
    "escalation",
  ] as const) {
    const send = s.loops.budget.meter(s.cycle.request!, repo, purpose);
    await expect(send("https://api.openai.com/v1/responses")).rejects.toThrow("Loop budget");
    await expect(send("https://api.anthropic.com/v1/messages")).rejects.toThrow("Loop budget");
  }
  expect(s.loops.capacity().credit).toMatchObject({ used: 1, remaining: 0 });
});

function reviewFixture(verdict: "approve" | "wait" | "repair" | "obsolete" = "approve") {
  const s = fixture();
  s.loops.saveLimit(2, 0, 0);
  s.cycle.env = {
    ENABLED_REPOS: repo,
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_scoped",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "token",
  };
  let body: { id: string; branch: string; head_sha: string } | undefined;
  s.cycle.request = (async (url: string, init: RequestInit) => {
    s.events.push(url);
    body = JSON.parse(JSON.parse(String(init.body)).text);
    return Response.json({ claude_code_session_id: "cse_verified" });
  }) as typeof fetch;
  let session = "wrong",
    parent = base;
  const commit = "d".repeat(40);
  s.cycle.client = () => async (path, method, data) => {
    if (path === "git/matching-refs/heads/" + body?.branch)
      return [{ ref: "refs/heads/" + body?.branch, object: { type: "commit", sha: commit } }];
    if (path === "commits/" + commit)
      return {
        sha: commit,
        parents: [{ sha: parent }],
        files: [],
        stats: { total: 0 },
        commit: {
          message: [
            "Stitch-Review: " + body?.id + " 8 " + body?.head_sha,
            JSON.stringify({
              verdict,
              path: verdict === "repair" ? "src/calc.ts" : "",
              reason: "Dictamen confirmado.",
            }),
            "",
            "Claude-Session: https://claude.ai/code/session_" + session,
          ].join("\n"),
        },
      };
    return s.api(path, method, data);
  };
  return {
    ...s,
    body: () => body,
    approve: () => {
      verdict = "approve";
    },
    sign: (id: string, sha = base) => {
      session = id;
      parent = sha;
    },
  };
}

test("Loop admits a real review after discovery and leaves no receipt if another project wins", async () => {
  const s = reviewFixture();
  registeredProject(s.db, repo, "w", false);
  registeredProject(s.db, "peer", "other", false);
  s.loops.turns.planner = { db: s.db, limit: () => 1 };
  const original = s.cycle.client!;
  const readings: number[] = [];
  let compete = true;
  s.cycle.client = (...args) => {
    const api = original(...args);
    return async (...call) => {
      readings.push(occupiedSlots(projectUsage(s.db)));
      if (compete) {
        compete = false;
        s.db.run("UPDATE project_registry SET ci_at=?,ci_pr=1 WHERE repo='peer'", [Date.now()]);
      }
      return api(...call);
    };
  };
  const during: string[][] = [];
  const request = s.cycle.request!;
  s.cycle.request = (async (...args: Parameters<typeof fetch>) => {
    during.push(projectUsage(s.db).reserved);
    return request(...args);
  }) as typeof fetch;
  await s.loops.tick();
  expect(readings[0]).toBe(0);
  expect(during).toEqual([]);
  expect(s.db.query("SELECT state FROM loop_effects WHERE kind='routine-review'").all()).toEqual(
    [],
  );
  s.db.run("UPDATE project_registry SET ci_at=NULL,ci_pr=NULL WHERE repo='peer'");
  await s.loops.tick();
  expect(during).toEqual([[repo]]);
  expect(projectUsage(s.db).active).toMatchObject([{ repo, pr: 8 }]);
  expect(s.db.query("SELECT lease FROM project_registry WHERE repo=?").get(repo)).toEqual({
    lease: 0,
  });
});

test("Claude routine reviews a Loop PR with zero API credit and requires its exact session, base and CI", async () => {
  const s = reviewFixture();
  await s.loops.tick();
  expect(s.events).toEqual(["https://api.anthropic.com/v1/claude_code/routines/trig_scoped/fire"]);
  const body = s.body();
  expect(new LoopEffects(s.db).recentReviews(repo)[0]).toMatchObject({
    sha: head,
    base,
    pending: 1,
  });
  expect(body).toMatchObject({
    mode: "loop-review",
    purpose: "review",
    repository: "franprince/" + repo,
    pr: 8,
    base_sha: base,
    head_sha: head,
    branch: "claude/review-" + body!.id,
  });
  await s.boot().tick();
  s.sign("verified", "e".repeat(40));
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.sign("verified");
  s.control.ci = true;
  const ciWait = s.boot();
  await ciWait.tick();
  expect(ciWait.pendingReview(repo, 8, head)).toEqual({
    reason: "CI pendiente, omitido o sin verificar.",
  });
  expect(s.pr.merged).toBeFalse();
  s.control.ci = false;
  s.sign("ref-replaced-after-verification");
  await s.boot().tick();
  expect(s.pr.merged).toBeTrue();
  expect(s.events).toHaveLength(2);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("Claude restores a missing review base only on exact replay, including a saved vote", async () => {
  const s = reviewFixture();
  const effects = new LoopEffects(s.db);
  const read = () => effects.recentReviews(repo, true)[0];
  const legacy = () =>
    s.db.run(
      "UPDATE loop_effects SET result=json_remove(result,'$.base') WHERE kind='routine-review'",
    );
  await s.loops.tick();
  legacy();
  s.sign("verified", "e".repeat(40));
  await s.boot().tick();
  expect(read().base).toBeNull();
  s.sign("verified");
  s.control.ci = true;
  await s.boot().tick();
  expect(read()).toMatchObject({ sha: head, base, approved: 1 });
  legacy();
  await s.boot().tick();
  expect(read()).toMatchObject({ sha: head, base, approved: 1 });
  expect(s.events).toHaveLength(1);
  expect(s.pr.merged).toBeFalse();
});

test("a queued review cannot consume every single credit as the rolling window frees it", async () => {
  const s = fixture();
  s.add();
  s.board.tasks.push({ ...s.task, id: "other", assessment: "different", insights: ["other"] });
  s.google.readTask = async () => structuredClone(s.board.tasks.find((t) => t.id === "other")!);
  s.board.activeInsights!.push({ ...issue, id: "other" });
  s.board.etags!.set("other", "e");
  s.loops.saveLimit(2, 0, 2);
  s.db.run("INSERT INTO loop_model_calls(repo,purpose,started) VALUES(?,?,?)", [
    repo,
    "review",
    Date.now(),
  ]);
  await s.loops.tick();
  expect(s.events).toEqual(["loop_decision", "start"]);
  expect(s.loops.capacity().credit.remaining).toBe(0);
});

test("the last rolling credit finishes the selected start or repair without another model call", async () => {
  for (const work of ["selection", "repair"]) {
    const s = fixture();
    if (work === "selection") s.add();
    else s.control.verdict = "repair";
    s.loops.saveLimit(2, 0, 1);
    await s.loops.tick();
    expect(s.events).toEqual(
      work === "selection" ? ["loop_decision", "start"] : ["loop_review", "fix t"],
    );
    await s.boot().tick();
    expect(s.events).toHaveLength(2);
    expect(s.loops.capacity().credit).toMatchObject({ used: 1, remaining: 0 });
  }
});

test("model pickup, repair, new review, merge without CI, Stitch resolution and fresh goal generation survive restarts", async () => {
  const s = fixture();
  s.add();
  await s.loops.tick();
  expect(s.events).toEqual(["loop_decision", "start"]);
  await s.loops.tick();
  expect(s.loops.capacity().active).toBe(1);
  s.task.state = "COMPLETED";
  s.control.verdict = "repair";
  await s.loops.tick();
  expect(s.events.slice(-2)).toEqual(["loop_review", "fix t"]);
  s.control.verdict = "approve";
  const next = s.boot();
  await next.tick();
  expect(s.events).toHaveLength(4);
  s.addCheck();
  s.pr.head.sha = "c".repeat(40);
  s.sync();
  await next.tick();
  expect(s.events.slice(-2)).toEqual([
    "loop_review",
    "merge " + JSON.stringify({ sha: s.pr.head.sha, merge_method: "merge" }),
  ]);
  s.sync();
  await next.tick();
  expect(s.events.at(-1)).toBe("resolve");
  await next.tick();
  expect(s.events.at(-1)).toBe("generate g");
  await s.boot().tick();
  expect(s.events).toHaveLength(8);
  expect(next.capacity().credit).toMatchObject({
    used: 3,
    remaining: 45,
    purposes: { selection: 1, review: 2 },
  });
  s.goal.health = 3;
  await next.tick();
  expect(next.view().projects[0].goals[0].progress).toBe("Óptimo");
  expect(next.view().projects[0].goals[0].progressTone).toBe("healthy");
  s.goal.health = 1;
  s.control.generation.executionId = "2";
  s.db.run("UPDATE loop_effects SET created=0 WHERE kind='generate'");
  await next.tick();
  expect(s.events.filter((e) => e === "generate g")).toHaveLength(2);
});

test("a repair needs fresh executable coverage even after approval, a restart and base drift", async () => {
  const s = fixture();
  s.addCheck();
  s.control.verdict = "repair";
  await s.loops.tick();
  expect(s.messages[0]).toContain("prueba de regresión");
  expect(s.messages[0]).toContain("lint");
  expect(s.messages[0]).toContain("validación estática");
  s.control.verdict = "approve";
  s.pr.head.sha = "c".repeat(40);
  s.pr.base.sha = "d".repeat(40);
  s.files[0].patch = "@@ -1 +1 @@\n-return x;\n+return x+2;";
  s.sync();
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "fix t", "loop_review", "fix t"]);
  expect(s.messages[1]).toContain(head);
  expect(s.messages[1]).toContain("Comprobar el resultado.");
  expect(s.pr.merged).toBeFalse();
  s.pr.head.sha = "e".repeat(40);
  s.sync();
  const missing = s.boot();
  await missing.tick();
  expect(s.messages).toHaveLength(2);
  expect(missing.view().projects[0].goals[0].progress).toContain("regresión");
  expect(s.pr.merged).toBeFalse();
  s.files[1].patch = '@@ -0,0 +1 @@\n+test("zero", () => expect(calc(0)).toBe(2));';
  s.pr.head.sha = "f".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.events.at(-2)).toBe("loop_review");
  expect(s.pr.merged).toBeTrue();
});

test("routine handoff cannot use prose as a regression check or lose the requirement after approval", async () => {
  const s = reviewFixture("repair");
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  s.sign("verified");
  await s.boot().tick();
  expect(s.messages[0]).toContain("prueba de regresión");
  s.addCheck();
  s.files[1].filename = "TESTING.md";
  s.pr.head.sha = "c".repeat(40);
  s.sync();
  s.approve();
  await s.boot().tick();
  expect(s.body()).toMatchObject({
    context: { regression: { reason: "Dictamen confirmado.", checks: [] } },
  });
  const missing = s.boot();
  await missing.tick();
  expect(missing.allowsReview(repo, 8, s.pr.head.sha, base)).toBeFalse();
  expect(s.messages).toHaveLength(2);
  s.files[1].filename = "src/calc.test.ts";
  s.pr.head.sha = "d".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.body()).toMatchObject({
    context: { regression: { checks: ["src/calc.test.ts"] } },
  });
  const approved = s.boot();
  await approved.tick();
  expect(approved.allowsReview(repo, 8, s.pr.head.sha, base)).toBeTrue();
  s.files[1].filename = "TESTING.md";
  s.pr.head.sha = "e".repeat(40);
  s.sync();
  await s.boot().tick();
  const removed = s.boot();
  await removed.tick();
  expect(removed.allowsReview(repo, 8, s.pr.head.sha, base)).toBeFalse();
  expect(removed.capacity().credit.used).toBe(0);
});

test("a new safeguard still needs review and CI on the exact revision", async () => {
  const s = fixture();
  s.control.verdict = "repair";
  await s.loops.tick();
  s.addCheck();
  s.control.verdict = "approve";
  s.control.ci = true;
  s.pr.head.sha = "c".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "fix t", "loop_review"]);
  s.pr.head.sha = "d".repeat(40);
  s.sync();
  s.control.verdict = "wait";
  s.control.ci = false;
  await s.boot().tick();
  expect(s.events.at(-1)).toBe("loop_review");
  expect(s.pr.merged).toBeFalse();
});

test("GitHub findings require coverage even if the model approved the rejected patch", async () => {
  const s = fixture();
  s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','FINDINGS')");
  await s.loops.tick();
  expect(s.messages[0]).toContain("prueba de regresión");
  s.pr.head.sha = "c".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
  s.addCheck();
  s.files[1].filename = "tools/check-calc.ts";
  s.files[1].patch = '@@ -0,0 +1 @@\n+if (calc(0) !== 1) throw new Error("wrong value");';
  s.pr.head.sha = "d".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.pr.merged).toBeTrue();
});

test("regression evidence is local to the task and only recorded for a current diagnosis", async () => {
  for (const change of ["assessment", "task", "workspace", "stale", "conflict"]) {
    const s = fixture();
    s.control.verdict = "repair";
    if (change === "conflict")
      s.db.run("UPDATE metrics SET data=json_set(data,'$.conflict',json('true'))");
    if (change === "stale")
      s.control.respond = () => {
        s.control.paused = true;
      };
    await s.loops.tick();
    if (change === "stale") expect(s.messages).toHaveLength(0);
    else if (change === "conflict") expect(s.messages[0]).not.toContain("prueba de regresión");
    else expect(s.messages[0]).toContain("prueba de regresión");
    if (change === "assessment") s.task.assessment = "other";
    if (change === "task") s.task.id = "other";
    if (change === "workspace") s.board.workspace = "other";
    s.control.respond = () => {};
    s.control.paused = false;
    s.control.verdict = "approve";
    s.pr.head.sha = "c".repeat(40);
    s.sync();
    await s.boot().tick();
    expect(s.pr.merged).toBeTrue();
  }
});

test("Great prevents starts and generations, but does not abandon verified existing work", async () => {
  const s = fixture();
  s.goal.health = 3;
  s.add();
  await s.loops.tick();
  expect(s.events).toEqual([]);
  s.board.tasks = [s.task];
  s.board.solutions = [];
  await s.loops.tick();
  expect(s.pr.merged).toBeTrue();
  s.sync();
  await s.loops.tick();
  await s.loops.tick();
  expect(s.events.at(-1)).toBe("resolve");
});

test("obsolete work closes the verified PR before dismissing and archiving, never deletes", async () => {
  const s = fixture();
  s.control.verdict = "obsolete";
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review", "close"]);
  s.sync();
  await s.boot().tick();
  expect(s.events.slice(-2)).toEqual(["archive", "dismiss"]);
  await s.loops.tick();
  expect(s.events.at(-1)).toBe("generate g");
});

test("a running task whose insight is already dismissed keeps capacity until a confirmed stop", async () => {
  const s = fixture();
  s.task.state = "ACTIVE";
  delete s.task.pr;
  s.board.activeInsights = [];
  s.control.remote = "DISMISSED";
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["stop t"]);
  expect(s.loops.view().active).toBe(1);
  expect(s.loops.view().projects[0].goals[0].progress).toContain("sin confirmar");
});

test("expired sync, ambiguous PR, paused repo, changed branch, and exhausted credits block paid reviews and writes", async () => {
  const s = fixture();
  s.control.paused = true;
  await s.loops.tick();
  s.control.paused = false;
  s.task.ambiguousPR = true;
  await s.loops.tick();
  s.task.ambiguousPR = false;
  s.control.branch = "main";
  await s.loops.tick();
  s.control.branch = "develop";
  s.db.run("DELETE FROM fetched");
  await s.loops.tick();
  s.sync();
  s.loops.saveLimit(2, 0, 0);
  await s.loops.tick();
  expect(s.events).toEqual([]);
});

test("changed head, changed base, and pause during review invalidate approval", async () => {
  for (const change of ["head", "base", "pause"] as const) {
    const s = fixture();
    s.control.respond = () => {
      if (change === "pause") s.control.paused = true;
      else s.pr[change].sha = "d".repeat(40);
    };
    await s.loops.tick();
    expect(s.events).toEqual(["loop_review"]);
  }
});

test("a fresh Loop admission wakes the batch worker once after releasing the project", async () => {
  const s = fixture();
  s.cycle.writer = (r) => r === repo;
  const wakes: boolean[] = [];
  s.loops.onBatchReady = () => {
    const release = s.loops.turns.claim(repo, "batch");
    wakes.push(!!release && s.loops.allowsReview(repo, 8, head, base));
    release?.();
  };
  await s.loops.tick();
  await s.loops.tick();
  expect(wakes).toEqual([true]);
});

test("a verified configured batch needs an approval for its precise head and base before admission", async () => {
  const s = fixture();
  s.cycle.writer = (r) => r === repo;
  expect(s.loops.allowsReview(repo, 8, head, base)).toBeFalse();
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review"]);
  expect(s.loops.allowsReview(repo, 8, head, base)).toBeTrue();
  expect(s.loops.allowsReview(repo, 8, head, "f".repeat(40))).toBeFalse();
  expect(s.loops.allowsReview(repo, 8, "c".repeat(40), base)).toBeFalse();
  s.control.paused = true;
  expect(s.loops.allowsReview(repo, 8, head, base)).toBeFalse();
});

test("an unresolved PR allows independent proposals on its goal without regenerating it", async () => {
  const s = fixture();
  s.control.verdict = "wait";
  const waiting = ["second", "third"].map((id) => ({ ...issue, id }));
  s.board.activeInsights?.push(...waiting);
  s.board.waiting = waiting;
  for (const item of waiting) s.board.etags?.set(item.id, "e");
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review", "assess second"]);
  expect(s.loops.view().projects[0].tasks[0].progress).toBeTruthy();
  await s.boot().tick();
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review", "assess second", "assess third"]);
  s.board.waiting = [];
  s.board.activeInsights = [];
  s.task.state = "ACTIVE";
  s.task.insights = [];
  await s.loops.tick();
  expect(s.events).not.toContain("generate g");
});

test("busy goals skip reserved suggestions and revalidate Great before requesting proposals", async () => {
  const s = fixture();
  s.task.state = "ACTIVE";
  const other = { ...issue, id: "other" };
  s.board.waiting = [issue, other];
  s.board.activeInsights?.push(other);
  s.board.etags?.set(other.id, "e");
  s.google.readGoal = async () => ({ ...s.goal, health: 3 });
  await s.loops.tick();
  expect(s.events).toEqual([]);
  s.google.readGoal = async () => s.goal;
  await s.loops.tick();
  expect(s.events).toEqual(["assess other"]);
});

test("a lost assessment cannot hide a later retry or cause another send after restart", async () => {
  const s = fixture();
  s.task.state = "ACTIVE";
  const waiting = ["lost", "refused"].map((id) => ({ ...issue, id }));
  s.board.activeInsights?.push(...waiting);
  s.board.waiting = waiting;
  for (const item of waiting) s.board.etags?.set(item.id, "e");
  s.google.assess = async (_r, _b, id) => {
    s.events.push(id);
    if (id === "lost") throw Error("lost");
    throw new Refused("Stitch 429", 429);
  };
  await s.loops.tick();
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["lost", "refused"]);
  s.db.run("UPDATE loop_effects SET created=0 WHERE kind='assess'");
  s.db.run("UPDATE loop_backoff SET until=0");
  await s.boot().tick();
  expect(s.events).toEqual(["lost", "refused", "refused"]);
});

test("assessment requests, running generation, uncertain generation and cooldown are durable", async () => {
  const s = fixture();
  s.board.tasks = [];
  s.board.waiting = [issue];
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["assess i"]);
  s.board.activeInsights = [];
  s.board.waiting = [];
  s.control.generation.state = "PROCESSING";
  await s.loops.tick();
  expect(s.events).toHaveLength(1);
  s.control.generation.state = "COMPLETED";
  s.google.generate = async () => {
    s.events.push("lost");
    throw Error("lost");
  };
  await s.loops.tick();
  s.db.run("UPDATE loop_effects SET created=0");
  await s.boot().tick();
  expect(s.events).toEqual(["assess i", "lost"]);
});

test("CI absence requires complete negative evidence and passing runs require actual successful jobs at this base", async () => {
  const s = fixture();
  const ci = (api: API) => loopCI(api, repo, 8, head, base, "stitch/test");
  expect(await ci(s.api)).toBe("absent");
  s.control.ci = true;
  expect(await ci(s.api)).toBe("blocked");
  const run = {
    id: 12,
    path: ".github/workflows/verify.yml",
    event: "pull_request",
    head_sha: head,
    head_branch: "stitch/test",
    head_repository: s.pr.head.repo,
    status: "completed",
    conclusion: "success",
    pull_requests: [{ number: 8, base: { ref: "develop", sha: base }, head: { sha: head } }],
  };
  const job = {
    name: "Verify",
    head_sha: head,
    run_id: 12,
    status: "completed",
    conclusion: "success",
  };
  const api: API = async (path) =>
    path.startsWith("actions/runs?")
      ? { total_count: 1, workflow_runs: [run] }
      : path.includes("/jobs?")
        ? { total_count: 1, jobs: [job] }
        : s.api(path);
  expect(await ci(api)).toBe("passed");
  let trigger = "pull_request";
  const mixed: API = async (path) => {
    if (path.startsWith("actions/workflows?"))
      return {
        total_count: 2,
        workflows: [{ path: run.path }, { path: ".github/workflows/second.yml" }],
      };
    if (path === "contents/.github/workflows/second.yml?ref=" + base)
      return {
        encoding: "base64",
        content: Buffer.from("on: [" + trigger + "]").toString("base64"),
      };
    return api(path);
  };
  expect(await ci(mixed)).toBe("blocked");
  trigger = "release";
  expect(await ci(mixed)).toBe("passed");
  job.conclusion = "skipped";
  expect(await ci(api)).toBe("blocked");
  job.conclusion = "success";
  run.pull_requests[0].base.sha = "a".repeat(40);
  expect(await ci(api)).toBe("blocked");
});

test("budget reserves before sending across callers, survives timeout and releases after a full rolling day", async () => {
  const { db } = new Queue();
  const b = loopBudget(db);
  let sent = 0;
  const request = (async (_url: string) => {
    sent++;
    if (sent === 1) throw Error("lost");
    return Response.json({});
  }) as typeof fetch;
  const send = (i: number) =>
    b.meter(
      request,
      i % 2 ? "a" : "b",
      i % 2 ? "selection" : "review",
    )("https://api.openai.com/v1/responses");
  const all = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => send(i)));
  expect(sent).toBe(48);
  expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(47);
  expect(b.usage()).toMatchObject({
    limit: 48,
    remaining: 0,
    unconfirmed: 1,
    counts: { a: 24, b: 24 },
  });
  const restarted = new LoopBudget(db);
  expect(restarted.usage().remaining).toBe(0);
  expect(restarted.usage(Date.now() + 86400001).remaining).toBe(48);
});

test("real Google v2alpha transport scopes generation, assessment, resolution, messages and archival", async () => {
  const calls: string[] = [];
  const board: Board = {
    workspace: "w",
    goals: [],
    tasks: [],
    solutions: [],
    etags: new Map([["i", "v"]]),
  };
  const request = (async (url: string, init: RequestInit) => {
    const path = url.split("/v2alpha/")[1];
    const name = path.split("?")[0];
    if (init.method === "GET") {
      if (name.endsWith("insightGeneration"))
        return Response.json({ name, executionId: "e", state: "COMPLETED", goalId: "g" });
      return Response.json({ name, title: "Goal", health: 3 });
    }
    calls.push([init.method, path, init.body].join(" "));
    if (name.endsWith(":resolve"))
      return Response.json({ name: "workspaces/w/insights/i", state: "RESOLVED" });
    if (name.endsWith("/activities")) return Response.json({ name: name + "/msg" });
    if (init.method === "PATCH") return Response.json({ name, archived: true });
    return Response.json({ executionId: "e" });
  }) as typeof fetch;
  const api = new StitchLoops(
    "test",
    () => "w",
    () => false,
    request,
  );
  expect((await api.readGoal(repo, board, "g")).health).toBe(3);
  expect(await api.generation(repo, board, "g")).toEqual({ state: "COMPLETED", executionId: "e" });
  await api.generate(repo, board, "g");
  await api.assess(repo, board, "i");
  await api.resolve(repo, board, "i", "done");
  await api.message(repo, board, "t", "fix");
  await api.archiveTask(repo, board, "t");
  expect(calls).toEqual([
    'POST workspaces/w/insights/generate {"goals":["workspaces/w/goals/g"]}',
    'POST workspaces/w/assessments:generate {"insights":["workspaces/w/insights/i"],"replaceExisting":false}',
    'POST workspaces/w/insights/i:resolve {"etag":"v","reason":"done"}',
    'POST workspaces/w/tasks/t/activities {"userMessaged":{"userMessage":"fix"}}',
    'PATCH workspaces/w/tasks/t?updateMask=archived {"name":"workspaces/w/tasks/t","archived":true}',
  ]);
});

test("lost resolution waits for fresh Stitch evidence across restarts without replaying the write", async () => {
  const s = fixture();
  s.pr.merged = true;
  s.pr.state = "closed";
  s.sync();
  s.google.resolve = async () => {
    s.events.push("lost");
    throw Error("lost");
  };
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["lost"]);
  s.board.activeInsights = [];
  s.control.remote = "RESOLVED";
  await s.boot().tick();
  expect(s.events).toEqual(["lost", "generate g"]);
});

test("an explicit archive refusal waits and then retries before dismissal and generation", async () => {
  const s = fixture();
  s.control.verdict = "obsolete";
  await s.loops.tick();
  s.sync();
  const archive = s.google.archiveTask;
  s.google.archiveTask = async () => {
    s.events.push("limited");
    throw new Refused("Stitch 429", 429);
  };
  await s.loops.tick();
  s.google.archiveTask = archive;
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "close", "limited"]);
  s.db.run("UPDATE loop_effects SET created=0 WHERE kind='archive'");
  s.db.run("UPDATE loop_backoff SET until=0");
  await s.boot().tick();
  expect(s.events.slice(-2)).toEqual(["archive", "dismiss"]);
});

test("a genuine non-code result can finish, a failed task receives only one repair request", async () => {
  const s = fixture();
  delete s.task.pr;
  s.task.state = "FAILED";
  s.control.verdict = "repair";
  s.task.outcome = "Broken";
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "fix t"]);
  s.task.outcome = "Confirmed and documented findings";
  s.task.state = "COMPLETED";
  s.control.verdict = "complete";
  await s.loops.tick();
  expect(s.events.slice(-2)).toEqual(["loop_review", "resolve"]);
});

test("a PR closed outside the worker needs a value decision before discarding its insight", async () => {
  const s = fixture();
  s.pr.state = "closed";
  s.sync();
  s.control.verdict = "wait";
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review"]);
  expect(s.board.activeInsights).toHaveLength(1);
});

test("new work or a changed etag during review suppresses stale effects", async () => {
  const s = fixture();
  s.control.respond = () => {
    s.board.etags?.set("i", "new");
    s.google.insight = async () => ({ state: "ACTIVE", etag: "new" });
  };
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review"]);
  const t = fixture();
  t.board.activeInsights = [];
  t.board.tasks = [];
  t.google.generation = async () => {
    t.board.tasks = [{ ...t.task, state: "ACTIVE" }];
    return t.control.generation;
  };
  await t.loops.tick();
  expect(t.events).toEqual([]);
});

test("independent drained goals can progress during a repair and repeated unproductive runs slow down", async () => {
  const s = fixture();
  s.board.goals.push({ id: "other", title: "Another goal", health: -1 });
  s.control.verdict = "repair";
  await s.loops.tick();
  expect(s.events).toEqual(["loop_review", "fix t", "generate other"]);
  s.control.generation.executionId = "2";
  s.google.generate = async () => {
    s.events.push("again");
    return "3";
  };
  await s.boot().tick();
  expect(s.events).toHaveLength(3);
  s.db.run("UPDATE loop_effects SET created=? WHERE kind='generate'", [Date.now() - 301000]);
  await s.boot().tick();
  expect(s.events.at(-1)).toBe("again");
  s.control.generation.executionId = "3";
  s.db.run("UPDATE loop_effects SET created=? WHERE kind='generate'", [Date.now() - 301000]);
  await s.boot().tick();
  expect(s.events).toHaveLength(4);
});

test("an approved PR with configured but absent CI stays open without more billed calls", async () => {
  const s = fixture();
  s.control.ci = true;
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review"]);
  expect(s.pr.merged).toBeFalse();
});

test("an ambiguous message on one commit cannot authorize another repair or merge on base changes", async () => {
  const s = fixture();
  s.control.verdict = "repair";
  s.google.message = async () => {
    s.events.push("lost");
    throw Error("lost");
  };
  await s.loops.tick();
  s.control.verdict = "approve";
  s.pr.base.sha = "d".repeat(40);
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "lost"]);
  s.pr.head.sha = "e".repeat(40);
  s.sync();
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "lost", "loop_review", "lost"]);
  expect(s.pr.merged).toBeFalse();
});

test("only a confirmed failed job can initiate CI repair", async () => {
  const s = fixture();
  const run = {
    id: 12,
    path: ".github/workflows/verify.yml",
    event: "pull_request",
    head_sha: head,
    head_branch: "stitch/test",
    head_repository: s.pr.head.repo,
    status: "completed",
    conclusion: "failure",
    pull_requests: [{ number: 8, base: { ref: "develop", sha: base }, head: { sha: head } }],
  };
  const job = {
    name: "Verify",
    head_sha: head,
    run_id: 12,
    status: "completed",
    conclusion: "failure",
  };
  s.cycle.client = () => async (path) =>
    path.startsWith("actions/runs?")
      ? { total_count: 1, workflow_runs: [run] }
      : path.includes("/jobs?")
        ? { total_count: 1, jobs: [job] }
        : s.api(path);
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "fix t"]);
  expect(s.messages[0]).toContain("prueba de regresión");
  s.pr.head.sha = "c".repeat(40);
  s.sync();
  s.cycle.client = () => s.api;
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
  expect(s.messages[1]).toContain("control de regresión");
});

test("a provider refusal cools all roles on that credential without spending another slot", async () => {
  const { db } = new Queue();
  const b = loopBudget(db);
  let attempts = 0;
  const send = (repo: string, key: string) =>
    b.meter(
      (async (_url: string) =>
        new Response("{}", { status: ++attempts === 1 ? 429 : 200 })) as typeof fetch,
      repo,
      repo === "a" ? "selection" : "review",
    )("https://api.openai.com/v1/responses", { headers: { authorization: "Bearer " + key } });
  await send("a", "shared");
  await expect(send("b", "shared")).rejects.toThrow();
  await send("b", "other");
  expect(attempts).toBe(2);
  expect(b.usage()).toMatchObject({ used: 2, errors: 1 });
  db.run("UPDATE loop_provider_cooldown SET until=0");
  await send("b", "shared");
  expect(attempts).toBe(3);
  expect(b.usage().remaining).toBe(45);
});

test("a dismissed insight can retire a previously rejected PR while waiting for its repair", async () => {
  const s = fixture();
  s.control.verdict = "repair";
  await s.loops.tick();
  s.control.verdict = "obsolete";
  s.control.remote = "DISMISSED";
  s.board.activeInsights = [];
  await s.boot().tick();
  s.sync();
  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "fix t", "loop_review", "close", "archive"]);
  await s.boot().tick();
  expect(s.events.at(-1)).toBe("generate g");
});

test("a changed task association invalidates a batch approval even at the same head", async () => {
  const s = fixture();
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  expect(s.loops.allowsReview(repo, 8, head, base)).toBeTrue();
  s.task.updated++;
  s.task.id = "new";
  s.control.respond = () => {
    s.control.paused = true;
  };
  await s.loops.tick();
  s.control.paused = false;
  expect(s.loops.allowsReview(repo, 8, head, base)).toBeFalse();
});

test("an approved Loop review supplies scope once across restarts, never across changed revisions", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  s.cycle.env = {
    STITCH_LOOP_OPUS_REPOS: repo,
    SAMPLE_APP_OPUS_ROUTINE_ID: "trig_shared",
    SAMPLE_APP_OPUS_ROUTINE_TOKEN: "test",
  };
  await s.loops.tick();
  expect(s.events[0]).toEndWith("/trig_shared/fire");
  expect(s.loops.pendingReview(repo, 8, head)).toBe("running");
  expect(s.loops.activeTasks()).toEqual([
    {
      repo,
      title: "#8 · Calculate",
      state: "CLAUDE_REVIEW",
      stale: false,
      updated: 0,
      paused: false,
    },
  ]);
  s.sign("verified");
  const restarted = s.boot();
  await restarted.tick();
  expect(restarted.allowsReview(repo, 8, head, base)).toBeTrue();
  expect(restarted.activeTasks()).toHaveLength(0);
  const { item } = await inspectSource(s.api, repo, 8, head);
  const scope = new AstraScope(
    s.db,
    s.cycle.env,
    s.cycle.request!,
    () => false,
    () => {},
  );
  expect(scope.check(s.api, repo, item!, base)).toBe("pending");
  await Bun.sleep(0);
  expect(scope.check(s.api, repo, item!, base)).toBe("allow");
  s.task.updated++;
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.pr.base.sha = "c".repeat(40);
  await s.boot().tick();
  expect(s.events).toHaveLength(2);
  s.pr.head.sha = "d".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.events).toHaveLength(3);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("only an explicit trigger refusal can be retried after cooldown, even if an API key is available", async () => {
  for (const [status, expected] of [
    [429, 2],
    [500, 1],
    [200, 1],
  ] as const) {
    const s = reviewFixture();
    s.cycle.env!.OPENAI_API_KEY = "test";
    s.loops.saveLimit(2, 1, 48);
    s.cycle.request = (async (url: string) => {
      s.events.push(url);
      return Response.json({}, { status });
    }) as typeof fetch;
    await s.loops.tick();
    await s.boot().tick();
    expect(s.events).toHaveLength(1);
    s.db.run("UPDATE loop_effects SET created=created-310000");
    s.db.run("UPDATE loop_provider_cooldown SET until=until-310000");
    await s.boot().tick();
    expect(s.events).toHaveLength(expected);
    expect(s.events.every((url) => url.endsWith("/trig_scoped/fire"))).toBeTrue();
    expect(s.loops.capacity().credit.used).toBe(0);
  }
});

test("a partial or cross-project trigger configuration cannot switch to direct inference", async () => {
  for (const invalid of [
    { SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "" },
    { OTHER_OPUS_ROUTINE_ID: "trig_scoped" },
  ]) {
    const s = reviewFixture();
    s.loops.saveLimit(2, 1, 48);
    Object.assign(s.cycle.env!, invalid, { OPENAI_API_KEY: "test" });
    await s.loops.tick();
    expect(s.events).toEqual([]);
  }
});

test("an imported PR with an older GitHub base snapshot uses live develop and rechecks it before merging", async () => {
  for (const scenario of [
    "clean",
    "diverged",
    "unproven",
    "moved",
    "changed metadata",
    "missing CI",
  ]) {
    const s = reviewFixture();
    const old = "c".repeat(40);
    s.pr.base.sha = old;
    s.control.ci = scenario === "missing CI";
    const mock = s.cycle.client!(repo, 8, head);
    const compared: string[] = [];
    let tip = base;
    s.cycle.client = () => async (path, method, data) => {
      if (path === "branches/develop") return { commit: { sha: tip } };
      if (path.startsWith("compare/")) {
        compared.push(path);
        if (path === "compare/" + old + "..." + base + "?per_page=1") {
          if (scenario === "unproven") return {};
          return {
            base_commit: { sha: old },
            merge_base_commit: { sha: scenario === "diverged" ? head : old },
            status: scenario === "diverged" ? "diverged" : "ahead",
            ahead_by: 3,
            behind_by: scenario === "diverged" ? 1 : 0,
            files: [],
          };
        }
        if (path === "compare/" + base + "..." + head + "?per_page=1")
          return {
            ...(await s.api(path)),
            base_commit: { sha: base },
            merge_base_commit: { sha: old },
          };
        throw Error("Unexpected comparison");
      }
      if (path.startsWith("actions/workflows")) {
        if (scenario === "moved") tip = "e".repeat(40);
        if (scenario === "changed metadata") s.pr.base.sha = head;
      }
      return mock(path, method, data);
    };
    await s.loops.tick();
    if (scenario === "diverged" || scenario === "unproven") {
      expect(s.events).toEqual([]);
      continue;
    }
    expect(s.body()).toMatchObject({ base_sha: base, head_sha: head });
    expect(compared).toContain("compare/" + base + "..." + head + "?per_page=1");
    expect(compared).toContain("compare/" + old + "..." + base + "?per_page=1");
    s.sign("verified");
    await s.boot().tick();
    expect(s.pr.merged).toBe(scenario === "clean");
    expect(s.events.filter((e) => e.endsWith("/fire"))).toHaveLength(1);
    expect(s.loops.capacity().credit.used).toBe(0);
  }
});

test("a verified wait survives unrelated develop commits but changed evidence requires a fresh routine", async () => {
  for (const change of ["task", "head", "overlap", "finding"]) {
    const s = reviewFixture("wait");
    await s.loops.tick();
    s.sign("verified");
    await s.boot().tick();
    s.pr.base.sha = "c".repeat(40);
    const restarted = s.boot();
    await restarted.tick();
    expect(s.events).toHaveLength(1);
    expect(restarted.pendingReview(repo, 8, head)).toEqual({ reason: "Dictamen confirmado." });
    expect(restarted.allowsReview(repo, 8, head, s.pr.base.sha)).toBeFalse();
    if (change === "task") s.task.title = "Different task";
    if (change === "head") {
      s.pr.head.sha = "e".repeat(40);
      s.sync();
    }
    if (change === "finding")
      s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','FINDINGS')");
    if (change === "overlap") {
      const mock = s.cycle.client!(repo, 8, head);
      s.cycle.client = () => async (path, method, data) => {
        if (!path.startsWith("compare/")) return mock(path, method, data);
        const fork = { sha: base };
        const diff = await s.api(path);
        if (path.startsWith("compare/" + base))
          return { ...diff, base_commit: fork, merge_base_commit: fork };
        return { ...diff, merge_base_commit: fork };
      };
    }
    await s.boot().tick();
    expect(s.events).toHaveLength(2);
    expect(s.pr.merged).toBeFalse();
  }
});

test("a verified old wait gets exactly one new decision and an obsolete routine closes only the same verified PR", async () => {
  const s = reviewFixture("obsolete");
  await s.loops.tick();
  s.db.run(
    "UPDATE loop_effects SET result=json_set(json_remove(result,'$.autonomous'),'$.vote',json(?)) WHERE kind='routine-review'",
    [JSON.stringify({ verdict: "wait", path: "", reason: "Decisión anterior." })],
  );
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events).toHaveLength(2);
  expect(s.pr.state).toBe("open");
  s.sign("verified");
  await s.boot().tick();
  expect(s.events.slice(2)).toEqual(["close"]);
  s.sync();
  await s.boot().tick();
  expect(s.events.slice(2)).toEqual(["close", "archive", "dismiss"]);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("a close decision cannot act on a new head, a paused task, or a PR that GitHub can no longer verify", async () => {
  for (const change of ["head", "paused", "label", "draft", "base"]) {
    const s = reviewFixture("obsolete");
    await s.loops.tick();
    s.sign("verified");
    if (change === "head") s.pr.head.sha = "d".repeat(40);
    if (change === "paused") s.control.paused = true;
    if (change === "label") Object.assign(s.pr, { labels: [{ name: "rejected" }] });
    if (change === "draft") s.pr.draft = true;
    if (change === "base") s.pr.base.sha = "e".repeat(40);
    await s.boot().tick();
    expect(s.pr.state).toBe("open");
    expect(s.events).not.toContain("close");
  }
});

test("automatic review on a verified ancestor can close obsolete work, and only the worker closes it", async () => {
  const s = reviewFixture("obsolete");
  const old = "c".repeat(40);
  const mock = s.cycle.client!(repo, 8, head);
  s.cycle.client = () => async (path, method, data) => {
    if (path === "pulls/8" && !method) return { ...s.pr, base: { ref: "develop", sha: old } };
    if (path.startsWith("compare/" + old + "..."))
      return {
        base_commit: { sha: old },
        merge_base_commit: { sha: old },
        status: "ahead",
        ahead_by: 2,
        behind_by: 0,
      };
    return mock(path, method, data);
  };
  await s.loops.tick();
  s.sign("verified");
  await s.boot().tick();
  expect(s.events.slice(1)).toEqual(["close"]);
});

test("an interrupted machine assessment returns to the routine, while active and operator reservations stay untouched", async () => {
  for (const mode of [
    "repair",
    "obsolete",
    "approve",
    "operator",
    "integration",
    "processing",
    "changed",
  ] as const) {
    const s = reviewFixture(mode === "repair" || mode === "obsolete" ? mode : "approve");
    s.cycle.writer = (r) => r === repo;
    let valid = true;
    s.cycle.currentHold = () => valid;
    s.cycle.resume = () => {
      s.events.push("resume");
      return true;
    };
    const reason = "No se pudo confirmar la resolución de Astra. Revisar manualmente.";
    const b: Batch = {
      repo,
      id: "prior",
      state: mode === "processing" ? "awaiting" : "observing",
      started: 1,
      base_sha: base,
      attempt: 1,
      items: [{ pr: 8, head_sha: head, paths: ["src/calc.ts"], lines: 2 }],
      astra: { interrupted: true },
      message: reason,
      recovery: [
        {
          pr: 8,
          sha: head,
          status: "observing",
          reason:
            mode === "operator" ? "En observación hasta que lo retomes desde el panel." : reason,
        },
      ],
    };
    if (mode === "integration") b.pr = 123;
    s.history.push(b);
    await s.loops.tick();
    if (["operator", "integration", "processing"].includes(mode)) {
      expect(s.events).toEqual([]);
      continue;
    }
    expect(s.events).toHaveLength(1);
    s.sign("verified");
    if (mode === "changed") valid = false;
    await s.boot().tick();
    expect(s.events.slice(1)).toEqual(
      mode === "changed"
        ? []
        : [mode === "approve" ? "resume" : mode === "obsolete" ? "close" : "fix t"],
    );
    expect(s.pr.merged).toBeFalse();
  }
});

function reviewBatch(state: string): Batch {
  return {
    repo,
    id: "prior",
    state,
    started: 1,
    base_sha: base,
    attempt: 1,
    items: [{ pr: 8, head_sha: head, paths: ["src/calc.ts"], lines: 2 }],
  };
}

test("a second timeout on a resumed head cannot manufacture a repair or another review", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  s.cycle.currentHold = () => true;
  s.cycle.resume = () => {
    s.events.push("resume");
    return true;
  };
  s.history.push(
    {
      ...reviewBatch("waiting"),
      id: "second",
      message: remoteReviewTimeout,
      recovery: [{ pr: 8, sha: head, status: "waiting", reason: remoteReviewTimeout }],
    },
    {
      ...reviewBatch("superseded"),
      recovery: [{ pr: 8, sha: head, loopHead: head, status: "skipped", reason: "resumed" }],
    },
  );
  await s.loops.tick();
  s.sign("verified");
  const next = s.boot();
  await next.tick();
  expect(s.events).toEqual([]);
  expect(next.allowsReview(repo, 8, head, base)).toBeFalse();
  expect(next.pendingReview(repo, 8, head)).toMatchObject({
    reason: expect.stringContaining("veredicto"),
  });
  s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','FINDINGS')");
  await s.boot().tick();
  await s.boot().tick();
  await s.boot().tick();
  expect(s.messages).toHaveLength(1);
  s.pr.head.sha = "f".repeat(40);
  s.sync();
  await s.boot().tick();
  expect(s.events.filter((event) => event.endsWith("/fire"))).toHaveLength(2);
  expect(s.body()).toMatchObject({ head_sha: s.pr.head.sha });
});

test("a queued CI retry can regain exact admission on restart without repeating its review", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  s.sign("verified");
  await s.loops.tick();
  expect(s.loops.allowsReview(repo, 8, head, base)).toBeTrue();
  s.history.push({ ...reviewBatch("retryQueued"), pr: 9, reviewVerdict: "ok" });
  const next = s.boot();
  await next.tick();
  expect(next.allowsReview(repo, 8, head, base)).toBeTrue();
  s.pr.base.sha = "c".repeat(40);
  const changed = s.boot();
  await changed.tick();
  expect(changed.allowsReview(repo, 8, head, s.pr.base.sha)).toBeFalse();
  expect(s.events).toHaveLength(1);
});

test("a new head queued after manual review may earn admission without giving Loop write access", async () => {
  for (const mode of [
    "approve",
    "repair",
    "obsolete",
    "wait",
    "same",
    "stale",
    "manual request",
    "changed",
  ] as const) {
    const s = reviewFixture(
      mode === "repair" || mode === "obsolete" || mode === "wait" ? mode : "approve",
    );
    s.cycle.writer = (r) => r === repo;
    const prior = mode === "same" ? head : "4".repeat(40);
    const b = reviewBatch("recovering");
    b.manual = true;
    b.cloud = { phase: "review", jobs: [] };
    b.astra = { interrupted: true };
    b.items[0].head_sha = prior;
    b.recovery = [
      { pr: 8, sha: mode === "stale" ? prior : head, status: "queued", reason: "Nueva revisión" },
    ];
    s.history.push(b);
    let current = mode !== "manual request";
    s.cycle.currentHold = (batch, num) => current && batch.id === b.id && num === 8;
    await s.loops.tick();
    if (mode === "changed") current = false;
    s.sign("verified");
    const restarted = s.boot();
    await restarted.tick();
    expect(restarted.allowsReview(repo, 8, head, base)).toBe(mode === "approve");
    expect(restarted.allowsReview(repo, 8, head, "d".repeat(40))).toBeFalse();
    expect(s.events).toHaveLength(["same", "stale", "manual request"].includes(mode) ? 0 : 1);
    expect(s.messages).toEqual([]);
    expect(s.pr.state).toBe("open");
    expect(b.recovery[0].status).toBe("queued");
  }
});

test("queued recovery requests one verified repair on the original task without taking over integration", async () => {
  for (const verdict of ["approve", "repair", "obsolete"] as const) {
    const s = reviewFixture(verdict);
    s.cycle.writer = (r) => r === repo;
    const b = reviewBatch("recovering");
    b.reviewVerdict = "blocked";
    b.base_sha = "f".repeat(40);
    b.recovery = [{ pr: 8, sha: head, status: "queued", reason: "Nueva revisión" }];
    s.history.push(b);
    s.cycle.currentHold = (batch, num) => batch.id === b.id && num === 8;
    await s.loops.tick();
    s.sign("verified");
    const restarted = s.boot();
    await restarted.tick();
    expect(restarted.allowsReview(repo, 8, head, base)).toBe(verdict === "approve");
    expect(restarted.allowsReview(repo, 8, head, b.base_sha)).toBeFalse();
    await s.boot().tick();
    expect(s.messages).toHaveLength(verdict === "repair" ? 1 : 0);
    if (verdict === "repair") {
      expect(s.messages[0]).toContain("misma rama");
      expect(s.messages[0]).toContain("Dictamen confirmado");
    }
    expect(s.pr.state).toBe("open");
    expect(s.events).toHaveLength(verdict === "repair" ? 2 : 1);
    expect(b.recovery[0].status).toBe("queued");
    s.pr.head.sha = "c".repeat(40);
    s.sync();
    await s.boot().tick();
    expect(s.events).toHaveLength(verdict === "repair" ? 2 : 1);
  }
});

function splitRepairFixture(verdict: "repair" | "approve" | "obsolete" | "wait") {
  const s = reviewFixture(verdict);
  const worker = new Worker(new Queue());
  const b = reviewBatch("waiting");
  b.items.push({ ...b.items[0], pr: 9 });
  b.session = "cse_previous";
  b.recovery = [
    { pr: 8, sha: head, status: "waiting", timeoutRepair: true, reason: "Defecto" },
    { pr: 9, sha: head, status: "sent", next: "other", reason: "Reintento automático" },
  ];
  worker.save(b, "waiting", "Sin resultado", { code: "result_timeout" });
  const sibling = { ...reviewBatch("done"), id: "other", items: [b.items[1]] };
  worker.save(sibling, "done");
  s.history.push(sibling, b);
  s.cycle.writer = (r) => r === repo;
  s.cycle.currentHold = (batch, num) => worker.currentLoopHold(batch, num);
  return { ...s, worker, b };
}

test("a split timeout reuses the verified defect only after the sibling has been sent", async () => {
  const s = splitRepairFixture("repair");
  const expired = structuredClone(s.b);
  expired.recovery = expired.items.map(({ pr }) => ({
    pr,
    sha: head,
    status: "waiting",
    reason: "Sin resultado",
  }));
  s.history.splice(0, s.history.length, expired);
  s.cycle.canRetryTimeout = (batch) => batch === expired;
  await s.loops.tick();
  s.sign("verified");
  const before = s.boot();
  await before.tick();
  expect(before.timeoutRepair(expired, 8, head, base)).toBeTrue();
  expect(s.messages).toEqual([]);
  s.history[0] = s.b;
  await s.boot().tick();
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]).toContain("Dictamen confirmado.");
  expect(s.events).toHaveLength(2);
});

test("a split timeout can request one exact-head fix, never admission or another integration retry", async () => {
  for (const verdict of ["repair", "approve", "wait", "obsolete"] as const) {
    const s = splitRepairFixture(verdict);
    expect(s.worker.currentLoopHold(s.b, 8)).toBeTrue();
    expect(s.worker.currentLoopHold(s.b, 9)).toBeFalse();
    expect(s.worker.currentLoopHold(s.b)).toBeFalse();
    await s.loops.tick();
    s.sign("verified");
    const restarted = s.boot();
    await restarted.tick();
    expect(restarted.allowsReview(repo, 8, head, base)).toBeFalse();
    expect(restarted.timeoutRepair(s.b, 8, head, base)).toBeFalse();
    expect(new LoopEffects(s.db).latest(repo, "routine-proof", repo + "/8")).toBeNull();
    await s.boot().tick();
    s.pr.base.sha = "e".repeat(40);
    await s.boot().tick();
    expect(s.messages).toHaveLength(verdict === "repair" ? 1 : 0);
    if (verdict === "repair") {
      expect(s.messages[0]).toContain("misma rama");
      expect(s.messages[0]).toContain("Dictamen confirmado.");
    }
    expect(s.events).toHaveLength(verdict === "repair" ? 2 : 1);
    expect(s.pr.state).toBe("open");
    expect(s.b.recovery?.[0].status).toBe("waiting");
  }
});

test("a split timeout respects the reservation, task, capacity and ambiguous repair delivery", async () => {
  for (const mode of ["new head", "manual", "new batch", "stale", "capacity", "lost"] as const) {
    const s = splitRepairFixture("repair");
    await s.loops.tick();
    s.sign("verified");
    if (mode === "new head") {
      s.pr.head.sha = "c".repeat(40);
      s.sync();
    }
    if (mode === "manual") s.worker.requests.enqueue({ repo, num: 8, sha: head });
    if (mode === "new batch")
      s.worker.save({ ...reviewBatch("awaiting"), id: "later" }, "awaiting");
    if (mode === "stale") s.google.readTask = async () => ({ ...s.task, pr: 9 });
    if (mode === "capacity") {
      s.loops.saveLimit(1, 1, 0);
      s.board.tasks.push({
        ...s.task,
        id: "busy",
        assessment: "busy",
        state: "ACTIVE",
        pr: undefined,
        insights: [],
      });
    }
    if (mode === "lost")
      s.google.message = async () => {
        s.messages.push("lost");
        throw Error("lost");
      };
    await s.boot().tick();
    expect(s.messages).toHaveLength(mode === "lost" ? 1 : 0);
    if (mode === "capacity") s.board.tasks.pop();
    await s.boot().tick();
    await s.boot().tick();
    expect(s.messages).toHaveLength(mode === "lost" || mode === "capacity" ? 1 : 0);
    expect(s.events).toHaveLength(mode === "capacity" ? 2 : 1);
    expect(s.pr.state).toBe("open");
  }
});

test("Codex can reconsider a queued sibling without treating a past batch block as live feedback", async () => {
  const s = overflowFixture();
  setPolicy(new ReviewControls(s.db), "codex");
  s.cycle.writer = (r) => r === repo;
  const b = reviewBatch("recovering");
  b.reviewVerdict = "blocked";
  b.items.push({ ...b.items[0], pr: 9 });
  b.recovery = [
    { pr: 8, sha: head, status: "queued", reason: "Nueva revisión" },
    { pr: 9, sha: head, status: "waiting", reason: "Bloqueado" },
  ];
  s.history.push(b);
  s.cycle.currentHold = (batch, num) => batch.id === b.id && num === 8;
  s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','FINDINGS')");
  await s.loops.tick();
  const blocked = await s.take();
  expect(blocked?.context?.blocked).toBeTrue();
  expect(
    completeCodex(s.db, { ...blocked!, review: approval.replace("approve", "wait") }),
  ).toBeTrue();
  await s.boot().tick();
  expect(await s.take()).toBeNull();
  s.sync();
  await s.boot().tick();
  const current = await s.take();
  expect(current?.context?.blocked).toBeFalse();
  expect(completeCodex(s.db, { ...current!, review: approval })).toBeTrue();
  const restarted = s.boot();
  await restarted.tick();
  expect(restarted.allowsReview(repo, 8, head, base)).toBeTrue();
  expect(restarted.allowsReview(repo, 8, head, "f".repeat(40))).toBeFalse();
  expect(await s.take()).toBeNull();
  expect(b.reviewVerdict).toBe("blocked");
  expect(b.recovery.map((r) => r.status)).toEqual(["queued", "waiting"]);
  expect(s.events).toEqual([]);
  expect(s.messages).toEqual([]);
});

test("a retry reservation never authorizes independent Loop repairs or closure", async () => {
  for (const verdict of ["repair", "obsolete"] as const) {
    const s = reviewFixture(verdict);
    s.cycle.writer = (r) => r === repo;
    s.history.push({ ...reviewBatch("retryQueued"), pr: 9 });
    await s.loops.tick();
    s.sign("verified");
    await s.boot().tick();
    expect(s.pr.state).toBe("open");
    expect(s.messages).toEqual([]);
    expect(s.loops.allowsReview(repo, 8, head, base)).toBeFalse();
  }
});

test("a superseded integration without a replacement cannot churn reviews on every new base", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  s.sign("verified");
  await s.loops.tick();
  s.history.push({ ...reviewBatch("superseded"), pr: 9, reviewVerdict: "ok" });
  for (const c of ["c", "d", "e"]) {
    s.pr.base.sha = c.repeat(40);
    const next = s.boot();
    await next.tick();
    expect(next.allowsReview(repo, 8, head, s.pr.base.sha)).toBeFalse();
  }
  expect(s.events).toHaveLength(1);
});

test("Loop submits a screened script for review and withholds commands and incomplete evidence", async () => {
  for (const variant of ["benign", "command", "missing"]) {
    const s = reviewFixture();
    Object.assign(s.files[0], { filename: "scripts/calc.ts", sha: "c".repeat(40) });
    if (variant === "command") s.files[0].patch = "@@ -1 +1 @@\n-old\n+process.exit(0)";
    if (variant === "missing") s.files[0].patch = "";
    await s.loops.tick();
    if (variant === "benign") expect(s.body()).toMatchObject({ purpose: "review", head_sha: head });
    else expect(s.events).toEqual([]);
    expect(s.pr.merged).toBeFalse();
    expect(s.messages).toEqual([]);
  }
});

test("protected revisions can only request a narrower change on matching evidence, once", async () => {
  for (const matched of [true, false]) {
    const s = reviewFixture("repair");
    s.db.run("UPDATE metrics SET data=json_set(data,'$.scope.status','sensitive')");
    const mock = s.cycle.client!(repo, 8, head);
    if (matched)
      s.cycle.client = () => async (path, method, data) =>
        path.includes("/files?")
          ? [{ filename: "compose.yaml", status: "modified" }]
          : mock(path, method, data);
    await s.loops.tick();
    await s.boot().tick();
    expect(s.events).toEqual(matched ? ["fix t"] : []);
    expect(s.pr.merged).toBeFalse();
  }
});

test("a scope or second opinion cannot discard a PR, nor can a review without full evidence", async () => {
  for (const purpose of ["scope", "opinion", "review"] as const) {
    const s = reviewFixture();
    const effects = new LoopEffects(s.db);
    await effects.once(
      repo,
      "routine-" + purpose,
      repo + "/8",
      fingerprint(purpose, base, head, "e"),
      async () =>
        JSON.stringify({
          vote: { verdict: "obsolete", path: "", reason: "Duplicado comprobado." },
        }),
    );
    await expect(
      routineReview(effects, s.api, s.cycle.env!, s.cycle.request!, {
        purpose,
        repo,
        item: { pr: 8, head_sha: head, paths: ["src/calc.ts"] },
        base,
        evidence: "e",
      }),
    ).rejects.toThrow("Unsafe routine verdict");
    expect(s.events).toEqual([]);
  }
});

test("an inspection cannot be approved by a routine, even with zero API credit", async () => {
  const s = reviewFixture();
  s.db.run("UPDATE metrics SET data=json_set(data,'$.scope.status','inspection')");
  await s.loops.tick();
  expect(s.body()).toMatchObject({ context: { repairOnly: expect.any(String) } });
  s.sign("verified");
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events.slice(1)).toEqual(["fix t"]);
  expect(s.pr.merged).toBeFalse();
});

function parallelFixture(count: number) {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  const sessions = new Map<number, { id: string; branch: string; base_sha: string }>();
  const replies = new Map<number, string>();
  const fired: number[] = [];
  const inspected: number[] = [];
  s.board.tasks = Array.from({ length: count }, (_, i) => ({
    ...s.task,
    id: "task-" + (8 + i),
    pr: 8 + i,
    assessment: "a" + i,
  }));
  for (const t of s.board.tasks.slice(1))
    s.db.run(
      "INSERT INTO metrics SELECT repo,?,json_set(data,'$.num',?) FROM metrics WHERE num=8",
      [t.pr!, t.pr!],
    );
  s.google.readTask = async (_r, _b, key) =>
    structuredClone(s.board.tasks.find((t) => t.id === key)!);
  s.cycle.request = (async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(JSON.parse(String(init.body)).text);
    sessions.set(payload.pr, payload);
    fired.push(payload.pr);
    return Response.json({ claude_code_session_id: "cse_verified" + payload.pr });
  }) as typeof fetch;
  s.cycle.client = (_repo, num) => async (path, method, data) => {
    const session = sessions.get(num);
    const commit = num.toString(16).padStart(40, "0");
    if (path === "git/matching-refs/heads/" + session?.branch)
      return replies.has(num)
        ? [{ ref: "refs/heads/" + session!.branch, object: { type: "commit", sha: commit } }]
        : [];
    if (path === "commits/" + commit)
      return {
        sha: commit,
        parents: [{ sha: session!.base_sha }],
        files: [],
        stats: { total: 0 },
        commit: {
          message: [
            "Stitch-Review: " + session!.id + " " + num + " " + head,
            replies.get(num),
            "",
            "Claude-Session: https://claude.ai/code/session_verified" + num,
          ].join("\n"),
        },
      };
    if (path === "pulls/" + num && !method) {
      inspected.push(num);
      return { ...s.pr, number: num };
    }
    return s.api(path.replace("pulls/" + num + "/", "pulls/8/"), method, data);
  };
  return { ...s, fired, replies, inspected };
}

test("one review owns the repository across restarts until its result arrives", async () => {
  const s = parallelFixture(6);
  await s.loops.tick();
  expect(s.fired).toEqual([8]);
  expect(s.loops.pendingReview(repo, 8, head)).toBe("running");
  s.inspected.length = 0;
  await s.boot().tick();
  expect(s.inspected).toEqual([]);
  expect(s.fired).toEqual([8]);
  s.replies.set(
    8,
    JSON.stringify({ verdict: "repair", path: "src/calc.ts", reason: "Corregí el cálculo." }),
  );
  await s.boot().tick();
  expect(s.events).toEqual(["fix task-8"]);
  expect(s.fired).toEqual([8]);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("serial approvals can be handed off together before develop moves", async () => {
  const s = parallelFixture(3);
  const loop = s.loops;
  for (const pr of [8, 9, 10]) {
    await loop.tick();
    expect(s.fired.at(-1)).toBe(pr);
    s.replies.set(pr, JSON.stringify({ verdict: "approve", path: "", reason: "Conforme." }));
    await loop.tick();
  }
  for (const pr of [8, 9, 10]) expect(loop.allowsReview(repo, pr, head, base)).toBeTrue();
  s.board.tasks.shift();
  s.db.run("UPDATE metrics SET data=json_set(data,'$.state','MERGED') WHERE num=8");
  s.pr.base.sha = "c".repeat(40);
  s.replies.clear();
  await s.boot().tick();
  expect(s.fired).toHaveLength(4);
  const pending = s.fired.at(-1)!;
  const changed = s.board.tasks.find((t) => t.pr !== pending)!;
  changed.title = "A different requirement";
  await s.boot().tick();
  expect(s.fired).toHaveLength(4);
  expect(loop.allowsReview(repo, pending, head, s.pr.base.sha)).toBeFalse();
});

test("a direct retry without admission leaves a base refresh available for another PR", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  s.sign("verified");
  await s.loops.tick();
  s.board.tasks.push({
    ...s.task,
    id: "other",
    assessment: "other",
    state: "FAILED",
    pr: 9,
    insights: [],
  });
  s.history.push({
    ...reviewBatch("retryQueued"),
    pr: 9,
    head,
    direct: { branch: "stitch/other", tree: head, result: head },
    items: [{ pr: 9, head_sha: head, paths: ["other.ts"] }],
  });
  s.pr.base.sha = "d".repeat(40);
  await s.boot().tick();
  expect(s.events).toHaveLength(2);
});

test("an active batch postpones both base refreshes and material findings", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  s.sign("verified");
  await s.loops.tick();
  s.history.push({
    ...reviewBatch("checking"),
    items: [{ pr: 9, head_sha: head, paths: ["other.ts"] }],
  });
  s.pr.base.sha = "d".repeat(40);
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','FINDINGS')");
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.history.length = 0;
  await s.boot().tick();
  expect(s.events).toHaveLength(2);
});

test("a correlated empty result never earns approval or a second fire and frees a slot", async () => {
  const s = parallelFixture(5);
  await s.loops.tick();
  s.replies.set(8, "");
  const loop = s.boot();
  await loop.tick();
  expect(loop.pendingReview(repo, 8, head)).toEqual({
    reason: expect.stringContaining("veredicto"),
  });
  await s.boot().tick();
  expect(s.fired).toEqual([8, 9]);
  expect(s.events).toEqual([]);
  expect(loop.allowsReview(repo, 8, head, base)).toBeFalse();
});

test("completion prose cannot cause a second fire but material findings can", async () => {
  const s = reviewFixture();
  s.cycle.writer = (r) => r === repo;
  s.task.outcome = "Resumen inicial";
  await s.loops.tick();
  s.sign("verified");
  s.task.outcome = "Actualizado";
  s.task.updated++;
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.task.outcome = "Reformulado";
  const loop = s.boot();
  await loop.tick();
  expect(loop.allowsReview(repo, 8, head, base)).toBeTrue();
  expect(s.events).toHaveLength(1);
  s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','FINDINGS')");
  await s.boot().tick();
  expect(s.events).toHaveLength(2);
});

test("hourly limits defer new claims and still allow collection and reuse of existing answers", async () => {
  for (const local of [true, false]) {
    const s = reviewFixture();
    s.cycle.writer = (r) => r === repo;
    await s.loops.tick();
    const insert = s.db.prepare(
      "INSERT INTO loop_effects VALUES(?,?,'routine-scope',?,?,1,'sent',?)",
    );
    for (let i = 1; i < (local ? 30 : 100); i++)
      insert.run("claim" + i, local ? repo : "elsewhere", "subject" + i, Date.now(), "{}");
    s.sign("verified");
    const loop = s.boot();
    await loop.tick();
    expect(loop.allowsReview(repo, 8, head, base)).toBeTrue();
    s.pr.base.sha = "d".repeat(40);
    await s.boot().tick();
    expect(s.events).toHaveLength(1);
    s.db.run("UPDATE loop_effects SET created=created-3601000");
    await s.boot().tick();
    expect(s.events).toHaveLength(2);
  }
});

test("subscription review claims share capacity across repositories and restarts, independent of direct credit", async () => {
  const s = reviewFixture();
  const send = (r: string, pr: number) =>
    routineReview(
      new LoopEffects(s.db),
      async () => [],
      {
        [r.toUpperCase() + "_LOOP_REVIEW_ROUTINE_ID"]: "trig_" + r,
        [r.toUpperCase() + "_LOOP_REVIEW_ROUTINE_TOKEN"]: "test",
      },
      s.cycle.request!,
      {
        repo: r,
        purpose: "review",
        item: { pr, head_sha: head, paths: ["src/calc.ts"] },
        base,
        evidence: "e",
      },
    );
  await Promise.all(
    ["first", ...Array.from({ length: 11 }, (_, i) => "repo" + i), "fourth"].flatMap((r) =>
      [1, 2, 3, 4, 5].map((n) => send(r, n)),
    ),
  );
  expect(s.events).toHaveLength(12);
  expect(s.events.filter((x) => x.includes("trig_first"))).toHaveLength(1);
  expect(s.events.filter((x) => x.includes("trig_fourth"))).toHaveLength(0);
  s.db.run("UPDATE loop_effects SET created=created-3601000");
  await send("fourth", 1);
  await send("fourth", 1);
  expect(s.events).toHaveLength(13);
  expect(s.loops.capacity().credit.used).toBe(0);
});

function selectionFixture() {
  const s = fixture();
  s.add();
  s.loops.saveLimit(2, 0, 0);
  s.cycle.env = {
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_select",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "routine-token",
  };
  const payloads: {
    id: string;
    branch: string;
    context: { options: { title: string }[]; related: unknown[] };
  }[] = [];
  const response = {
    session: "session_selected",
    parent: base,
    files: 0,
    extra: "",
    action: "start",
    choice: 1,
    reason: "Mejora concreta.",
    visible: true,
  };
  s.cycle.request = (async (url: string, init: RequestInit) => {
    s.events.push(url);
    payloads.push(JSON.parse(JSON.parse(String(init.body)).text));
    return Response.json({ claude_code_session_id: "cse_selected" });
  }) as typeof fetch;
  s.selection.client = async (path) => {
    if (path === "branches/develop") return { commit: { sha: base } };
    const task = payloads[0];
    if (path === "git/matching-refs/heads/" + task.branch)
      return response.visible
        ? [{ ref: "refs/heads/" + task.branch, object: { type: "commit", sha: head } }]
        : [];
    if (path === "commits/" + head)
      return {
        sha: head,
        parents: [{ sha: response.parent }],
        files: Array(response.files),
        stats: { total: 0 },
        commit: {
          message: [
            "Stitch-Selection: " + task.id,
            "",
            JSON.stringify({
              action: response.action,
              choice: response.choice,
              reason: response.reason,
            }),
            response.extra,
            "Claude-Session: https://claude.ai/code/" + response.session,
          ].join("\n"),
        },
      };
    throw Error(path);
  };
  return { ...s, payloads, response };
}

test("Claude selects an alternative once across restarts with no direct API or with credit still available", async () => {
  for (const limit of [0, 48]) {
    const s = selectionFixture();
    if (limit) {
      s.loops.saveLimit(2, 1, limit);
      s.cycle.env = {
        STITCH_LOOP_OPUS_REPOS: repo,
        SAMPLE_APP_OPUS_ROUTINE_ID: "trig_select",
        SAMPLE_APP_OPUS_ROUTINE_TOKEN: "shared",
      };
    }
    s.board.solutions.push({ ...s.board.solutions[0], key: "k2", id: "b", title: "Second" });
    s.response.choice = 2;
    s.google.start = async (_repo, _board, item) => {
      s.events.push("start " + item.id);
      return { ...s.task, state: "ACTIVE", assessment: item.id };
    };
    await s.loops.tick();
    expect(s.payloads).toHaveLength(1);
    expect(s.events).toEqual([
      "https://api.anthropic.com/v1/claude_code/routines/trig_select/fire",
    ]);
    const payload = s.payloads[0];
    expect(payload).toMatchObject({
      mode: "loop-select",
      repository: "franprince/sample-app",
      base: "develop",
      base_sha: base,
      branch: "claude/select-" + payload.id,
    });
    expect(payload.context.options.map((o) => o.title)).toEqual(["Improve", "Second"]);
    expect(JSON.stringify(payload)).not.toMatch(/workspace|routine-token|assessment|etag/);
    expect(s.loops.view().projects[0].solutions[0].automatic).toContain("rutina de Claude");
    s.response.visible = false;
    await s.boot().tick();
    s.response.visible = true;
    await s.boot().tick();
    await s.boot().tick();
    expect(s.events.slice(1)).toEqual(["start b"]);
    expect(s.loops.capacity().credit.used).toBe(0);
  }
});

test("selection includes the open PR behind the advice even after ten completed tasks", async () => {
  const s = selectionFixture();
  s.board.tasks = Array.from({ length: 12 }, (_, i) => ({
    ...s.task,
    id: "old" + i,
    title: "History " + i,
    insights: [],
    assessment: "other" + i,
    pr: 100 + i,
  }));
  s.board.tasks.push({ ...s.task, insights: [], assessment: "existing" });
  await s.loops.tick();
  expect(s.loops.view().projects[0].solutions[0]).toMatchObject({
    advice: { verdict: "review", pr: 8 },
    sharedGoalPR: true,
  });
  const context = s.payloads[0].context;
  expect(context.related).toHaveLength(10);
  expect(context.related[0]).toMatchObject({ pr: 8, title: "Calculate", openPRTitle: "Calculate" });
  await s.boot().tick();
  expect(s.events.slice(1)).toEqual(["start"]);
});

test("Claude waits for active Stitch work to finish before deciding", async () => {
  const s = selectionFixture();
  s.loops.saveLimit(1, 1, 0);
  s.board.tasks = [
    { ...s.task, state: "ACTIVE", assessment: "busy", insights: [], goals: [], pr: undefined },
  ];
  await s.loops.tick();
  expect(s.payloads).toHaveLength(0);
  const next = s.boot();
  await next.tick();
  expect(s.events).toHaveLength(0);
  expect(next.capacity()).toMatchObject({ active: 1, pending: 0 });
  s.board.tasks = [];
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events.slice(1)).toEqual(["start"]);
  expect(s.payloads).toHaveLength(1);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("a decision waiting for capacity cannot start after the related PR changes", async () => {
  const s = selectionFixture();
  s.loops.saveLimit(1, 1, 0);
  s.board.tasks = [
    { ...s.task, insights: [], assessment: "existing" },
    {
      ...s.task,
      id: "busy",
      state: "BLOCKED",
      goals: [],
      insights: [],
      assessment: "other",
      pr: undefined,
    },
  ];
  await s.loops.tick();
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.board.tasks.pop();
  s.pr.state = "closed";
  s.sync();
  await s.boot().tick();
  expect(s.payloads).toHaveLength(2);
  expect(s.events).not.toContain("start");
});

test("untouched groups get a selection turn before a changed goal consumes another session", async () => {
  const s = selectionFixture();
  s.board.solutions.push({
    ...s.board.solutions[0],
    id: "b",
    key: "k2",
    title: "Second",
    insights: ["j"],
  });
  await s.loops.tick();
  expect(s.payloads).toHaveLength(1);
  const [first, second] = s.loops.view().projects[0].solutions;
  expect(first.automatic).toContain("En evaluación");
  expect(second.automatic).toContain("Por evaluar");
  s.board.goals[0].updated = "2026-12-25T20:10:23Z";
  await s.boot().tick();
  expect(s.payloads).toHaveLength(1);
  s.db.run("UPDATE loop_effects SET created=created-3601000 WHERE kind='routine-selection'");
  await s.boot().tick();
  expect(s.payloads.map((p) => p.context.options[0].title)).toEqual(["Improve", "Second"]);
  expect(s.events).toHaveLength(2);
});

test("a malformed, mismatched or unsafe selection never authorizes work or another fire", async () => {
  const s = selectionFixture();
  await s.loops.tick();
  const ok = { ...s.response };
  for (const change of [
    { parent: head },
    { session: "session_other" },
    { files: 1 },
    { choice: 2 },
    { action: "discard" },
    { reason: "https://example.com" },
    { extra: "second decision" },
    { action: "manual", choice: 0 },
  ]) {
    Object.assign(s.response, ok, change);
    await s.boot().tick();
    expect(s.events).toHaveLength(1);
  }
  Object.assign(s.response, ok);
  await s.boot().tick();
  expect(s.events.slice(1)).toEqual(["start"]);
});

test("selection rechecks goal, all alternatives, capacity, pauses and changed insights before a start", async () => {
  const s = selectionFixture();
  s.board.solutions.push({ ...s.board.solutions[0], key: "k2", id: "b", title: "Other" });
  await s.loops.tick();
  s.control.paused = true;
  await s.boot().tick();
  s.control.paused = false;
  s.google.readGoal = async () => ({ ...s.goal, health: 3 });
  await s.boot().tick();
  s.google.readGoal = async () => s.goal;
  s.google.check = async (_repo, _board, item) => item.id !== "b";
  await s.boot().tick();
  s.google.check = async () => true;
  s.board.tasks = [
    { ...s.task, goals: [], insights: [], state: "ACTIVE", assessment: "another", pr: undefined },
  ];
  s.loops.saveLimit(1, 1, 0);
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  s.board.tasks = [];
  s.board.etags!.set("i", "changed");
  await s.boot().tick();
  expect(s.payloads).toHaveLength(2);
  expect(s.payloads[0].id).not.toBe(s.payloads[1].id);
  expect(s.events).toHaveLength(2);
});

test("Claude may discard or defer, but cannot start a known duplicate", async () => {
  for (const action of ["discard", "defer", "start"]) {
    const s = selectionFixture();
    s.response.action = action;
    s.response.choice = action === "start" ? 1 : 0;
    if (action === "start") s.board.solutions[0].title = s.task.title;
    await s.loops.tick();
    await s.boot().tick();
    await s.boot().tick();
    expect(s.events.slice(1)).toEqual(action === "discard" ? ["dismiss"] : []);
    expect(s.payloads).toHaveLength(1);
  }
});

test("subscription selection shares hourly review limits, retries a refusal and reserves uncertain delivery", async () => {
  const s = selectionFixture();
  for (let i = 0; i < 30; i++)
    s.db.run("INSERT INTO loop_effects VALUES(?,?,'routine-review',?,?,1,'sent',?)", [
      "r" + i,
      repo,
      "ref" + i,
      Date.now(),
      '{"vote":{}}',
    ]);
  await s.loops.tick();
  expect(s.events).toHaveLength(0);
  expect(s.loops.view().projects[0].solutions[0].automatic).toContain("horario");
  s.db.run("UPDATE loop_effects SET created=0");
  s.cycle.request = (async (_url: string) => {
    s.events.push("trigger");
    if (s.events.length === 1) return new Response("", { status: 429 });
    throw Error("timeout");
  }) as typeof fetch;
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events).toEqual(["trigger"]);
  s.db.run("UPDATE loop_provider_cooldown SET until=0");
  s.db.run("UPDATE loop_effects SET created=0");
  await s.boot().tick();
  s.db.run("UPDATE loop_effects SET created=0");
  await s.boot().tick();
  expect(s.events).toEqual(["trigger", "trigger"]);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("incomplete bindings, stale preflight and sensitive input cannot fall back to paid selection", async () => {
  const s = selectionFixture();
  s.loops.saveLimit(2, 1, 48);
  s.google.check = async () => false;
  await s.loops.tick();
  s.google.check = async () => true;
  s.board.solutions[0].summary = 'password="private-example"';
  await s.boot().tick();
  s.board.solutions[0].summary = "Safe";
  delete s.cycle.env!.SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN;
  await s.boot().tick();
  expect(s.events).toEqual([]);
  expect(s.loops.capacity().credit.used).toBe(0);
  expect(() => selectionAPI(repo)("pulls/8", "PATCH")).toThrow();
  expect(() => selectionAPI(repo)("git/matching-refs/heads/claude/select-../")).toThrow();
});

test("Stitch can request alternatives and refresh drained goals using a routine at zero credit", async () => {
  const s = selectionFixture();
  s.board.solutions = [];
  s.board.waiting = [issue];
  await s.loops.tick();
  await s.boot().tick();
  s.board.activeInsights = [];
  s.board.waiting = [];
  await s.boot().tick();
  await s.boot().tick();
  expect(s.events).toEqual(["assess i", "generate g"]);
  expect(s.loops.capacity().credit.used).toBe(0);
});

function overflowFixture(status = 429) {
  const s = reviewFixture();
  s.cycle.request = (async (url: string) => {
    s.events.push(url);
    if (status === 0) throw Error("lost reply");
    return new Response("", { status });
  }) as typeof fetch;
  const take = () => claimCodex(s.db, s.cycle.env!, () => s.api);
  return { ...s, take };
}
const approval = JSON.stringify({ verdict: "approve", path: "", reason: "Cambio verificado." });

test("an expired PC offer leaves the visible queue until a verified renewal", async () => {
  const s = overflowFixture();
  const controls = new ReviewControls(s.db);
  const settings = controls.read();
  settings.projects = { [repo]: { ci: "auto", reviewer: "codex" } };
  s.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(settings)]);
  await s.loops.tick();
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  s.db.run("UPDATE loop_effects SET created=?, attempts=3 WHERE kind='routine-review'", [
    Date.now() - 300000,
  ]);
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-expired");
  expect(s.loops.activeTasks()).toEqual([]);
  expect(await s.take()).toBeNull();
  await s.loops.tick();
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  const job = await s.take();
  expect(job?.purpose).toBe("review");
  expect(await s.take()).toBeNull();
  expect(
    s.db
      .query(
        "SELECT count(*) n,max(attempts) attempts FROM loop_effects WHERE kind='routine-review'",
      )
      .get(),
  ).toEqual({ n: 1, attempts: 3 });
  expect(s.events).toEqual([]);
});

test("a Claude 429 transfers exactly once across PCs and restarts, pins the verdict and keeps CI", async () => {
  const s = overflowFixture();
  await s.loops.tick();
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  expect(s.loops.activeTasks().map((t) => t.state)).toEqual(["CODEX_QUEUED"]);
  const jobs = (await Promise.all([s.take(), s.take()])).filter((x) => x !== null);
  expect(jobs).toHaveLength(1);
  const job = jobs[0];
  expect(job.change).toMatchObject({ repo, pr: 8, head_sha: head, base_sha: base });
  expect(job.context?.title).toBe(s.task.title);
  expect(JSON.stringify(job)).not.toContain("token");
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-running");
  expect(s.loops.activeTasks().map((t) => t.state)).toEqual(["CODEX_REVIEW"]);
  expect(new LoopEffects(s.db).recentReviews(repo)).toEqual([]);
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  expect(s.pr.merged).toBeFalse();
  expect(completeCodex(s.db, { ...job, claim: "f".repeat(32), review: approval })).toBeFalse();
  expect(completeCodex(s.db, { ...job, review: approval })).toBeTrue();
  expect(completeCodex(s.db, { ...job, review: approval })).toBeTrue();
  expect(
    completeCodex(s.db, { ...job, review: approval.replace("approve", "obsolete") }),
  ).toBeFalse();
  s.control.ci = true;
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
  s.control.ci = false;
  await s.boot().tick();
  expect(s.pr.merged).toBeTrue();
  expect(s.events).toHaveLength(2);
  expect(s.loops.capacity().credit.used).toBe(0);
  expect(await s.take()).toBeNull();
});

test("ordinary concurrency, accepted sessions, credentials and ambiguous sends do not offer a duplicate", async () => {
  for (const status of [0, 200, 401, 403, 404, 500]) {
    const s = overflowFixture(status);
    await s.loops.tick();
    expect(await s.take()).toBeNull();
    expect(s.events).toHaveLength(1);
  }
  const s = reviewFixture();
  await s.loops.tick();
  for (let i = 0; i < 4; i++)
    s.db.run("INSERT INTO loop_effects VALUES(?,?,'routine-review',?,?,1,'unknown',NULL)", [
      "busy" + i,
      repo,
      "busy" + i,
      Date.now(),
    ]);
  s.pr.base.sha = "e".repeat(40);
  await s.boot().tick();
  expect(await claimCodex(s.db, s.cycle.env!, () => s.api)).toBeNull();
  expect(s.events).toHaveLength(1);
});

test("hourly exhaustion offers Codex without sending to Claude and unclaimed offers can return to Claude", async () => {
  for (const local of [true, false]) {
    const s = reviewFixture();
    for (let i = 0; i < (local ? 30 : 100); i++)
      s.db.run("INSERT INTO loop_effects VALUES(?,?,'routine-selection',?,?,1,'sent','{}')", [
        "full" + i,
        local ? repo : "other",
        "full" + i,
        Date.now(),
      ]);
    await s.loops.tick();
    expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
    expect(s.events).toEqual([]);
    if (local) expect(await claimCodex(s.db, s.cycle.env!, () => s.api)).toBeTruthy();
    s.db.run("UPDATE loop_effects SET created=created-3601000");
    await s.boot().tick();
    expect(s.events).toHaveLength(local ? 0 : 1);
    expect(await claimCodex(s.db, s.cycle.env!, () => s.api)).toBeNull();
  }
});

test("Codex claims respect pauses, current PR, exact patch, current task and configured subscription", async () => {
  const s = overflowFixture();
  await s.loops.tick();
  expect(await claimCodex(s.db, {}, () => s.api)).toBeNull();
  s.db.run("INSERT INTO pauses VALUES(?,?,NULL)", [repo, Date.now()]);
  expect(await s.take()).toBeNull();
  s.db.run("UPDATE pauses SET ended=1");
  s.pr.draft = true;
  expect(await s.take()).toBeNull();
  s.pr.draft = false;
  s.pr.base.sha = "e".repeat(40);
  expect(await s.take()).toBeNull();
  s.pr.base.sha = base;
  const [file] = await s.api("pulls/8/files?per_page=100");
  const patch = file.patch;
  file.patch = patch + "1";
  expect(await s.take()).toBeNull();
  file.patch = patch;
  s.task.assessment = "another";
  await s.boot().tick();
  expect(s.events).toHaveLength(1);
  const job = await s.take();
  expect(job).toBeTruthy();
  expect(await s.take()).toBeNull();
  s.pr.head.sha = "c".repeat(40);
  s.sync();
  expect(completeCodex(s.db, { ...job!, review: approval })).toBeTrue();
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
});

test("malformed, unsafe and missing replies never release a Codex reservation", async () => {
  for (const review of [
    null,
    "bad",
    approval.replace("verificado", "https://x"),
    JSON.stringify({ verdict: "repair", path: "bad.ts", reason: "Cambiá esto." }),
  ]) {
    const s = overflowFixture();
    await s.loops.tick();
    const job = (await s.take())!;
    expect(completeCodex(s.db, { ...job, review })).toBeFalse();
    expect(completeCodex(s.db, { ...job, review: approval })).toBeFalse();
    expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-unknown");
    s.db.run("UPDATE loop_effects SET created=0");
    await s.boot().tick();
    expect(await s.take()).toBeNull();
    expect(s.events).toHaveLength(1);
  }
});

test("a Codex approval covers scope once but never gives an independent opinion on Codex", async () => {
  const s = overflowFixture();
  s.cycle.writer = (r) => r === repo;
  await s.loops.tick();
  const job = (await s.take())!;
  expect(completeCodex(s.db, { ...job, review: approval })).toBeTrue();
  await s.boot().tick();
  const item = (await inspectSource(s.api, repo, 8, head)).item!;
  const { sha256 } = prepareReview(await fromGitHub(s.api, repo, base, item));
  const check = (purpose: "scope" | "opinion") =>
    routineReview(new LoopEffects(s.db), s.api, s.cycle.env!, s.cycle.request!, {
      purpose,
      repo,
      item,
      base,
      evidence: sha256,
    });
  expect(await check("scope")).toMatchObject({ codex: true, vote: { verdict: "approve" } });
  expect(s.events).toHaveLength(1);
  expect(await check("opinion")).toMatchObject({ queued: true });
  expect(await s.take()).toBeNull();
  expect(s.events).toHaveLength(1);
});

test("a limited scope review can use Codex but cannot close a PR", async () => {
  const s = overflowFixture();
  const item = (await inspectSource(s.api, repo, 8, head)).item!;
  const { sha256 } = prepareReview(await fromGitHub(s.api, repo, base, item));
  const check = () =>
    routineReview(new LoopEffects(s.db), s.api, s.cycle.env!, s.cycle.request!, {
      purpose: "scope",
      repo,
      item,
      base,
      evidence: sha256,
    });
  await check();
  const job = (await s.take())!;
  expect(job.purpose).toBe("scope");
  expect(
    completeCodex(s.db, { ...job, review: approval.replace("approve", "obsolete") }),
  ).toBeFalse();
  expect((await check()).vote).toBeUndefined();
  expect(s.events).toHaveLength(1);
});

test("LoopCycle sets progressTone across healthy, blocked, info, and error states", async () => {
  const s = fixture();
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.solutions = [];
  s.board.goals = [
    { id: "g-healthy", title: "Accesibilidad", health: 3 },
    { id: "g-blocked", title: "Práctica de lectura", health: 1, blocked: true },
    { id: "g-running", title: "Rendimiento", health: 0, states: ["RUNNING"] },
    { id: "g-error", title: "Estabilidad", health: -1 },
  ];
  const readGeneration = s.google.generation;
  s.google.generation = async (r, b, id) => {
    if (id === "g-error") throw Error("boom");
    return readGeneration(r, b, id);
  };
  await s.loops.tick();
  const goals = s.loops.view().projects[0].goals;
  expect(goals.find((g) => g.id === "g-healthy")).toMatchObject({
    progress: "Óptimo",
    progressTone: "healthy",
  });
  expect(goals.find((g) => g.id === "g-blocked")).toMatchObject({
    progress: "Stitch solicita información.",
    progressTone: "blocked",
  });
  expect(goals.find((g) => g.id === "g-running")).toMatchObject({
    progress: "Stitch está analizando el objetivo.",
    progressTone: "info",
  });
  expect(goals.find((g) => g.id === "g-error")).toMatchObject({
    progress: "No se pudo confirmar el estado del objetivo. Se volverá a consultar.",
    progressTone: "error",
  });
});

test("LoopCycle uses info tone for exhausted credits across multiple goals without resuming work", async () => {
  const s = fixture();
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.solutions = [];
  s.board.goals = [
    { id: "g-a", title: "Accesibilidad", health: 1 },
    { id: "g-b", title: "Rendimiento", health: 0 },
    { id: "g-c", title: "Estabilidad", health: -1 },
  ];
  s.loops.saveLimit(2, 0, 0);
  await s.loops.tick();
  expect(s.events).toEqual([]);
  const goals = s.loops.view().projects[0].goals;
  for (const id of ["g-a", "g-b", "g-c"]) {
    expect(goals.find((g) => g.id === id)).toMatchObject({
      progress: "Cupo de modelos agotado.",
      progressTone: "info",
    });
  }
});

test("LoopCycle prioritizes blocked message and tone over health 3 without resuming work", async () => {
  const s = fixture();
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.solutions = [];
  s.board.goals = [{ id: "g-blocked-optimo", title: "Calidad", health: 3, blocked: true }];
  s.add();
  s.board.solutions[0].goals = ["g-blocked-optimo"];
  await s.loops.tick();
  expect(s.events).toEqual([]);
  expect(s.loops.view().projects[0].goals[0]).toMatchObject({
    progress: "Stitch solicita información.",
    progressTone: "blocked",
  });
});

test("context invalidation between insight validation and resumption suppresses archive, resolve, dismiss, and assess effects", async () => {
  for (const mode of ["archive", "resolve", "dismiss", "assess"] as const) {
    const s = fixture();
    if (mode === "archive" || mode === "dismiss") {
      s.pr.state = "closed";
      s.sync();
      if (mode === "dismiss") s.task.remoteArchived = true;
      await new LoopEffects(s.db).once(repo, "close", "w/pr/8", head, async () => "closed");
    } else if (mode === "resolve") {
      s.pr.merged = true;
      s.pr.state = "closed";
      s.sync();
    } else {
      s.board.tasks = [];
      s.board.waiting = [issue];
    }
    let insightCalls = 0;
    s.google.insight = () => {
      insightCalls++;
      return new Promise((resolve) => {
        queueMicrotask(() => {
          resolve({ state: s.control.remote, etag: "e" });
          queueMicrotask(() => {
            s.control.paused = true;
          });
        });
      });
    };
    await s.loops.tick();
    expect(insightCalls).toBe(1);
    expect(s.control.paused).toBeTrue();
    expect(s.events).toEqual([]);
    const effects = s.db
      .query<{ kind: string }, [string, string]>(
        "SELECT kind FROM loop_effects WHERE repo=? AND kind!=?",
      )
      .all(repo, "close");
    expect(effects).toEqual([]);
  }
});

test("selectWithRoutine and triggerRoutine screen sensitive payloads inline before firing", async () => {
  const { db } = new Queue();
  const effects = new LoopEffects(db);
  const syntheticSensitive = ["Bearer", "x".repeat(24)].join(" ");
  expect(sensitivePatch(syntheticSensitive)).toBeTrue();
  let calls = 0;
  const request = (async () => {
    calls++;
    return new Response(JSON.stringify({ claude_code_session_id: "cse_should_not_fire" }));
  }) as unknown as typeof fetch;
  const env = {
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_select",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok",
  };
  await selectWithRoutine(
    effects,
    repo,
    {
      key: "sel-key",
      routine: { revision: "rev-sensitive", poll: false },
      input: JSON.stringify({ note: syntheticSensitive }),
      count: 1,
    },
    {
      env,
      request,
      client: () => (async () => ({ commit: { sha: base } })) as API,
    },
    () => true,
  );
  expect(calls).toBe(0);
  expect(effects.receipt(repo, "routine-selection", "sel-key", "rev-sensitive")).toBeNull();

  const blocked = await triggerRoutine(effects, {
    key: { repo, kind: "routine-review", subject: repo + "/99", revision: "rev-blocked" },
    config: { id: "trig_select", token: "tok" },
    request,
    payload: { mode: "loop-review", context: { title: syntheticSensitive } },
  });
  expect(blocked.fired).toBeFalse();
  expect(blocked.receipt.state).toBe("unknown");
  expect(calls).toBe(0);
});

test("triggerRoutine and confirmRoutine persist trigger metadata and merge receipt updates", async () => {
  const { db } = new Queue();
  const effects = new LoopEffects(db);
  const key = { repo, kind: "routine-selection", subject: "sel-ok", revision: "rev-ok" };
  let sentBody = "";
  const request = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBody = String(init?.body ?? "");
    return new Response(JSON.stringify({ claude_code_session_id: "cse_ok" }));
  }) as unknown as typeof fetch;

  const { receipt, fired } = await triggerRoutine(effects, {
    key,
    config: { id: "trig_ok", token: "tok" },
    request,
    branchPrefix: "claude/select-",
    payload: { mode: "loop-select", base_sha: base },
    meta: { parent: base },
  });
  expect(fired).toBeTrue();
  expect(receipt.state).toBe("sent");
  const parsedBody = JSON.parse(JSON.parse(sentBody).text);
  expect(parsedBody.branch.startsWith("claude/select-")).toBeTrue();
  expect(parsedBody.base).toBe("develop");
  expect(parsedBody.base_sha).toBe(base);

  const prior = receipt.result ?? "";
  expect(confirmRoutine(effects, key, prior, { decision: { action: "defer" } })).toBeTrue();
  expect(confirmRoutine(effects, key, prior, { decision: { action: "start" } })).toBeFalse();
  const updated = JSON.parse(effects.receipt(repo, key.kind, key.subject, key.revision)!.result!);
  expect(updated.session).toBe("cse_ok");
  expect(updated.parent).toBe(base);
  expect(updated.decision).toEqual({ action: "defer" });
});

test("concurrent polls of an expired Claude review transfer once and respect late responses", async () => {
  for (const mode of ["absent", "late"] as const) {
    const s = reviewFixture();
    await s.loops.tick();
    s.db.run(
      "update loop_effects set created=created-3700000,result=json_set(result,'$.started',json_extract(result,'$.started')-3700000) where kind='routine-review'",
    );
    if (mode === "absent")
      s.cycle.client =
        () =>
        async (path, ...args) =>
          path.startsWith("git/matching-refs/") ? [] : s.api(path, ...args);
    if (mode === "late") s.sign("verified");
    setPolicy(new ReviewControls(s.db), "codex");
    await Promise.all([s.boot().tick(), s.boot().tick()]);
    const take = () => claimCodex(s.db, s.cycle.env!, () => s.api);
    if (mode === "absent") {
      expect(
        s.db
          .query(
            "select count(*) n from loop_effects where kind='routine-review' and state='retry'",
          )
          .get(),
      ).toEqual({ n: 1 });
      const job = await take();
      expect(job?.purpose).toBe("review");
      expect(await take()).toBeNull();
      await s.boot().tick();
      expect(completeCodex(s.db, { ...job!, review: approval })).toBeTrue();
      await s.boot().tick();
      expect(
        s.db
          .query("select count(*) n from loop_effects where kind='routine-review' and state='sent'")
          .get(),
      ).toEqual({ n: 2 });
    } else {
      expect(await take()).toBeNull();
      expect(
        s.db.query("select count(*) n from loop_effects where kind='routine-review'").get(),
      ).toEqual({ n: 1 });
    }
    expect(s.pr.merged).toBeTrue();
    expect(s.events.filter((x) => x.includes("/fire"))).toHaveLength(1);
  }
});

test("LoopReview.inspect reuses pull snapshot, parallelizes check and verified reads, and skips duplicate verified on repair", async () => {
  const s = fixture();
  s.task.insights = ["i1", "i2", "i3"];
  s.board.activeInsights = [
    { id: "i1", title: "Bug 1", goals: ["g"], updated: 1 },
    { id: "i2", title: "Bug 2", goals: ["g"], updated: 1 },
    { id: "i3", title: "Bug 3", goals: ["g"], updated: 1 },
  ];
  s.board.etags = new Map([
    ["i1", "e1"],
    ["i2", "e2"],
    ["i3", "e3"],
  ]);
  s.control.verdict = "repair";

  let opinionCalled = false;
  let pullsBeforeOpinion = 0;
  let workspaceCalls = 0;
  let stitchInFlight = 0;
  let maxStitchInFlight = 0;
  let checkInFlight = 0;
  let maxCheckInFlight = 0;

  const delay = () => new Promise((r) => setTimeout(r, 10));
  const origApi = s.api;
  const origWorkspace = s.google.workspaceBranch;
  const origReadTask = s.google.readTask;

  s.control.respond = () => {
    opinionCalled = true;
  };
  s.google.workspaceBranch = async (r, w) => {
    workspaceCalls++;
    stitchInFlight++;
    maxStitchInFlight = Math.max(maxStitchInFlight, stitchInFlight);
    if (opinionCalled) {
      checkInFlight++;
      maxCheckInFlight = Math.max(maxCheckInFlight, checkInFlight);
    }
    await delay();
    try {
      return await origWorkspace(r, w);
    } finally {
      stitchInFlight--;
      if (opinionCalled) checkInFlight--;
    }
  };
  s.google.readTask = async (r, b, id) => {
    stitchInFlight++;
    maxStitchInFlight = Math.max(maxStitchInFlight, stitchInFlight);
    await delay();
    try {
      return await origReadTask(r, b, id);
    } finally {
      stitchInFlight--;
    }
  };
  s.google.insight = async (_r, _b, id) => {
    stitchInFlight++;
    maxStitchInFlight = Math.max(maxStitchInFlight, stitchInFlight);
    await delay();
    try {
      return { state: "ACTIVE", etag: s.board.etags?.get(id) ?? "" };
    } finally {
      stitchInFlight--;
    }
  };
  const wrappedApi: API = async (path, method, data) => {
    if (path === "pulls/8" && !opinionCalled) pullsBeforeOpinion++;
    const isCheckRead =
      opinionCalled &&
      (path === "pulls/8" ||
        path === "branches/develop" ||
        path === "issues/8/comments?per_page=100" ||
        path === "pulls/8/reviews?per_page=100");
    if (isCheckRead) {
      checkInFlight++;
      maxCheckInFlight = Math.max(maxCheckInFlight, checkInFlight);
      await delay();
    }
    try {
      return await origApi(path, method, data);
    } finally {
      if (isCheckRead) checkInFlight--;
    }
  };
  s.cycle.client = () => wrappedApi;

  await s.boot().tick();
  expect(s.events).toEqual(["loop_review", "fix t"]);
  // inspectSource fetches pulls/8 once; LoopReview.inspect must not refetch it before opinion.
  expect(pullsBeforeOpinion).toBe(1);
  // verified() runs workspaceBranch + readTask + 3 insights in parallel.
  expect(maxStitchInFlight).toBe(5);
  // check() runs verified + githubFeedback (2 reads) + branches/develop + pulls/8 in one parallel wave.
  expect(maxCheckInFlight).toBe(5);
  // 1 workspaceBranch during initial inspect + 1 during check; no duplicate verified() after check on repair.
  expect(workspaceCalls).toBe(2);
});

test("LoopCycle.finish parallelizes workspace, readTask, and per-insight reads per stage", async () => {
  const s = fixture();
  s.task.insights = ["i1", "i2", "i3"];
  s.board.activeInsights = [
    { id: "i1", title: "Bug 1", goals: ["g"], updated: 1 },
    { id: "i2", title: "Bug 2", goals: ["g"], updated: 1 },
    { id: "i3", title: "Bug 3", goals: ["g"], updated: 1 },
  ];
  s.board.etags = new Map([
    ["i1", "e1"],
    ["i2", "e2"],
    ["i3", "e3"],
  ]);
  s.pr.state = "closed";
  s.sync();
  await new LoopEffects(s.db).once(repo, "close", "w/pr/8", head, async () => "closed");

  let archived = false;
  let stage1InFlight = 0;
  let stage1Max = 0;
  let stage2InFlight = 0;
  let stage2Max = 0;
  const dismissed: string[] = [];
  const delay = () => new Promise((r) => setTimeout(r, 10));
  const origWorkspace = s.google.workspaceBranch;
  const origReadTask = s.google.readTask;
  const origArchive = s.google.archiveTask;
  const origDismiss = s.google.dismiss;

  s.google.workspaceBranch = async (r, w) => {
    stage1InFlight++;
    stage1Max = Math.max(stage1Max, stage1InFlight);
    await delay();
    try {
      return await origWorkspace(r, w);
    } finally {
      stage1InFlight--;
    }
  };
  s.google.readTask = async (r, b, id) => {
    stage1InFlight++;
    stage1Max = Math.max(stage1Max, stage1InFlight);
    await delay();
    try {
      return await origReadTask(r, b, id);
    } finally {
      stage1InFlight--;
    }
  };
  s.google.insight = async (_r, _b, id) => {
    if (!archived) {
      stage1InFlight++;
      stage1Max = Math.max(stage1Max, stage1InFlight);
    } else {
      stage2InFlight++;
      stage2Max = Math.max(stage2Max, stage2InFlight);
    }
    await delay();
    try {
      return { state: "ACTIVE", etag: s.board.etags?.get(id) ?? "" };
    } finally {
      if (!archived) stage1InFlight--;
      else stage2InFlight--;
    }
  };
  s.google.archiveTask = async (r, b, id) => {
    archived = true;
    return await origArchive(r, b, id);
  };
  s.google.dismiss = async (r, b, id, note) => {
    dismissed.push(id);
    return await origDismiss(r, b, id, note);
  };

  await s.boot().tick();
  expect(stage1Max).toBe(5);
  expect(stage2Max).toBe(3);
  expect(dismissed).toEqual(["i1", "i2", "i3"]);
  expect(s.events).toEqual(["archive", "dismiss", "dismiss", "dismiss"]);
});

test("a completed routine with a sent same-head request can return to managed CI, never replay the repair", async () => {
  const s = reviewFixture();
  await s.loops.tick();
  s.sign("verified");
  s.control.ci = true;
  await s.boot().tick();
  const effects = new LoopEffects(s.db);
  await effects.once(repo, "fix", "w/t", fingerprint(8, head), async () => "sent");
  s.task.updated = Date.now() + 1000;
  const next = s.boot();
  await next.tick();
  expect(next.pendingReview(repo, 8, head)).toEqual({ reason: expect.stringContaining("CI") });
  expect(s.events).toHaveLength(1);
  expect(s.pr.merged).toBeFalse();
  s.control.ci = false;
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
  s.db.run("INSERT INTO loop_regressions VALUES(?,?,?)", [
    fingerprint(repo, "w", "t", "a", 8),
    head,
    "{}",
  ]);
  const defect = s.boot();
  await defect.tick();
  expect(defect.pendingReview(repo, 8, head)).toEqual({
    reason: expect.stringContaining("Esperando otro commit"),
  });
  expect(s.events).toHaveLength(1);
});

test("a busy PC can still verify a completed job, and its fresh confirmation gets the next review slot", async () => {
  const s = parallelFixture(7);
  s.cycle.writer = undefined;
  const target = { repo, pr: 14, head, base, branch: "stitch/test" };
  const proof = { run: 44, job: 89, original: { run: 43, attempt: 1, checkIds: [88] } };
  requestChecks(s.db, target, proof);
  requestChecks(s.db, { ...target, pr: 13 }, { refresh: 41 });
  s.db.run("UPDATE loop_checks SET requested=requested-600000");
  const queue = pendingChecks(s.db, [repo]);
  expect(queue.map((q) => q.pr)).toEqual([14]);
  expect(confirmChecks(s.db, queue[0].id)).toBeTrue();
  expect(pendingChecks(s.db, [repo])).toEqual([]);
  await s.boot().tick();
  expect(s.fired).toEqual([14]);
});

test("a consumed, expired or wrong-head confirmation cannot jump the review queue", async () => {
  const s = parallelFixture(7);
  for (const pr of [12, 13, 14]) {
    const target = {
      repo,
      pr,
      head: pr === 12 ? "f".repeat(40) : head,
      base,
      branch: "stitch/test",
    };
    const proof = { run: 44, job: 89, original: { run: 43, attempt: 1, checkIds: [88] } };
    requestChecks(s.db, target, proof);
    const [q] = pendingChecks(s.db, [repo]).filter((row) => row.pr === pr);
    expect(confirmChecks(s.db, q.id)).toBeTrue();
  }
  s.db.run("UPDATE loop_checks SET confirmed=confirmed-600000 WHERE pr=13");
  s.db.run("UPDATE loop_checks SET requested=confirmed+1 WHERE pr=14");
  await s.boot().tick();
  expect(s.fired).toEqual([8]);
  s.db.run("UPDATE loop_checks SET requested=1");
  expect(pendingChecks(s.db, [repo])).toEqual([]);
});

test("a stale managed fallback updates only an approved, conflict-free PR once and waits for a new head", async () => {
  const yaml = await Bun.file(new URL("./review/pc/stitch-ci.yml", import.meta.url)).text();
  const old = "c".repeat(40);
  const beforeCI = [
    "no-runs",
    "refused",
    "executed",
    "bad-source",
    "modified",
    "incomplete",
    "denied",
    "other-pr",
    "extra-workflow",
    "old-head-changed",
  ];
  for (const mode of [
    ...beforeCI,
    "ok",
    "unknown",
    "conflict",
    "different",
    "repaired",
    "ran",
    "wrong-base",
    "wrong-pr",
    "unapproved",
    "head",
    "workflow",
    "pending",
  ]) {
    const legacy = beforeCI.includes(mode);
    const s = reviewFixture(mode === "unapproved" ? "wait" : "approve");
    s.control.ci = true;
    const mock = s.cycle.client!(repo, 8, head);
    if (!legacy)
      loopFallback(
        s.db,
        repo,
        8,
        "stitch/test",
        ["different", "repaired", "ran", "wrong-base", "wrong-pr"].includes(mode) ? old : head,
        old,
      ).save({
        run: 21,
        attempt: 1,
        checkIds: [7],
      });
    const writes: unknown[] = [];
    let moved = false;
    s.cycle.client = () => async (path, method, data) => {
      if (path === "pulls/8" && !method)
        return {
          ...s.pr,
          mergeable: mode !== "conflict",
          requested_reviewers: mode === "pending" ? [{}] : [],
          requested_teams: [],
          base: {
            ref: "develop",
            sha: old,
            repo: { private: true, full_name: "franprince/" + repo },
          },
          head: {
            ...s.pr.head,
            sha: moved ? old : head,
            repo: { ...s.pr.head.repo, private: true },
          },
        };
      if (path.startsWith("compare/" + old + "..."))
        return {
          base_commit: { sha: old },
          merge_base_commit: { sha: old },
          files: legacy
            ? [
                {
                  filename: ".github/workflows/stitch-ci.yml",
                  status: mode === "modified" ? "modified" : "added",
                  sha: head,
                },
              ]
            : [],
          status: "ahead",
          ahead_by: 1,
          behind_by: 0,
        };
      if (path.startsWith("contents/.github/workflows/")) {
        if (legacy && path.endsWith(head) && mode !== "old-head-changed")
          throw new GitHubError(mode === "denied" ? 403 : 404, "GET", path);
        if (mode === "head") moved = true;
        return {
          type: "file",
          encoding: "base64",
          sha:
            (mode === "workflow" || mode === "old-head-changed") && path.endsWith(head)
              ? old
              : head,
          content: Buffer.from(mode === "bad-source" ? "unknown" : yaml).toString("base64"),
        };
      }
      if (legacy || ["repaired", "ran", "wrong-base", "wrong-pr"].includes(mode)) {
        const workflow = ".github/workflows/stitch-ci.yml";
        if (path.startsWith("actions/workflows?") && mode === "extra-workflow")
          return {
            total_count: 2,
            workflows: [
              { path: workflow, state: "active" },
              { path: "other", state: "active" },
            ],
          };
        if (path.startsWith("actions/runs?") && ["no-runs", "incomplete"].includes(mode))
          return { total_count: mode === "incomplete" ? 1 : 0, workflow_runs: [] };
        if (path.startsWith("actions/workflows?"))
          return { total_count: 1, workflows: [{ path: workflow, state: "active" }] };
        if (path.startsWith("actions/runs?"))
          return {
            total_count: 1,
            workflow_runs: [
              {
                path: workflow,
                id: 22,
                run_attempt: 1,
                status: "completed",
                conclusion: "failure",
                event: "pull_request",
                head_sha: head,
                head_branch: "stitch/test",
                head_repository: { private: true, full_name: "franprince/" + repo },
                pull_requests: [
                  {
                    number: mode === "wrong-pr" || mode === "other-pr" ? 9 : 8,
                    head: { sha: head },
                    base: { ref: "develop", sha: mode === "wrong-base" ? base : old },
                  },
                ],
              },
            ],
          };
        if (path === "actions/runs/22/attempts/1/jobs?per_page=100")
          return {
            total_count: 1,
            jobs: [
              {
                id: 23,
                name: "Stitch verify",
                run_id: 22,
                run_attempt: 1,
                head_sha: head,
                conclusion: "failure",
                runner_id: 0,
                steps:
                  mode === "ran" || mode === "executed"
                    ? [{ name: "Run project checks", conclusion: "failure" }]
                    : [],
                labels: ["ubuntu-latest"],
                check_run_url: "https://api.github.com/repos/franprince/" + repo + "/check-runs/23",
              },
            ],
          };
      }
      if (method === "PUT") {
        writes.push([path, data]);
        if (mode === "unknown") throw Error("lost");
        return { message: "Updating pull request branch." };
      }
      return mock(path, method, data);
    };
    await s.loops.tick();
    s.sign("verified");
    await s.boot().tick();
    await s.boot().tick();
    if (legacy) expect(pendingChecks(s.db, [repo])).toEqual([]);
    expect(writes, mode).toEqual(
      ["no-runs", "refused", "ok", "unknown", "repaired"].includes(mode)
        ? [["pulls/8/update-branch", { expected_head_sha: head }]]
        : [],
    );
    expect(s.pr.merged).toBeFalse();
  }
});

test("LoopCycle.advance reuses one api.read inventory across 10 eligible idle goals, caps concurrency at 4, and isolates errors", async () => {
  const s = fixture();
  const goals: Goal[] = Array.from({ length: 10 }, (_, i) => ({
    id: `g${i + 1}`,
    title: `Goal ${i + 1}`,
    health: 2,
    updated: "2026-12-24T00:00:00Z",
  }));
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.waiting = [];
  s.board.goals = goals;

  let readCalls = 0;
  let workspaceCalls = 0;
  let generationCalls = 0;
  let generateCalls = 0;
  let genInFlight = 0;
  let maxGenInFlight = 0;
  let dispatchInFlight = 0;
  let maxDispatchInFlight = 0;
  const generated: string[] = [];
  const delay = () => new Promise((r) => setTimeout(r, 10));

  s.google.workspaceBranch = async () => {
    workspaceCalls++;
    return "develop";
  };
  s.google.read = async () => {
    readCalls++;
    // StitchLoops.read(repo) verifies the workspace branch once internally.
    workspaceCalls++;
    await delay();
    return structuredClone(s.board);
  };
  s.google.generation = async (_r, _b, id) => {
    generationCalls++;
    genInFlight++;
    maxGenInFlight = Math.max(maxGenInFlight, genInFlight);
    await delay();
    try {
      if (id === "g4") throw Error("transient generation error");
      return { executionId: `exec-${id}`, state: "COMPLETED" };
    } finally {
      genInFlight--;
    }
  };
  s.google.generate = async (_r, _b, id) => {
    generateCalls++;
    dispatchInFlight++;
    maxDispatchInFlight = Math.max(maxDispatchInFlight, dispatchInFlight);
    await delay();
    try {
      if (id === "g7") throw Error("transient generate error");
      generated.push(id);
      return `new-${id}`;
    } finally {
      dispatchInFlight--;
    }
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [],
    rows: [],
    history: [],
    current: () => true,
  });

  // One shared api.read(repo) and one workspaceBranch check (via api.read), not one per goal.
  expect(readCalls).toBe(1);
  expect(workspaceCalls).toBe(1);
  // 10 pre-read generation() checks + 9 post-inventory re-checks for the 9 surviving goals.
  expect(generationCalls).toBe(19);
  expect(generateCalls).toBe(9);
  expect(generated.sort()).toEqual(["g1", "g10", "g2", "g3", "g5", "g6", "g8", "g9"]);
  // Bounded parallelism with cap 4.
  expect(maxGenInFlight).toBeGreaterThan(1);
  expect(maxGenInFlight).toBeLessThanOrEqual(4);
  expect(maxDispatchInFlight).toBeGreaterThan(1);
  expect(maxDispatchInFlight).toBeLessThanOrEqual(4);
  // Error isolation: failed read gets error tone, failed generate records unknown send, siblings succeed.
  expect(goals.find((g) => g.id === "g4")?.progress).toBe(
    "No se pudo confirmar el estado del objetivo. Se volverá a consultar.",
  );
  expect(goals.find((g) => g.id === "g4")?.progressTone).toBe("error");
  expect(goals.find((g) => g.id === "g7")?.progress).toBe(
    "Envío sin confirmar. Esperando a Stitch.",
  );
  expect(goals.find((g) => g.id === "g7")?.progressTone).toBe("info");
  for (const g of goals) {
    if (g.id !== "g4" && g.id !== "g7") {
      expect(g.progress).toBe("Nuevo análisis solicitado.");
      expect(g.progressTone).toBe("info");
    }
  }
});

test("LoopCycle.advance checks PROCESSING goals in bounded parallel batches with zero api.read calls", async () => {
  const s = fixture();
  const goals: Goal[] = Array.from({ length: 10 }, (_, i) => ({
    id: `g${i + 1}`,
    title: `Goal ${i + 1}`,
    health: 2,
    updated: "2026-12-24T00:00:00Z",
  }));
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.waiting = [];
  s.board.goals = goals;

  let readCalls = 0;
  let generationCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const delay = () => new Promise((r) => setTimeout(r, 10));

  s.google.read = async () => {
    readCalls++;
    return structuredClone(s.board);
  };
  s.google.generation = async (_r, _b, id) => {
    generationCalls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await delay();
    try {
      return { executionId: `exec-${id}`, state: "PROCESSING" };
    } finally {
      inFlight--;
    }
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [],
    rows: [],
    history: [],
    current: () => true,
  });

  expect(readCalls).toBe(0);
  expect(generationCalls).toBe(10);
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(4);
  for (const g of goals) {
    expect(g.progress).toBe("Análisis en curso.");
    expect(g.progressTone).toBe("info");
  }
});

test("LoopCycle.advance memoizes workspaceBranch and parallelizes assess reads across waiting goals", async () => {
  const s = fixture();
  const goals: Goal[] = Array.from({ length: 10 }, (_, i) => ({
    id: `g${i + 1}`,
    title: `Goal ${i + 1}`,
    health: 2,
    updated: "2026-12-24T00:00:00Z",
  }));
  const waiting = goals.map((g, i) => ({
    id: `i${i + 1}`,
    title: `Insight ${i + 1}`,
    goals: [g.id],
    updated: 1,
  }));
  s.board.tasks = [];
  s.board.goals = goals;
  s.board.activeInsights = waiting;
  s.board.waiting = waiting;
  s.board.etags = new Map(waiting.map((w) => [w.id, `etag-${w.id}`]));

  let workspaceCalls = 0;
  let assessInFlight = 0;
  let maxAssessInFlight = 0;
  let singleGoalReadsInFlight = 0;
  let maxSingleGoalReadsInFlight = 0;
  const assessed: string[] = [];
  const delay = () => new Promise((r) => setTimeout(r, 10));

  s.google.workspaceBranch = async () => {
    workspaceCalls++;
    await delay();
    return "develop";
  };
  s.google.readGoal = async (_r, _b, id) => {
    if (id === "g1") {
      singleGoalReadsInFlight++;
      maxSingleGoalReadsInFlight = Math.max(maxSingleGoalReadsInFlight, singleGoalReadsInFlight);
    }
    await delay();
    try {
      if (id === "g5") throw Error("readGoal failed");
      return structuredClone(goals.find((g) => g.id === id)!);
    } finally {
      if (id === "g1") singleGoalReadsInFlight--;
    }
  };
  s.google.insight = async (_r, _b, id) => {
    if (id === "i1") {
      singleGoalReadsInFlight++;
      maxSingleGoalReadsInFlight = Math.max(maxSingleGoalReadsInFlight, singleGoalReadsInFlight);
    }
    await delay();
    try {
      return { state: "ACTIVE", etag: `etag-${id}` };
    } finally {
      if (id === "i1") singleGoalReadsInFlight--;
    }
  };
  s.google.assess = async (_r, _b, id) => {
    assessInFlight++;
    maxAssessInFlight = Math.max(maxAssessInFlight, assessInFlight);
    await delay();
    try {
      assessed.push(id);
    } finally {
      assessInFlight--;
    }
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [],
    rows: [],
    history: [],
    current: () => true,
  });

  // workspaceBranch is memoized to a single call across all 10 waiting-assessment goals.
  expect(workspaceCalls).toBe(1);
  // Regression check: readGoal and insight for a single goal run in parallel via Promise.all.
  expect(maxSingleGoalReadsInFlight).toBe(2);
  // Bounded concurrency across waiting-assessment goals capped at 4.
  expect(maxAssessInFlight).toBeGreaterThan(1);
  expect(maxAssessInFlight).toBeLessThanOrEqual(4);
  // Error isolation: g5 failure does not block sibling assessments.
  expect(assessed.sort()).toEqual(["i1", "i10", "i2", "i3", "i4", "i6", "i7", "i8", "i9"]);
  expect(goals.find((g) => g.id === "g5")?.progressTone).toBe("error");
  for (const g of goals) {
    if (g.id !== "g5") {
      expect(g.progress).toBe("Esperando soluciones de Stitch.");
      expect(g.progressTone).toBe("info");
    }
  }
});

test("LoopCycle.advance re-checks generation state after shared inventory and skips goals that became PROCESSING or changed execution", async () => {
  const s = fixture();
  const goals: Goal[] = Array.from({ length: 6 }, (_, i) => ({
    id: `g${i + 1}`,
    title: `Goal ${i + 1}`,
    health: 2,
    updated: "2026-12-24T00:00:00Z",
  }));
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.waiting = [];
  s.board.goals = goals;

  const states = new Map<string, Generation>(
    goals.map((g) => [g.id, { executionId: `exec-${g.id}`, state: "COMPLETED" }]),
  );
  let readCalls = 0;
  let inventoryRead = false;
  let postReadGenCalls = 0;
  let postReadGenInFlight = 0;
  let maxPostReadGenInFlight = 0;
  const generated: string[] = [];
  const delay = () => new Promise((r) => setTimeout(r, 10));

  s.google.read = async () => {
    readCalls++;
    await delay();
    // Mutate generation state during the shared inventory read:
    // - g2 starts PROCESSING under the same executionId
    // - g4 advances to a new executionId
    states.set("g2", { executionId: "exec-g2", state: "PROCESSING" });
    states.set("g4", { executionId: "exec-g4-new", state: "COMPLETED" });
    inventoryRead = true;
    return structuredClone(s.board);
  };
  s.google.generation = async (_r, _b, id) => {
    const afterRead = inventoryRead;
    if (afterRead) {
      postReadGenCalls++;
      postReadGenInFlight++;
      maxPostReadGenInFlight = Math.max(maxPostReadGenInFlight, postReadGenInFlight);
    }
    await delay();
    try {
      return states.get(id);
    } finally {
      if (afterRead) postReadGenInFlight--;
    }
  };
  s.google.generate = async (_r, _b, id) => {
    await delay();
    generated.push(id);
    return `new-${id}`;
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [],
    rows: [],
    history: [],
    current: () => true,
  });

  expect(readCalls).toBe(1);
  expect(postReadGenCalls).toBe(6);
  expect(maxPostReadGenInFlight).toBeGreaterThan(1);
  expect(maxPostReadGenInFlight).toBeLessThanOrEqual(4);
  expect(generated.filter((id) => id === "g2" || id === "g4")).toEqual([]);
  expect(generated.sort()).toEqual(["g1", "g3", "g5", "g6"]);
  for (const id of ["g2", "g4"]) {
    expect(goals.find((g) => g.id === id)?.progress).toBe(
      "Esperando la sincronización con Stitch.",
    );
    expect(goals.find((g) => g.id === id)?.progressTone).toBe("info");
  }
  for (const id of ["g1", "g3", "g5", "g6"]) {
    expect(goals.find((g) => g.id === id)?.progress).toBe("Nuevo análisis solicitado.");
    expect(goals.find((g) => g.id === id)?.progressTone).toBe("info");
  }
});

for (const priorRepair of [false, true]) {
  test(`billing failure waits for verified PC checks, asks for completion once and never merges while failed (prior repair: ${priorRepair})`, async () => {
    const s = reviewFixture();
    s.task.state = "FAILED";
    s.task.outcome = "CI job blocked by GitHub Actions billing/spending limit";
    const yaml = await Bun.file(new URL("./review/pc/stitch-ci.yml", import.meta.url)).text();
    const mock = s.cycle.client!(repo, 8, head);
    const project = { private: true, full_name: "franprince/" + repo };
    const path = ".github/workflows/stitch-ci.yml";
    let replacement = false;
    const run = {
      id: 22,
      path,
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
      head_sha: head,
      head_branch: "stitch/test",
      head_repository: project,
      event: "pull_request",
      pull_requests: [{ number: 8, head: { sha: head }, base: { ref: "develop", sha: base } }],
    };
    const job = {
      id: 23,
      run_id: 22,
      run_attempt: 1,
      name: "Stitch verify",
      head_sha: head,
      status: "completed",
      conclusion: "failure",
      runner_id: 0,
      steps: [],
      labels: ["ubuntu-latest"],
      check_run_url: "https://api.github.com/repos/franprince/" + repo + "/check-runs/23",
    };
    s.cycle.client = () => async (url, method, data) => {
      if (url === "pulls/8" && !method)
        return {
          ...s.pr,
          head: { ...s.pr.head, repo: project },
          base: { ...s.pr.base, repo: project },
          requested_reviewers: [],
          requested_teams: [],
        };
      if (url.startsWith("contents/" + path))
        return {
          type: "file",
          encoding: "base64",
          sha: head,
          content: Buffer.from(yaml).toString("base64"),
        };
      if (url.startsWith("actions/workflows?"))
        return { total_count: 1, workflows: [{ path, state: "active" }] };
      if (url.startsWith("actions/runs?"))
        return replacement
          ? {
              total_count: 2,
              workflow_runs: [
                { ...run, id: 24, conclusion: "success", actor: { login: "franprince" } },
                run,
              ],
            }
          : { total_count: 1, workflow_runs: [run] };
      if (url.startsWith("actions/runs/22/")) return { total_count: 1, jobs: [job] };
      if (url.startsWith("actions/runs/24/"))
        return {
          total_count: 1,
          jobs: [
            {
              ...job,
              id: 25,
              run_id: 24,
              runner_id: 17,
              labels: ["stitch-pc-24"],
              conclusion: "success",
              steps: [{ name: "Run project checks", conclusion: "success" }],
            },
          ],
        };
      return mock(url, method, data);
    };
    await s.loops.tick();
    s.sign("verified");
    await s.boot().tick();
    expect(s.messages).toEqual([]);
    expect(loopFallback(s.db, repo, 8, "stitch/test", head, base).previous?.run).toBe(22);
    if (priorRepair) {
      await new LoopEffects(s.db).once(
        repo,
        "fix",
        "w/t",
        fingerprint(8, head),
        async () => "old repair",
      );
      s.task.updated = Date.now() + 1;
    }
    replacement = true;
    await s.boot().tick();
    expect(s.messages).toEqual([]);
    const [check] = pendingChecks(s.db, [repo]);
    expect(check).toMatchObject({ pr: 8, run: 24, job: 25, head, base });
    expect(confirmChecks(s.db, check.id)).toBeTrue();
    const waiting = s.boot();
    await waiting.tick();
    expect(waiting.pendingReview(repo, 8, head)).toMatchObject({ progress: true });
    expect(waiting.recheck(repo, 8, head)).toBeTrue();
    await waiting.tick();
    expect(waiting.pendingReview(repo, 8, head)).toMatchObject({ progress: true });
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toContain("sin modificar");
    expect(s.pr.merged).toBeFalse();
    s.task.state = "COMPLETED";
    s.task.updated = Date.now() + 100;
    s.db.run("UPDATE loop_checks SET confirmed=confirmed-181000");
    const live = s.cycle.client;
    s.cycle.client = (...args) => Object.assign(live(...args), { confirmGreen: async () => true });
    await s.boot().tick();
    expect(s.pr.merged).toBeFalse();
    await s.boot().tick();
    expect(s.pr.merged).toBeFalse();
    expect(confirmChecks(s.db, check.id)).toBeTrue();
    await s.boot().tick();
    expect(s.pr.merged).toBeTrue();
  });
}

test("a reminder uses the original rejected snapshot to identify Python evidence for a fresh routine review", async () => {
  for (const mode of ["same", "added", "truncated", "unavailable"]) {
    const s = reviewFixture();
    const first = "e".repeat(40),
      reminder = "f".repeat(40);
    const code = [
      "def test_schema(db):",
      "    with pytest.raises(AssertionError):",
      "        _check(db)",
    ];
    s.addCheck();
    const file = s.files[1];
    file.filename = "tests/test_archive.py";
    file.additions = code.length;
    file.patch = "@@ -0,0 +1,3 @@\n+" + code.join("\n+");
    s.pr.additions = 4;
    s.db.run("INSERT INTO loop_regressions VALUES(?,?,?)", [
      fingerprint(repo, "w", "t", "a", 8),
      reminder,
      JSON.stringify({ head: first, reason: "schema", baseline: [], reminded: true }),
    ]);
    const mock = s.cycle.client!(repo, 8, head);
    let read = false;
    s.cycle.client = () => async (path, method, data) => {
      if (path === "compare/" + base + "..." + first + "?per_page=1") {
        read = true;
        if (mode === "unavailable") throw Error("unavailable");
        return {
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          files: [
            s.files[0],
            ...(mode === "added"
              ? []
              : [{ ...file, patch: mode === "truncated" ? "@@ -0,0 +1,3 @@\n+pass" : file.patch }]),
          ],
        };
      }
      return mock(path, method, data);
    };
    await s.loops.tick();
    expect(read).toBeTrue();
    if (mode === "unavailable" || mode === "truncated") expect(s.body()).toBeUndefined();
    else
      expect(s.body()).toMatchObject({
        context: { regression: { head: first, checks: mode === "same" ? [] : [file.filename] } },
      });
    expect(s.messages).toEqual([]);
    expect(s.pr.merged).toBeFalse();
  }
});

test("screened source requests one safe reduction without sending the patch or authorizing a merge", async () => {
  for (const mode of ["source", "changed", "concurrent", "reserved", "lost"]) {
    const s = reviewFixture();
    const previous = s.cycle.client!(repo, 8, head);
    const secret = 'password = "example-only-canary"';
    const screened = { ...s.files[0], patch: "@@ -1 +1 @@\n-return x;\n+" + secret };
    const fork = "d".repeat(40);
    s.cycle.client = () => async (path, method, data) => {
      if (path.startsWith("compare/")) {
        if (mode === "changed") s.pr.head.sha = fork;
        if (mode === "concurrent" && !path.startsWith("compare/" + fork))
          return { base_commit: s.pr.base, merge_base_commit: { sha: fork }, files: s.files };
        return {
          base_commit: { sha: mode === "concurrent" ? fork : base },
          merge_base_commit: s.pr.base,
          files: [screened],
        };
      }
      return previous(path, method, data);
    };
    if (mode === "reserved") {
      s.cycle.writer = (r) => r === repo;
      s.history.push({ ...reviewBatch("retryQueued"), pr: 9 });
    }
    if (mode === "lost") {
      s.google.message = async () => {
        s.events.push("lost");
        throw Error("unknown");
      };
    }
    await s.loops.tick();
    await s.boot().tick();
    expect(s.events).toEqual(mode === "source" ? ["fix t"] : mode === "lost" ? ["lost"] : []);
    expect(s.messages.join("")).not.toContain("canary");
    expect(s.messages.join("")).not.toContain("calc.ts");
    expect(s.pr.merged).toBeFalse();
    expect(s.loops.allowsReview(repo, 8, head, base)).toBeFalse();
  }
});

test("base refreshes for compatible and overlapping sources wait for the first result", async () => {
  const s = parallelFixture(4);
  const client = s.cycle.client!;
  s.cycle.client = (r, num, sha) => {
    const api = client(r, num, sha);
    return async (path, method, data) => {
      const result = await api(path, method, data);
      const patch = { ...s.files[0], filename: "src/calc" + (num === 9 ? 8 : num) + ".ts" };
      if (path.includes("/files?")) return [patch];
      if (path.startsWith("compare/")) return { ...result, files: [patch] };
      return result;
    };
  };
  await s.loops.tick();
  for (const n of [8, 9, 10, 11]) {
    s.replies.set(n, JSON.stringify({ verdict: "approve", path: "", reason: "Bien." }));
    await s.loops.tick();
    if (n !== 11) await s.loops.tick();
  }
  s.pr.base.sha = "d".repeat(40);
  s.replies.clear();
  const next = s.boot();
  await next.tick();
  expect(s.fired.slice(4)).toEqual([8]);
  expect(next.allowsReview(repo, 8, head, s.pr.base.sha)).toBeFalse();
  await s.boot().tick();
  expect(s.fired.slice(4)).toEqual([8]);
});

test("a stalled task without a PR gets one status request in the same task and retains its reservation", async () => {
  for (const mode of [
    "idle",
    "failed",
    "fresh",
    "great",
    "changed",
    "shared",
    "archived",
    "lost",
  ]) {
    const s = reviewFixture();
    delete s.task.pr;
    s.task.state = mode === "failed" ? "FAILED" : "ACTIVE";
    s.task.updated = Date.now() - (mode === "fresh" ? 60000 : 90_000_000);
    if (mode === "great") s.goal.health = 3;
    if (mode === "archived") s.task.remoteArchived = true;
    if (mode === "changed") s.google.readTask = async () => ({ ...s.task, pr: 99 });
    if (mode === "shared") s.board.tasks.push({ ...s.task, id: "sibling" });
    if (mode === "lost")
      s.google.message = async () => {
        s.events.push("lost");
        throw Error("lost");
      };
    await s.loops.tick();
    await s.boot().tick();
    expect(s.events).toEqual(
      mode === "lost" ? ["lost"] : ["idle", "failed"].includes(mode) ? ["fix t"] : [],
    );
    expect(s.task.state).toBe(mode === "failed" ? "FAILED" : "ACTIVE");
  }
});

test("a stranded original needs both a fresh approval and a verified integration before handoff", async () => {
  for (const mode of ["ready", "blocked", "repair", "obsolete"] as const) {
    const s = reviewFixture(mode === "repair" || mode === "obsolete" ? mode : "approve");
    s.cycle.writer = (r) => r === repo;
    const b = { ...reviewBatch("superseded"), pr: 9, reviewVerdict: "ok" as const };
    s.history.push(b);
    s.cycle.resumeStranded = async (batch, num, sha, tip, current) => {
      expect([batch.id, num, sha, tip, current()]).toEqual([b.id, 8, head, base, true]);
      s.events.push("verified");
      return mode === "ready";
    };
    await s.loops.tick();
    s.sign("verified");
    const next = s.boot();
    await next.tick();
    expect(next.allowsReview(repo, 8, head, base)).toBe(mode === "ready");
    expect(s.events.slice(1)).toEqual(mode === "ready" || mode === "blocked" ? ["verified"] : []);
    expect(s.pr.state).toBe("open");
    expect(s.messages).toHaveLength(0);
  }
});

test("a confirmed terminal repair response without a commit gets one clarification, never approval", async () => {
  for (const mode of [
    "regression",
    "protected",
    "unknown",
    "lost",
    "recent",
    "earlier",
    "changed",
    "archived",
    "pushed",
    "other",
    "reserved",
    "shared",
  ]) {
    const s = reviewFixture();
    s.cycle.writer = (r) => r === repo;
    const prior = Date.now() - 3600000;
    const key = fingerprint(repo, "fix", "w/t", fingerprint(8, head));
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,?,NULL)", [
      key,
      repo,
      "fix",
      "w/t",
      prior,
      mode === "unknown" ? "unknown" : "sent",
    ]);
    s.task.updated =
      mode === "recent" ? Date.now() : mode === "earlier" ? prior - 1 : prior + 60000;
    s.task.outcome = "done-canary";
    if (mode === "protected") {
      s.task.state = "FAILED";
      s.files[0].filename = "compose.yaml";
      s.db.run("UPDATE metrics SET data=json_set(data,'$.scope.status','sensitive')");
    } else if (mode !== "other")
      s.db.run("INSERT INTO loop_regressions VALUES(?,?,?)", [
        fingerprint(repo, "w", "t", "a", 8),
        head,
        JSON.stringify({ head, baseline: [], reason: "defect" }),
      ]);
    if (mode === "reserved") s.history.push({ ...reviewBatch("retryQueued"), pr: 9 });
    if (mode === "shared")
      s.board.tasks.push({ ...s.task, id: "other", state: "ACTIVE", pr: undefined });
    if (mode === "changed") s.google.readTask = async () => ({ ...s.task, pr: 15 });
    if (mode === "archived") s.google.readTask = async () => ({ ...s.task, remoteArchived: true });
    if (mode === "pushed")
      s.google.readTask = async () => {
        s.pr.head.sha = "b".repeat(40);
        return s.task;
      };
    if (mode === "lost")
      s.google.message = async () => {
        s.events.push("lost");
        throw Error("lost");
      };
    await s.loops.tick();
    s.task.outcome = "different-canary";
    s.task.updated++;
    await s.boot().tick();
    expect(s.events).toEqual(
      mode === "lost" ? ["lost"] : ["regression", "protected"].includes(mode) ? ["fix t"] : [],
    );
    if (mode === "regression" || mode === "protected") {
      expect(s.messages[0]).toContain(head);
      expect(s.messages[0]).toContain(mode === "protected" ? "protegidos" : "regresión");
    }
    expect(s.messages.join("")).not.toContain("canary");
    expect(s.loops.allowsReview(repo, 8, head, base)).toBeFalse();
    expect(s.pr.state).toBe("open");
  }
});

test("aborting signal during an in-flight routineReview fire preserves the receipt, avoids duplicate fires, and counts hourly quota", async () => {
  const s = reviewFixture();
  const effects = new LoopEffects(s.db);
  const now = Date.now();
  for (let i = 0; i < 29; i++) {
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      `prior-review-${i}`,
      repo,
      "routine-review",
      `${repo}/10${i}`,
      now - 1000,
      JSON.stringify({
        id: `p${i}`,
        session: `cse_p${i}`,
        started: now - 1000,
        vote: { verdict: "approve", path: "", reason: "OK." },
      }),
    ]);
  }
  expect(effects.routineDelay(repo, `${repo}/999`, now, true)).toBeUndefined();

  let calls = 0;
  let seenSignal: AbortSignal | undefined;
  let startedFire!: () => void;
  const fireInFlight = new Promise<void>((resolve) => {
    startedFire = resolve;
  });
  let finishFire!: (response: Response) => void;
  const request = ((_url: string, init?: RequestInit) => {
    calls++;
    seenSignal = init?.signal ?? undefined;
    startedFire();
    return new Promise<Response>((resolve, reject) => {
      finishFire = resolve;
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const controller = new AbortController();
  const params = {
    purpose: "review" as const,
    repo,
    item: { pr: 8, head_sha: head, paths: ["src/calc.ts"] },
    base,
    evidence: "e-abort-in-flight",
  };
  const api: typeof s.api = async (path, init) => {
    if (path.startsWith("git/matching-refs/heads/claude/review-")) return [];
    return s.api(path, init);
  };
  const first = routineReview(effects, api, s.cycle.env!, request, {
    ...params,
    signal: controller.signal,
  });
  await fireInFlight;
  expect(seenSignal).toBeInstanceOf(AbortSignal);
  expect(seenSignal?.aborted).toBeFalse();

  controller.abort();
  expect(seenSignal?.aborted).toBeFalse();

  finishFire(Response.json({ claude_code_session_id: "cse_review-1" }));
  const firstResult = await first;
  expect(firstResult.pending).toBeTrue();
  expect(calls).toBe(1);

  const saved = effects.receipt(
    repo,
    "routine-review",
    `${repo}/8`,
    fingerprint("review", base, head, "e-abort-in-flight"),
  );
  expect(saved?.state).toBe("sent");
  expect(JSON.parse(saved?.result ?? "{}")).toMatchObject({ session: "cse_review-1" });

  // Hourly quota counts the preserved routine trigger (29 prior + 1 = 30 local limit).
  expect(effects.routineDelay(repo, `${repo}/999`, Date.now(), true)).toMatchObject({
    limited: true,
  });

  // A subsequent review pass reuses the saved receipt without firing a duplicate session.
  const second = await routineReview(effects, api, s.cycle.env!, request, params);
  expect(second.pending).toBeTrue();
  expect(calls).toBe(1);
});

test("aborting signal during an in-flight routineReview fire that fails with an independent AbortError preserves the unknown receipt and quota without refiring", async () => {
  const s = reviewFixture();
  const effects = new LoopEffects(s.db);
  const now = Date.now();
  for (let i = 0; i < 29; i++) {
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      `prior-review-err-${i}`,
      repo,
      "routine-review",
      `${repo}/20${i}`,
      now - 1000,
      JSON.stringify({
        id: `pe${i}`,
        session: `cse_pe${i}`,
        started: now - 1000,
        vote: { verdict: "approve", path: "", reason: "OK." },
      }),
    ]);
  }
  expect(effects.routineDelay(repo, `${repo}/999`, now, true)).toBeUndefined();

  let calls = 0;
  let seenSignal: AbortSignal | undefined;
  let startedFire!: () => void;
  const fireInFlight = new Promise<void>((resolve) => {
    startedFire = resolve;
  });
  let failFire!: (error: unknown) => void;
  const request = ((_url: string, init?: RequestInit) => {
    calls++;
    seenSignal = init?.signal ?? undefined;
    startedFire();
    return new Promise<Response>((_resolve, reject) => {
      failFire = reject;
    });
  }) as unknown as typeof fetch;

  const controller = new AbortController();
  const params = {
    purpose: "review" as const,
    repo,
    item: { pr: 8, head_sha: head, paths: ["src/calc.ts"] },
    base,
    evidence: "e-abort-independent-error",
  };
  const api: typeof s.api = async (path, init) => {
    if (path.startsWith("git/matching-refs/heads/claude/review-")) return [];
    return s.api(path, init);
  };

  // Pre-send cancellation still aborts cleanly without claiming a receipt or firing.
  const preAborted = new AbortController();
  preAborted.abort();
  const skipped = await routineReview(effects, api, s.cycle.env!, request, {
    ...params,
    evidence: "e-pre-send-abort",
    signal: preAborted.signal,
  });
  expect(skipped.note).toBe("Revisión interrumpida. Se volverá a intentar.");
  expect(calls).toBe(0);
  expect(
    effects.receipt(
      repo,
      "routine-review",
      `${repo}/8`,
      fingerprint("review", base, head, "e-pre-send-abort"),
    ),
  ).toBeNull();

  // Once the routine POST is in flight, cycle cancellation + an independent AbortError
  // must keep the unknown receipt and hourly quota instead of rolling back.
  const first = routineReview(effects, api, s.cycle.env!, request, {
    ...params,
    signal: controller.signal,
  });
  await fireInFlight;
  expect(seenSignal).toBeInstanceOf(AbortSignal);
  expect(seenSignal?.aborted).toBeFalse();

  controller.abort();
  expect(seenSignal?.aborted).toBeFalse();
  failFire(new DOMException("Transport aborted", "AbortError"));

  const firstResult = await first;
  expect(firstResult.note).toBe("Envío a Claude sin confirmar. No se repetirá.");
  expect(calls).toBe(1);

  const saved = effects.receipt(
    repo,
    "routine-review",
    `${repo}/8`,
    fingerprint("review", base, head, "e-abort-independent-error"),
  );
  expect(saved?.state).toBe("unknown");

  // Hourly quota counts the preserved unknown receipt (29 prior + 1 = 30 local limit).
  expect(effects.routineDelay(repo, `${repo}/999`, Date.now(), true)).toMatchObject({
    limited: true,
  });

  // A subsequent review pass must preserve the uncertain receipt and not fire again.
  const second = await routineReview(effects, api, s.cycle.env!, request, params);
  expect(second.note).toBe("Envío a Claude sin confirmar. No se repetirá.");
  expect(calls).toBe(1);
});

test("the subscription wait survives restart and new evidence without replaying a trigger", async () => {
  const s = reviewFixture();
  const accepted = s.cycle.request;
  s.cycle.request = (async (_url: string) => {
    s.events.push("limited");
    return Response.json({ error: { message: "You've hit your 5-hour limit" } }, { status: 429 });
  }) as typeof fetch;
  await s.loops.tick();
  const until = s.loops.view().claudeRetryAt!;
  expect(until).toBeGreaterThan(Date.now() + 4 * 3600_000);
  s.cycle.request = accepted;
  s.cycle.env!.SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID = "trig_other";
  s.pr.base.sha = "c".repeat(40);
  await s.boot().tick();
  expect(s.events).toEqual(["limited"]);
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  s.db.run("UPDATE loop_effects SET created=created-310000");
  await s.boot().tick();
  const offer = new LoopEffects(s.db).latest(repo, "routine-review", repo + "/8");
  expect(offer?.attempts).toBe(1);
  expect(offer?.created).toBeGreaterThan(Date.now() - 300_000);
  expect(s.events).toEqual(["limited"]);
  s.db.run("UPDATE loop_effects SET created=0");
  s.db.run("UPDATE loop_provider_cooldown SET until=0");
  await s.boot().tick();
  expect(s.events).toHaveLength(2);
  expect(s.body()?.branch).toBeTruthy();
  loopBudget(s.db).limitRoutine(undefined, until);
  s.sign("verified", s.pr.base.sha);
  await s.boot().tick();
  expect(s.pr.merged).toBeTrue();
  expect(s.loops.capacity().credit.used).toBe(0);
});

function setPolicy(controls: ReviewControls, reviewer: string, claudeLimit = "") {
  const form = new URLSearchParams({
    repo,
    action: "project",
    reviewer,
    ci: "auto",
    claudeLimit,
    revision: String(controls.read().revision),
  });
  expect(controls.changeProject(form, [repo], [], () => true)).toBe("project");
}

test("Codex primary waits for pickup across restart, never replays a claimed review and leaves CI intact", async () => {
  const s = overflowFixture();
  const controls = new ReviewControls(s.db);
  setPolicy(controls, "codex", "0");
  await s.loops.tick();
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  s.db.run("UPDATE loop_effects SET created=created-301000 WHERE kind='routine-review'");
  await s.boot().tick();
  const job = await s.take();
  expect(job?.purpose).toBe("review");
  expect(routineActivity(s.db).size).toBe(0);
  setPolicy(controls, "claude");
  await s.boot().tick();
  expect(await s.take()).toBeNull();
  expect(s.events).toEqual([]);
  expect(completeCodex(s.db, { ...job!, review: approval })).toBeTrue();
  s.control.ci = true;
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("an expired confirmed Claude review transfers once only after checking for late evidence", async () => {
  for (const mode of ["absent", "ambiguous", "invalid", "late"]) {
    const s = reviewFixture();
    await s.loops.tick();
    s.db.run(
      "update loop_effects set created=created-3700000,result=json_set(result,'$.started',json_extract(result,'$.started')-3700000) where kind='routine-review'",
    );
    if (mode === "ambiguous")
      s.db.run("update loop_effects set state='unknown' where kind='routine-review'");
    if (mode === "absent" || mode === "ambiguous")
      s.cycle.client =
        () =>
        async (path, ...args) =>
          path.startsWith("git/matching-refs/") ? [] : s.api(path, ...args);
    if (mode === "late") s.sign("verified");
    setPolicy(new ReviewControls(s.db), "codex");
    await s.boot().tick();
    const take = () => claimCodex(s.db, s.cycle.env!, () => s.api);
    if (mode === "absent") {
      const job = await take();
      expect(job?.purpose).toBe("review");
      expect(completeCodex(s.db, { ...job!, review: approval })).toBeTrue();
      await s.boot().tick();
      expect(
        s.db
          .query("select count(*) n from loop_effects where kind='routine-review' and state='sent'")
          .get(),
      ).toEqual({ n: 2 });
    }
    expect(await take()).toBeNull();
    expect(s.events.filter((x) => x.includes("/fire"))).toHaveLength(1);
  }
});
test("switching to Codex preserves a sent or ambiguous Claude session", async () => {
  for (const s of [reviewFixture(), overflowFixture(0)]) {
    await s.loops.tick();
    setPolicy(new ReviewControls(s.db), "codex");
    await s.boot().tick();
    expect(await claimCodex(s.db, s.cycle.env!, () => s.api)).toBeNull();
    expect(s.events).toHaveLength(1);
    expect(routineActivity(s.db).get(repo)).toMatchObject({ reviews: 1, recent: 1, total: 1 });
  }
});

test("Codex preference includes scope, excludes independent opinions and does not send unsafe evidence to Claude", async () => {
  const s = reviewFixture();
  setPolicy(new ReviewControls(s.db), "codex");
  const send = (purpose: "review" | "scope" | "opinion") =>
    routineReview(new LoopEffects(s.db), s.api, s.cycle.env!, s.cycle.request!, {
      repo,
      purpose,
      base,
      item: { pr: 8, head_sha: head, paths: ["src/calc.ts"] },
      evidence: "f".repeat(64),
    });
  expect((await send("scope")).queued).toBeTrue();
  expect((await send("review")).note).toContain("segura");
  expect(s.events).toEqual([]);
  await send("opinion");
  expect(s.events).toHaveLength(1);
  expect(routineActivity(s.db).get(repo)).toMatchObject({ total: 1, reviews: 0 });
});

test("Claude ceiling counts concurrent reservations, selections and unconfirmed sends for five hours per project", async () => {
  const { db } = new Queue();
  const effects = new LoopEffects(db);
  const controls = new ReviewControls(db);
  setPolicy(controls, "claude", "2");
  let sent = 0;
  const fire = (project: string, kind: string) =>
    effects.once(
      project,
      kind,
      "task",
      "rev",
      async () => {
        sent++;
        return "{}";
      },
      { trigger: "trig_" + project },
    );
  await Promise.all([
    fire(repo, "routine-selection"),
    fire(repo, "routine-review"),
    fire(repo, "routine-scope"),
    fire("other", "routine-review"),
  ]);
  expect(sent).toBe(3);
  expect(routineActivity(db).get(repo)).toMatchObject({
    total: 2,
    selections: 1,
    reviews: 1,
    recent: 2,
  });
  db.run(
    "UPDATE loop_effects SET created=created-601000,state='unknown',result=NULL WHERE kind='routine-selection'",
  );
  expect((await fire(repo, "routine-opinion")).state).toBe("deferred");
  expect(routineActivity(db).get(repo)).toMatchObject({ total: 2, unknown: 1, recent: 1 });
  db.run("UPDATE loop_effects SET created=created-18000000 WHERE kind='routine-selection'");
  expect((await fire(repo, "routine-opinion")).state).toBe("sent");
  setPolicy(controls, "claude", "0");
  expect((await fire(repo, "routine-dependency")).state).toBe("deferred");
  setPolicy(controls, "claude");
  expect((await fire(repo, "routine-dependency")).state).toBe("sent");
});

function loopProviders(db: Parameters<typeof routineActivity>[0], provider = "codex") {
  const controls = new ReviewControls(db);
  expect(
    controls.changeReviewers(
      new URLSearchParams({
        action: "reviewers",
        repo: "*",
        targets: repo,
        revision: String(controls.read().revision),
        reviewer: provider,
        selection: provider,
        opinion: provider,
      }),
      [repo],
    ),
  ).toBe("reviewers");
}
test("Codex selects the exact alternative across restarts without Claude, even during cooldown", async () => {
  const s = selectionFixture();
  s.cycle.env = {};
  loopProviders(s.db);
  loopBudget(s.db).limitRoutine(undefined, Date.now() + 3600000);
  s.board.solutions.push({ ...s.board.solutions[0], key: "k2", id: "b", title: "Second" });
  s.google.start = async (_repo, _board, item) => {
    s.events.push("start " + item.id);
    return { ...s.task, state: "ACTIVE", assessment: item.id };
  };
  await s.loops.tick();
  const take = () => claimCodex(s.db, { ...s.cycle.env, ENABLED_REPOS: repo });
  expect(s.events).toEqual([]);
  const job = await take();
  expect(job?.purpose).toBe("selection");
  expect(job?.change.options).toHaveLength(2);
  expect(await take()).toBeNull();
  await s.boot().tick();
  expect(s.events).toEqual([]);
  const reply = {
    ...job!,
    review: JSON.stringify({ action: "start", choice: 2, reason: "Útil." }),
  };
  expect(completeCodex(s.db, reply)).toBeTrue();
  expect(completeCodex(s.db, reply)).toBeTrue();
  expect(completeCodex(s.db, { ...reply, review: approval })).toBeFalse();
  loopProviders(s.db, "claude");
  await s.boot().tick();
  expect(s.events).toEqual(["start b"]);
  expect(routineActivity(s.db).size).toBe(0);
});
test("Codex never replays a malformed selection or starts a changed proposal", async () => {
  for (const choice of [1, 2]) {
    const s = selectionFixture();
    loopProviders(s.db);
    await s.loops.tick();
    const job = await claimCodex(s.db, { ...s.cycle.env, ENABLED_REPOS: repo });
    expect(
      completeCodex(s.db, {
        ...job!,
        review: JSON.stringify({ action: "start", choice, reason: "Útil." }),
      }),
    ).toBe(choice === 1);
    if (choice === 1) s.board.etags?.set("i", "different");
    await s.boot().tick();
    expect(s.events).toEqual([]);
    if (choice === 2)
      expect(await claimCodex(s.db, { ...s.cycle.env, ENABLED_REPOS: repo })).toBeNull();
  }
});
test("Codex handles tasks without PRs without direct model calls", async () => {
  const s = overflowFixture();
  loopProviders(s.db);
  delete s.task.pr;
  s.task.outcome = "Informe terminado";
  await s.loops.tick();
  const job = await s.take();
  expect(job?.purpose).toBe("task");
  expect(
    completeCodex(s.db, {
      ...job!,
      review: JSON.stringify({ verdict: "wait", reason: "Faltan datos.", path: "" }),
    }),
  ).toBeTrue();
  await s.boot().tick();
  expect(await s.take()).toBeNull();
  expect(s.events).toEqual([]);
  expect(s.loops.capacity().credit.used).toBe(0);
});

test("LoopCycle.regenerateGoals guards unknown and sent receipts identically with and without generation", async () => {
  const s = fixture();
  const goals: Goal[] = [
    { id: "no-gen-unknown", title: "No gen unknown", health: 2, updated: "2026-12-24T00:00:00Z" },
    { id: "no-gen-sent", title: "No gen sent", health: 2, updated: "2026-12-24T00:00:00Z" },
    { id: "gen-unknown", title: "Gen unknown", health: 2, updated: "2026-12-24T00:00:00Z" },
    { id: "gen-sent", title: "Gen sent", health: 2, updated: "2026-12-24T00:00:00Z" },
  ];
  s.board.tasks = [];
  s.board.activeInsights = [];
  s.board.waiting = [];
  s.board.goals = goals;

  const now = Date.now();
  const insertReceipt = (goalId: string, revision: string, state: "unknown" | "sent") => {
    const subject = `${s.board.workspace}/${goalId}`;
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,?,?,?)", [
      fingerprint(repo, "generate", subject, revision),
      repo,
      "generate",
      subject,
      now,
      1,
      state,
      state === "sent" ? "exec-next" : null,
    ]);
  };
  insertReceipt("no-gen-unknown", "initial", "unknown");
  insertReceipt("no-gen-sent", "initial", "sent");
  insertReceipt("gen-unknown", "exec-u", "unknown");
  insertReceipt("gen-sent", "exec-s", "sent");

  let readCalls = 0;
  let generateCalls = 0;
  s.google.read = async () => {
    readCalls++;
    return structuredClone(s.board);
  };
  s.google.generation = async (_r, _b, id) => {
    if (id === "gen-unknown") return { executionId: "exec-u", state: "COMPLETED" };
    if (id === "gen-sent") return { executionId: "exec-s", state: "COMPLETED" };
    return undefined;
  };
  s.google.generate = async () => {
    generateCalls++;
    return "unexpected";
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [],
    rows: [],
    history: [],
    current: () => true,
  });

  expect(readCalls).toBe(0);
  expect(generateCalls).toBe(0);
  expect(goals.find((g) => g.id === "no-gen-unknown")).toMatchObject({
    progress: "Envío sin confirmar. Esperando a Stitch.",
    progressTone: "info",
  });
  expect(goals.find((g) => g.id === "no-gen-sent")).toMatchObject({
    progress: "Esperando la sincronización con Stitch.",
    progressTone: "info",
  });
  expect(goals.find((g) => g.id === "gen-unknown")).toMatchObject({
    progress: "Envío sin confirmar. Esperando a Stitch.",
    progressTone: "info",
  });
  expect(goals.find((g) => g.id === "gen-sent")).toMatchObject({
    progress: "Esperando la sincronización con Stitch.",
    progressTone: "info",
  });
});

test("LoopCycle.regenerateGoals preserves prior.created exponential backoff when generation has no active receipt or retry receipt", async () => {
  for (const mode of ["absent", "retry"] as const) {
    const s = fixture();
    const goal: Goal = {
      id: `g-${mode}`,
      title: `Backoff ${mode}`,
      health: 2,
      updated: "2026-12-24T00:00:00Z",
    };
    s.board.tasks = [];
    s.board.activeInsights = [];
    s.board.waiting = [];
    s.board.goals = [goal];

    const subject = `${s.board.workspace}/${goal.id}`;
    const now = Date.now();
    // Prior sent receipt from an earlier execution drives exponential backoff via prior.created.
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,?,?,?)", [
      fingerprint(repo, "generate", subject, "exec-old"),
      repo,
      "generate",
      subject,
      now - 10_000,
      1,
      "sent",
      "exec-new",
    ]);
    if (mode === "retry") {
      // A newer retry receipt on the current execution does not short-circuit the receipt guard,
      // and prior.created still enforces backoff.
      s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,?,?,?)", [
        fingerprint(repo, "generate", subject, "exec-new"),
        repo,
        "generate",
        subject,
        now - 5_000,
        1,
        "retry",
        null,
      ]);
    }
    s.db.run("INSERT INTO loop_streaks VALUES(?,?,?,?)", [
      subject,
      fingerprint(goal.health, []),
      1,
      "exec-new",
    ]);

    let readCalls = 0;
    let generateCalls = 0;
    s.google.read = async () => {
      readCalls++;
      return structuredClone(s.board);
    };
    s.google.generation = async () => ({ executionId: "exec-new", state: "COMPLETED" });
    s.google.generate = async () => {
      generateCalls++;
      return "exec-after-backoff";
    };

    const cycle = new LoopCycle(s.db, s.cycle);
    await cycle.advance({
      claimReview: () => true,
      repo,
      board: s.board,
      tasks: [],
      rows: [],
      history: [],
      current: () => true,
    });

    expect(readCalls).toBe(0);
    expect(generateCalls).toBe(0);
    expect(goal).toMatchObject({
      progress: "Esperando el próximo análisis.",
      progressTone: "info",
    });

    // Once prior.created is older than delay(1) (5 minutes), regeneration proceeds.
    s.db.run("UPDATE loop_effects SET created=? WHERE kind='generate' AND subject=?", [
      now - 301_000,
      subject,
    ]);
    await cycle.advance({
      claimReview: () => true,
      repo,
      board: s.board,
      tasks: [],
      rows: [],
      history: [],
      current: () => true,
    });

    expect(readCalls).toBe(1);
    expect(generateCalls).toBe(1);
    expect(goal).toMatchObject({
      progress: "Nuevo análisis solicitado.",
      progressTone: "info",
    });
  }
});

test("LoopReview.inspect holds revisit when any disapproval condition holds, before wait/complete", async () => {
  for (const mode of ["repair", "wait", "blocked", "repairOnly", "missingRegression"] as const) {
    const s = reviewFixture(mode === "repair" || mode === "wait" ? mode : "approve");
    const review = new LoopReview(s.db, new LoopEffects(s.db), s.cycle);
    const created = 100;
    const requestKey = fingerprint(8, head);
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      fingerprint(repo, "routine-review", repo + "/8", "prior-approval"),
      repo,
      "routine-review",
      repo + "/8",
      created,
      JSON.stringify({ pr: 8, sha: head, vote: { verdict: "approve", path: "", reason: "OK" } }),
    ]);
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',NULL)", [
      fingerprint(repo, "fix", "w/t", requestKey),
      repo,
      "fix",
      "w/t",
      created,
    ]);
    s.task.updated = created + 1;
    const row = JSON.parse(
      s.db
        .query<{ data: string }, [string, number]>(
          "SELECT data FROM metrics WHERE repo=? AND num=?",
        )
        .get(repo, 8)!.data,
    );
    const options = {
      claimRefresh: () => true,
      recovery: mode === "repairOnly" ? "Corregí el intento anterior." : undefined,
      priorRegression:
        mode === "missingRegression"
          ? { head: "c".repeat(40), baseline: [], reason: "Falta prueba." }
          : undefined,
    };
    const first = await review.inspect(
      repo,
      s.board,
      s.task,
      row,
      mode === "blocked",
      () => true,
      async () => true,
      options,
    );
    expect(first.action).toBe("hold");
    s.sign("verified");
    const result = await review.inspect(
      repo,
      s.board,
      s.task,
      row,
      mode === "blocked",
      () => true,
      async () => true,
      options,
    );
    expect(result).toEqual({
      action: "hold",
      note: "Corrección solicitada. Esperando otro commit.",
    });
  }
});

test("LoopReview.inspect preserves wait/complete ordering before admissionOnly disapproval guard", async () => {
  for (const mode of [
    "wait",
    "complete",
    "repair",
    "blocked",
    "repairOnly",
    "missingRegression",
  ] as const) {
    const s = fixture();
    s.control.verdict =
      mode === "wait" || mode === "complete" || mode === "repair" ? mode : "approve";
    const review = new LoopReview(s.db, new LoopEffects(s.db), s.cycle);
    const row = JSON.parse(
      s.db
        .query<{ data: string }, [string, number]>(
          "SELECT data FROM metrics WHERE repo=? AND num=?",
        )
        .get(repo, 8)!.data,
    );
    const result = await review.inspect(
      repo,
      s.board,
      s.task,
      row,
      mode === "blocked",
      () => true,
      async () => true,
      {
        claimRefresh: () => true,
        admissionOnly: {},
        recovery: mode === "repairOnly" ? "Corregí el intento anterior." : undefined,
        priorRegression:
          mode === "missingRegression"
            ? { head: "c".repeat(40), baseline: [], reason: "Falta prueba." }
            : undefined,
      },
    );
    expect(result).toEqual({
      action: "hold",
      note:
        mode === "wait" || mode === "complete"
          ? "Comprobar el resultado."
          : "El lote en cola requiere una revisión aprobada del cambio actual.",
    });
  }
});

test("LoopReview.inspect returns verified repair results and falls back to stale across all three repair paths", async () => {
  for (const branch of [
    "missingRegressionWithPath",
    "missingRegressionWithoutPath",
    "reviewRepair",
    "failedCI",
  ] as const) {
    for (const staleCheck of [false, true]) {
      const s = fixture();
      s.control.verdict = branch === "reviewRepair" ? "repair" : "approve";
      if (branch === "failedCI") {
        s.control.ci = true;
        const origApi = s.api;
        s.cycle.client = () => async (path, method, data) => {
          if (path.startsWith("actions/runs/10/jobs"))
            return {
              total_count: 1,
              jobs: [
                {
                  run_id: 10,
                  head_sha: head,
                  status: "completed",
                  conclusion: "failure",
                  name: "Verify",
                },
              ],
            };
          if (path.startsWith("actions/runs?"))
            return {
              total_count: 1,
              workflow_runs: [
                {
                  id: 10,
                  path: ".github/workflows/verify.yml",
                  status: "completed",
                  conclusion: "failure",
                  head_sha: head,
                  head_branch: "stitch/test",
                  event: "pull_request",
                  head_repository: { full_name: "franprince/" + repo },
                  pull_requests: [
                    { number: 8, base: { ref: "develop", sha: base }, head: { sha: head } },
                  ],
                },
              ],
            };
          return origApi(path, method, data);
        };
      }
      const review = new LoopReview(s.db, new LoopEffects(s.db), s.cycle);
      const row = JSON.parse(
        s.db
          .query<{ data: string }, [string, number]>(
            "SELECT data FROM metrics WHERE repo=? AND num=?",
          )
          .get(repo, 8)!.data,
      );
      let verifyCalls = 0;
      const result = await review.inspect(
        repo,
        s.board,
        s.task,
        row,
        false,
        () => true,
        async () => {
          verifyCalls++;
          return !staleCheck || verifyCalls === 1;
        },
        {
          claimRefresh: () => true,
          priorRegression:
            branch === "missingRegressionWithPath"
              ? { head: "c".repeat(40), baseline: [], reason: "Falta prueba.", path: "src/calc.ts" }
              : branch === "missingRegressionWithoutPath"
                ? { head: "c".repeat(40), baseline: [], reason: "Falta prueba." }
                : undefined,
        },
      );
      if (staleCheck) {
        expect(result).toEqual({
          action: "hold",
          note: "Revalidando tarea, revisión y commits.",
        });
      } else {
        expect(result).toMatchObject({
          action: "repair",
          revision: fingerprint(8, head, base),
          verified: true,
        });
        if (branch === "missingRegressionWithPath") {
          expect(Object.hasOwn(result, "path")).toBeTrue();
          expect(result.path).toBe("src/calc.ts");
          expect(result.regression?.reminded).toBeTrue();
        } else if (branch === "missingRegressionWithoutPath") {
          expect(Object.hasOwn(result, "path")).toBeTrue();
          expect(result.path).toBeUndefined();
          expect(result.regression?.reminded).toBeTrue();
        } else if (branch === "reviewRepair") {
          expect(Object.hasOwn(result, "path")).toBeTrue();
          expect(result.path).toBeUndefined();
          expect(result.regression).toBeDefined();
        } else {
          expect(Object.hasOwn(result, "path")).toBeFalse();
          expect(result.path).toBeUndefined();
          expect(result.regression).toBeDefined();
        }
      }
    }
  }
});

test("LoopCycle.advance revalidates workspaceBranch before sensitive writes and blocks mutations when the branch changes during review", async () => {
  for (const verdict of ["approve", "repair", "obsolete"] as const) {
    const s = fixture();
    const g2: Goal = {
      id: "g2",
      title: "Waiting goal",
      health: 2,
      updated: "2026-12-24T00:00:00Z",
    };
    const waitingInsight = { id: "i2", title: "Waiting bug", goals: ["g2"], updated: 1 };
    s.board.goals.push(g2);
    s.board.activeInsights?.push(waitingInsight);
    s.board.waiting = [waitingInsight];
    s.board.etags?.set("i2", "e2");
    s.control.verdict = verdict;

    let workspaceCalls = 0;
    const origWorkspace = s.google.workspaceBranch;
    s.google.workspaceBranch = async (r, w) => {
      workspaceCalls++;
      return origWorkspace(r, w);
    };
    const origReadGoal = s.google.readGoal;
    s.google.readGoal = async (r, b, id) =>
      id === "g2" ? structuredClone(g2) : origReadGoal(r, b, id);
    s.google.insight = async (_r, _b, id) => ({
      state: s.control.remote,
      etag: id === "i2" ? "e2" : "e",
    });
    s.control.respond = () => {
      s.control.branch = "main";
    };

    await s.boot().tick();

    expect(s.events).toEqual(["loop_review"]);
    expect(s.pr.merged).toBe(false);
    expect(s.pr.state).toBe("open");
    expect(s.messages).toEqual([]);
    expect(workspaceCalls).toBeGreaterThanOrEqual(3);
  }
});

test("LoopCycle.advance checks only one pending Claude session at a time", async () => {
  const s = fixture();
  s.cycle.env = {
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_review",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok",
  };
  const effects = new LoopEffects(s.db);
  const count = 5;
  const tasks: LoopTask[] = [];
  const rows = [];
  const goals: Goal[] = [];
  const activeInsights = [];
  for (let n = 1; n <= count; n++) {
    const prNum = 200 + n;
    const sha = String(n).repeat(40);
    tasks.push({
      id: `t${n}`,
      title: `Task ${n}`,
      assessment: `a${n}`,
      insights: [`i${n}`],
      goals: [`g${n}`],
      updated: 1,
      state: "COMPLETED",
      pr: prNum,
    });
    goals.push({ id: `g${n}`, title: `Goal ${n}`, health: 2 });
    activeInsights.push({ id: `i${n}`, title: `Insight ${n}`, goals: [`g${n}`], updated: 1 });
    rows.push({
      repo,
      num: prNum,
      title: `PR ${n}`,
      sha,
      base: "develop",
      state: "OPEN" as const,
      draft: false,
      merged: false,
      conflict: false,
      rejected: false,
      reviewed: false,
      checks: false,
      modified: false,
      scope: { status: "ok" as const },
      updated: "2026-12-24T00:00:00Z",
      head: `stitch/t${n}`,
    });
    await effects.once(repo, "routine-review", `${repo}/${prNum}`, `rev-${n}`, async () =>
      JSON.stringify({ pr: prNum, sha, id: `job-${n}`, provider: "claude" }),
    );
  }
  s.board.tasks = tasks;
  s.board.goals = goals;
  s.board.activeInsights = activeInsights;
  s.board.etags = new Map(activeInsights.map((i) => [i.id, `etag-${i.id}`]));
  s.google.readTask = async (_r, _b, id) => structuredClone(tasks.find((t) => t.id === id)!);
  s.google.insight = async (_r, _b, id) => ({ state: "ACTIVE", etag: `etag-${id}` });

  let refInFlight = 0;
  let maxRefInFlight = 0;
  const refPaths: string[] = [];
  let pullInFlight = 0;
  let maxPullInFlight = 0;
  const inspectedPulls: number[] = [];
  const delay = () => new Promise((r) => setTimeout(r, 15));
  const rowByPr = new Map(rows.map((r) => [r.num, r]));
  s.cycle.client = () => async (path, method, data) => {
    if (path.startsWith("git/matching-refs/heads/claude/review-")) {
      refPaths.push(path);
      refInFlight++;
      maxRefInFlight = Math.max(maxRefInFlight, refInFlight);
      await delay();
      try {
        if (path.endsWith("job-2")) throw Error("transient ref error");
        if (path.endsWith("job-1") || path.endsWith("job-3")) {
          const branch = path.slice("git/matching-refs/".length);
          return [{ ref: `refs/${branch}`, object: { type: "commit", sha: "d".repeat(40) } }];
        }
        return [];
      } finally {
        refInFlight--;
      }
    }
    const pullMatch = /^pulls\/(\d+)$/.exec(path);
    if (pullMatch) {
      const prNum = Number(pullMatch[1]);
      const row = rowByPr.get(prNum);
      if (row) {
        inspectedPulls.push(prNum);
        pullInFlight++;
        maxPullInFlight = Math.max(maxPullInFlight, pullInFlight);
        await delay();
        try {
          return {
            ...s.pr,
            number: prNum,
            head: {
              sha: row.sha,
              ref: row.head,
              repo: { full_name: "franprince/" + repo },
            },
            base: { sha: base, ref: "develop" },
          };
        } finally {
          pullInFlight--;
        }
      }
    }
    if (/^pulls\/\d+\/files\?per_page=100$/.test(path)) return s.files;
    return s.api(path, method, data);
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  let inspectInFlight = 0;
  let maxInspectInFlight = 0;
  const inspectedTasks: string[] = [];
  const review = (cycle as unknown as { review: LoopReview }).review;
  const origInspect = review.inspect.bind(review);
  review.inspect = async (...args) => {
    inspectedTasks.push(args[2].id);
    inspectInFlight++;
    maxInspectInFlight = Math.max(maxInspectInFlight, inspectInFlight);
    try {
      return await origInspect(...args);
    } finally {
      inspectInFlight--;
    }
  };

  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks,
    rows,
    history: [],
    current: () => true,
  });

  expect(refPaths).toHaveLength(1);
  expect(maxRefInFlight).toBe(1);
  expect(inspectedTasks).toEqual(["t1"]);
  expect(maxInspectInFlight).toBe(1);
  expect(inspectedPulls).toEqual([201]);
  expect(maxPullInFlight).toBe(1);
  expect(tasks[0].progress).toBe("Se espera un turno de revisión con Claude.");
  expect(
    tasks
      .slice(1)
      .every(
        (t) =>
          !t.progress || ["En cola de revisión.", "En cola de verificación."].includes(t.progress),
      ),
  ).toBeTrue();
});

test("LoopCycle.advance skips ineligible tasks before checkLimit and queues excess tasks without prefetching them", async () => {
  const s = fixture();
  s.cycle.env = {
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_review",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok",
  };
  const effects = new LoopEffects(s.db);
  const makeRow = (num: number, sha: string, baseBranch = "develop") => ({
    repo,
    num,
    title: `PR ${num}`,
    sha,
    base: baseBranch,
    state: "OPEN" as const,
    draft: false,
    merged: false,
    conflict: false,
    rejected: false,
    reviewed: false,
    checks: false,
    modified: false,
    scope: { status: "ok" as const },
    updated: "2026-12-24T00:00:00Z",
    head: `stitch/pr-${num}`,
  });

  // 4 ineligible tasks that must neither consume checkLimit slots nor trigger ref prefetches.
  const missingTask: LoopTask = {
    id: "missing-board",
    title: "Missing from board",
    assessment: "a-missing",
    insights: ["i-missing"],
    goals: ["g-missing"],
    updated: 1,
    state: "COMPLETED",
    pr: 301,
  };
  const ambigTask: LoopTask = {
    id: "ambig",
    title: "Ambiguous PR",
    assessment: "a-ambig",
    insights: ["i-ambig"],
    goals: ["g-ambig"],
    updated: 1,
    state: "COMPLETED",
    pr: 302,
    ambiguousPR: true,
  };
  const wrongBaseTask: LoopTask = {
    id: "wrong-base",
    title: "Wrong base PR",
    assessment: "a-base",
    insights: ["i-base"],
    goals: ["g-base"],
    updated: 1,
    state: "COMPLETED",
    pr: 303,
  };
  const activeTask: LoopTask = {
    id: "active-working",
    title: "Still working",
    assessment: "a-active",
    insights: ["i-active"],
    goals: ["g-active"],
    updated: Date.now(),
    state: "IN_PROGRESS",
  };

  // 5 eligible tasks: 3 in-progress (consume checkLimit slots 1..3), 1 pending within checkLimit (slot 4),
  // and 1 pending beyond checkLimit (= 3 + reviewSlots.project = 4).
  const eligibleTasks: LoopTask[] = [];
  const rows = [
    makeRow(301, "a".repeat(40)),
    makeRow(302, "b".repeat(40)),
    makeRow(303, "c".repeat(40), "main"),
  ];
  const history: Batch[] = [];
  const goals: Goal[] = [
    { id: "g-missing", title: "Goal missing", health: 2 },
    { id: "g-ambig", title: "Goal ambig", health: 2 },
    { id: "g-base", title: "Goal base", health: 2 },
    { id: "g-active", title: "Goal active", health: 2 },
  ];
  const activeInsights = [
    { id: "i-missing", title: "Insight missing", goals: ["g-missing"], updated: 1 },
    { id: "i-ambig", title: "Insight ambig", goals: ["g-ambig"], updated: 1 },
    { id: "i-base", title: "Insight base", goals: ["g-base"], updated: 1 },
    { id: "i-active", title: "Insight active", goals: ["g-active"], updated: 1 },
  ];

  // Record a pending job even for missing/wrongBase so we verify guards prevent prefetching them.
  await effects.once(repo, "routine-review", `${repo}/301`, "rev-301", async () =>
    JSON.stringify({ pr: 301, sha: "a".repeat(40), id: "job-missing", provider: "claude" }),
  );
  await effects.once(repo, "routine-review", `${repo}/303`, "rev-303", async () =>
    JSON.stringify({ pr: 303, sha: "c".repeat(40), id: "job-base", provider: "claude" }),
  );

  for (let n = 1; n <= 5; n++) {
    const prNum = 310 + n;
    const sha = String(n).repeat(40);
    eligibleTasks.push({
      id: `e${n}`,
      title: `Eligible ${n}`,
      assessment: `a-e${n}`,
      insights: [`i-e${n}`],
      goals: [`g-e${n}`],
      updated: 1,
      state: "COMPLETED",
      pr: prNum,
    });
    goals.push({ id: `g-e${n}`, title: `Goal e${n}`, health: 2 });
    activeInsights.push({ id: `i-e${n}`, title: `Insight e${n}`, goals: [`g-e${n}`], updated: 1 });
    rows.push(makeRow(prNum, sha));
    if (n <= 3) {
      history.push({
        repo,
        id: `b-e${n}`,
        state: "observing",
        started: 1,
        base_sha: base,
        attempt: 1,
        items: [{ pr: prNum, head_sha: sha, paths: ["src/calc.ts"], lines: 2 }],
      });
    }
    await effects.once(repo, "routine-review", `${repo}/${prNum}`, `rev-e${n}`, async () =>
      JSON.stringify({ pr: prNum, sha, id: `job-e${n}`, provider: "claude" }),
    );
  }

  const allTasks = [missingTask, ambigTask, wrongBaseTask, activeTask, ...eligibleTasks];
  s.board.tasks = [ambigTask, wrongBaseTask, activeTask, ...eligibleTasks];
  s.board.goals = goals;
  s.board.activeInsights = activeInsights;
  s.board.etags = new Map(activeInsights.map((i) => [i.id, `etag-${i.id}`]));

  const refPaths: string[] = [];
  s.cycle.client = () => async (path, method, data) => {
    if (path.startsWith("git/matching-refs/heads/claude/review-")) {
      refPaths.push(path);
      return [];
    }
    return s.api(path, method, data);
  };

  const cycle = new LoopCycle(s.db, s.cycle);

  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: allTasks,
    rows,
    history,
    current: () => true,
  });

  // Only e4 (slot 4 of checkLimit = 4) is prefetched; ineligible tasks, e1..e3, and e5 are not.
  expect(refPaths).toEqual(["git/matching-refs/heads/claude/review-job-e4"]);
  expect(goals.find((g) => g.id === "g-missing")?.progress).toBe("Esperando la tarea en Stitch.");
  expect(ambigTask.progress).toBe("La asociación del PR es ambigua.");
  expect(wrongBaseTask.progress).toBe("Falta confirmar el PR a develop.");
  expect(activeTask.progress).toBe("Stitch está trabajando.");
  for (let n = 1; n <= 3; n++) {
    expect(eligibleTasks[n - 1].progress).toBe("Integración o pausa de revisión en curso.");
  }
  expect(eligibleTasks[3].progress).toBe("Esperando el resultado de la rutina de Claude.");
  expect(eligibleTasks[4].progress).toBe("En cola de verificación.");
});

test("LoopCycle.advance revalidates cached reviewContext on currentHold changes and uses fallback ref lookup when unprefetched", async () => {
  const s = fixture();
  s.cycle.env = {
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_review",
    SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok",
  };
  s.cycle.writer = (r) => r === repo;
  s.cycle.resume = () => true;
  let holdDropValid = true;
  let holdRiseValid = false;
  s.cycle.currentHold = (batch) => {
    if (batch.id === "hold-drop") return holdDropValid;
    if (batch.id === "hold-rise-miss" || batch.id === "hold-rise-hit") return holdRiseValid;
    return false;
  };

  const effects = new LoopEffects(s.db);
  const reason = "No se pudo confirmar la resolución de Astra. Revisar manualmente.";
  const specs = [
    { id: "t1", pr: 321, sha: "1".repeat(40), jobId: "job-1", batchId: "hold-drop" },
    { id: "t2", pr: 322, sha: "2".repeat(40), jobId: "job-2", batchId: "hold-rise-miss" },
    { id: "t3", pr: 323, sha: "3".repeat(40), jobId: "job-3", batchId: "hold-rise-hit" },
  ];
  const tasks: LoopTask[] = [];
  const rows = [];
  const history: Batch[] = [];
  const goals: Goal[] = [];
  const activeInsights = [];

  for (const spec of specs) {
    tasks.push({
      id: spec.id,
      title: `Task ${spec.id}`,
      assessment: `a-${spec.id}`,
      insights: [`i-${spec.id}`],
      goals: [`g-${spec.id}`],
      updated: 1,
      state: "COMPLETED",
      pr: spec.pr,
    });
    goals.push({ id: `g-${spec.id}`, title: `Goal ${spec.id}`, health: 2 });
    activeInsights.push({
      id: `i-${spec.id}`,
      title: `Insight ${spec.id}`,
      goals: [`g-${spec.id}`],
      updated: 1,
    });
    rows.push({
      repo,
      num: spec.pr,
      title: `PR ${spec.pr}`,
      sha: spec.sha,
      base: "develop",
      state: "OPEN" as const,
      draft: false,
      merged: false,
      conflict: false,
      rejected: false,
      reviewed: false,
      checks: false,
      modified: false,
      scope: { status: "ok" as const },
      updated: "2026-12-24T00:00:00Z",
      head: `stitch/${spec.id}`,
    });
    history.push({
      repo,
      id: spec.batchId,
      state: "observing",
      started: 1,
      base_sha: base,
      attempt: 1,
      items: [{ pr: spec.pr, head_sha: spec.sha, paths: ["src/calc.ts"], lines: 2 }],
      astra: { interrupted: true },
      message: reason,
      recovery: [{ pr: spec.pr, sha: spec.sha, status: "observing", reason }],
    });
    await effects.once(repo, "routine-review", `${repo}/${spec.pr}`, `rev-${spec.id}`, async () =>
      JSON.stringify({ pr: spec.pr, sha: spec.sha, id: spec.jobId, provider: "claude" }),
    );
  }

  s.board.tasks = tasks;
  s.board.goals = goals;
  s.board.activeInsights = activeInsights;
  s.board.etags = new Map(activeInsights.map((i) => [i.id, `etag-${i.id}`]));
  s.google.readTask = async (_r, _b, id) => structuredClone(tasks.find((t) => t.id === id)!);
  s.google.insight = async (_r, _b, id) => ({ state: "ACTIVE", etag: `etag-${id}` });

  const refEvents: string[] = [];
  const rowByPr = new Map(rows.map((r) => [r.num, r]));
  s.cycle.client = () => async (path, method, data) => {
    if (path.startsWith("git/matching-refs/heads/claude/review-")) {
      refEvents.push(path);
      if (path.endsWith("job-1")) {
        // Simulate currentHold changing while t1's prefetch is in flight, before the main loop runs.
        holdDropValid = false;
        holdRiseValid = true;
        const branch = path.slice("git/matching-refs/".length);
        return [{ ref: `refs/${branch}`, object: { type: "commit", sha: "d".repeat(40) } }];
      }
      // Return a prefix-only ref for job-2 to verify exact refs/ match in the fallback helper.
      if (path.endsWith("job-2")) {
        return [
          {
            ref: "refs/heads/claude/review-job-2-extra",
            object: { type: "commit", sha: "d".repeat(40) },
          },
        ];
      }
      if (path.endsWith("job-3")) {
        const branch = path.slice("git/matching-refs/".length);
        return [{ ref: `refs/${branch}`, object: { type: "commit", sha: "d".repeat(40) } }];
      }
      return [];
    }
    const pullMatch = /^pulls\/(\d+)$/.exec(path);
    if (pullMatch) {
      const prNum = Number(pullMatch[1]);
      const row = rowByPr.get(prNum);
      if (row) {
        return {
          ...s.pr,
          number: prNum,
          head: { sha: row.sha, ref: row.head, repo: { full_name: "franprince/" + repo } },
          base: { sha: base, ref: "develop" },
        };
      }
    }
    if (/^pulls\/\d+\/files\?per_page=100$/.test(path)) return s.files;
    return s.api(path, method, data);
  };

  const cycle = new LoopCycle(s.db, s.cycle);
  const inspectedTasks: string[] = [];
  const review = (cycle as unknown as { review: LoopReview }).review;
  const origInspect = review.inspect.bind(review);
  review.inspect = async (...args) => {
    const taskId = args[2].id;
    inspectedTasks.push(taskId);
    refEvents.push(`inspect:${taskId}`);
    return await origInspect(...args);
  };

  // First pass: t1 is prefetched then invalidated (currentHold true -> false); unprefetched t2 hits fallback with prefix-only ref.
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [tasks[0], tasks[1]],
    rows: [rows[0], rows[1]],
    history: [history[0], history[1]],
    current: () => true,
  });

  expect(refEvents).toEqual([
    "git/matching-refs/heads/claude/review-job-1",
    "git/matching-refs/heads/claude/review-job-2",
  ]);
  expect(inspectedTasks).toEqual([]);
  expect(tasks[0].progress).toBe("Integración o pausa de revisión en curso.");
  expect(tasks[1].progress).toBe("Esperando el resultado de la rutina de Claude.");

  // Second pass: t1 is prefetched then invalidated again; unprefetched t3 hits fallback with exact refs/ match and runs inspect.
  refEvents.length = 0;
  holdDropValid = true;
  holdRiseValid = false;
  await cycle.advance({
    claimReview: () => true,
    repo,
    board: s.board,
    tasks: [tasks[0], tasks[2]],
    rows: [rows[0], rows[2]],
    history: [history[0], history[2]],
    current: () => true,
  });

  expect(refEvents).toEqual([
    "git/matching-refs/heads/claude/review-job-1",
    "git/matching-refs/heads/claude/review-job-3",
    "inspect:t3",
  ]);
  expect(inspectedTasks).toEqual(["t3"]);
  expect(tasks[0].progress).toBe("Integración o pausa de revisión en curso.");
});

test("LoopCycle.advance waits safely without inspecting when a pending remote review lacks a job id", async () => {
  const makeCase = async (invalidateOnClaim: boolean) => {
    const s = fixture();
    s.cycle.env = {
      SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_review",
      SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok",
    };
    const effects = new LoopEffects(s.db);
    const sha = "7".repeat(40);
    const task: LoopTask = {
      id: invalidateOnClaim ? "pending-no-id-ineligible" : "pending-no-id-wait",
      title: "Pending review without job id",
      assessment: "a-no-id",
      insights: ["i-no-id"],
      goals: ["g-no-id"],
      updated: 1,
      state: "COMPLETED",
      pr: 340,
    };
    const goal: Goal = { id: "g-no-id", title: "Goal no id", health: 2 };
    const insight = { id: "i-no-id", title: "Insight no id", goals: ["g-no-id"], updated: 1 };
    const row = {
      repo,
      num: 340,
      title: "PR 340",
      sha,
      base: "develop",
      state: "OPEN" as const,
      draft: false,
      merged: false,
      conflict: false,
      rejected: false,
      reviewed: false,
      checks: false,
      modified: false,
      scope: { status: "ok" as const },
      updated: "2026-12-24T00:00:00Z",
      head: "stitch/pr-340",
    };
    await effects.once(repo, "routine-review", `${repo}/340`, "rev-340", async () =>
      JSON.stringify({ pr: 340, sha, id: null, provider: "claude" }),
    );
    s.board.tasks = [task];
    s.board.goals = [goal];
    s.board.activeInsights = [insight];
    s.board.etags = new Map([["i-no-id", "etag-i-no-id"]]);

    const refLookups: string[] = [];
    s.cycle.client = () => async (path, method, data) => {
      if (path.startsWith("git/matching-refs/")) {
        refLookups.push(path);
        return [];
      }
      return s.api(path, method, data);
    };

    const cycle = new LoopCycle(s.db, s.cycle);
    const inspected: string[] = [];
    const review = (cycle as unknown as { review: LoopReview }).review;
    review.inspect = async (...args) => {
      inspected.push(args[2].id);
      return { action: "hold", note: "unexpected inspect", pending: false, queued: false };
    };

    let stillCurrent = true;
    await cycle.advance({
      claimReview: () => {
        (cycle as unknown as { pending: Map<string, Map<string, string>> }).pending
          .get(repo)
          ?.set(task.id, sha);
        if (invalidateOnClaim) stillCurrent = false;
        return true;
      },
      repo,
      board: s.board,
      tasks: [task],
      rows: [row],
      history: [],
      current: () => stillCurrent,
    });

    return { task, refLookups, inspected };
  };

  const waitingCase = await makeCase(false);
  expect(waitingCase.refLookups).toEqual([]);
  expect(waitingCase.inspected).toEqual([]);
  expect(waitingCase.task.progress).toBe("Esperando el resultado de la rutina de Claude.");

  const ineligibleCase = await makeCase(true);
  expect(ineligibleCase.refLookups).toEqual([]);
  expect(ineligibleCase.inspected).toEqual([]);
  expect(ineligibleCase.task.progress).toBeUndefined();
});

test("LoopCycle.followUp reads linked goals concurrently and stops early on stale goal or invalidation", async () => {
  const makeStalled = (staleGoalId?: string, invalidateOnGoal?: string) => {
    const s = fixture();
    s.cycle.env = {
      SAMPLE_APP_LOOP_REVIEW_ROUTINE_ID: "trig_review",
      SAMPLE_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok",
    };
    const goals: Goal[] = [1, 2, 3, 4, 5].map((n) => ({
      id: `g${n}`,
      title: `Goal ${n}`,
      health: 2,
      updated: "2026-12-24T00:00:00Z",
    }));
    const task: LoopTask = {
      id: "stalled-1",
      title: "Stalled task",
      assessment: "a1",
      insights: ["i1"],
      goals: goals.map((g) => g.id),
      updated: Date.now() - 90_000_000,
      state: "ACTIVE",
    };
    s.board.tasks = [task];
    s.board.goals = goals;
    s.board.activeInsights = [{ id: "i1", title: "Bug", goals: ["g1"], updated: 1 }];
    s.board.etags = new Map([["i1", "etag-1"]]);

    let active = true;
    let inFlight = 0;
    let maxInFlight = 0;
    const readGoals: string[] = [];
    const sentMessages: string[] = [];
    const delay = (ms = 25) => new Promise((r) => setTimeout(r, ms));

    s.google.readGoal = async (_r, _b, id) => {
      readGoals.push(id);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(id === staleGoalId || id === invalidateOnGoal ? 5 : 25);
      try {
        if (id === invalidateOnGoal) active = false;
        const g = goals.find((item) => item.id === id)!;
        return id === staleGoalId ? { ...g, updated: "2026-12-25T00:00:00Z" } : structuredClone(g);
      } finally {
        inFlight--;
      }
    };
    s.google.readTask = async () => structuredClone(task);
    s.google.insight = async () => ({ state: "ACTIVE", etag: "etag-1" });
    s.google.message = async (_r, _b, id) => {
      sentMessages.push(id);
      return "ok";
    };
    return {
      s,
      task,
      getMaxInFlight: () => maxInFlight,
      readGoals,
      sentMessages,
      current: () => active,
    };
  };

  // All 5 goals fresh: concurrency capped at 4 and follow-up message sent once.
  const okRun = makeStalled();
  await new LoopCycle(okRun.s.db, okRun.s.cycle).advance({
    claimReview: () => true,
    repo,
    board: okRun.s.board,
    tasks: [okRun.task],
    rows: [],
    history: [],
    current: okRun.current,
  });
  expect(okRun.getMaxInFlight()).toBe(4);
  expect(okRun.readGoals).toHaveLength(5);
  expect(okRun.sentMessages).toEqual(["stalled-1"]);

  // Stale goal in wave 1 stops g5 from being dispatched and returns syncing without messaging.
  const staleRun = makeStalled("g2");
  await new LoopCycle(staleRun.s.db, staleRun.s.cycle).advance({
    claimReview: () => true,
    repo,
    board: staleRun.s.board,
    tasks: [staleRun.task],
    rows: [],
    history: [],
    current: staleRun.current,
  });
  expect(staleRun.readGoals).toHaveLength(4);
  expect(staleRun.readGoals).not.toContain("g5");
  expect(staleRun.sentMessages).toEqual([]);
  expect(staleRun.task.progress).toBe("Esperando la sincronización con Stitch.");

  // Context invalidation in wave 1 stops g5 from being dispatched and suppresses messaging.
  const invalidRun = makeStalled(undefined, "g1");
  await new LoopCycle(invalidRun.s.db, invalidRun.s.cycle).advance({
    claimReview: () => true,
    repo,
    board: invalidRun.s.board,
    tasks: [invalidRun.task],
    rows: [],
    history: [],
    current: invalidRun.current,
  });
  expect(invalidRun.readGoals).toHaveLength(4);
  expect(invalidRun.readGoals).not.toContain("g5");
  expect(invalidRun.sentMessages).toEqual([]);
});

test("LoopCycle.finish runs multi-insight resolves concurrently, stops on failure, and preserves refusal precedence and 429 backoff", async () => {
  const runFinish = async (mode: "ok" | "mixed429AndRefused" | "network") => {
    const s = fixture();
    const keys = ["i1", "i2", "i3", "i4", "i5"];
    const task: LoopTask = {
      id: "t-finish",
      title: "Finish task",
      assessment: "a1",
      insights: keys,
      goals: ["g"],
      updated: 1,
      state: "COMPLETED",
      pr: 8,
    };
    s.board.tasks = [task];
    s.board.activeInsights = keys.map((id) => ({ id, title: id, goals: ["g"], updated: 1 }));
    s.board.etags = new Map(keys.map((id) => [id, `etag-${id}`]));
    const rows = [
      {
        repo,
        num: 8,
        title: "Finish PR",
        sha: head,
        base: "develop",
        state: "MERGED" as const,
        draft: false,
        merged: true,
        conflict: false,
        rejected: false,
        reviewed: true,
        checks: true,
        modified: false,
        updated: "2026-12-24T00:00:00Z",
        head: "stitch/t-finish",
      },
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    const attempted: string[] = [];
    const delay = (ms = 25) => new Promise((r) => setTimeout(r, ms));
    s.google.readTask = async () => structuredClone(task);
    s.google.insight = async (_r, _b, id) => ({ state: "ACTIVE", etag: `etag-${id}` });
    s.google.resolve = async (_r, _b, id) => {
      attempted.push(id);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const failing =
        (mode === "mixed429AndRefused" && (id === "i2" || id === "i3")) ||
        (mode === "network" && id === "i1");
      await delay(failing ? 5 : 25);
      try {
        if (mode === "mixed429AndRefused" && id === "i2")
          throw new Refused("Stitch 429", 429, 60_000, Date.now());
        if (mode === "mixed429AndRefused" && id === "i3") throw new Refused("Stitch 403", 403);
        if (mode === "network" && id === "i1") throw Error("lost network");
      } finally {
        inFlight--;
      }
    };
    const before = Date.now();
    await new LoopCycle(s.db, s.cycle).advance({
      claimReview: () => true,
      repo,
      board: s.board,
      tasks: [task],
      rows,
      history: [],
      current: () => true,
    });
    return { s, task, attempted, maxInFlight, before };
  };

  // All 5 insights resolve with concurrency capped at 4.
  const ok = await runFinish("ok");
  expect(ok.maxInFlight).toBe(4);
  expect(ok.attempted).toHaveLength(5);
  expect(ok.task.progress).toBe("Esperando la sincronización con Stitch.");

  // Mixed 429 + 403 in wave 1 stops i5, preserves 429 backoff, and returns refusal precedence.
  const mixed = await runFinish("mixed429AndRefused");
  expect(mixed.attempted).toHaveLength(4);
  expect(mixed.attempted).not.toContain("i5");
  expect(mixed.task.progress).toBe("Stitch rechazó la solicitud.");
  expect(stitchBackoffUntil(mixed.s.db)).toBeGreaterThanOrEqual(mixed.before + 60_000);

  // Network error in wave 1 stops i5 and reports unknown delivery.
  const net = await runFinish("network");
  expect(net.attempted).toHaveLength(4);
  expect(net.attempted).not.toContain("i5");
  expect(net.task.progress).toBe("Envío sin confirmar. Esperando a Stitch.");
});

test("a confirmed timeout renews only Loop admission against current develop", async () => {
  for (const verdict of ["approve", "repair", "obsolete", "wait"] as const) {
    const s = reviewFixture(verdict);
    s.cycle.writer = (r) => r === repo;
    const b = reviewBatch("waiting");
    b.base_sha = "f".repeat(40);
    b.items.push({ ...b.items[0], pr: 9 });
    b.session = "cse_previous";
    b.reason = { code: "result_timeout" };
    b.recovery = [{ pr: 8, status: "waiting", reason: "Sin resultado" }];
    s.history.push(b);
    s.cycle.canRetryTimeout = (batch) => batch.id === b.id;
    await s.loops.tick();
    s.sign("verified");
    const restarted = s.boot();
    await restarted.tick();
    expect(restarted.allowsReview(repo, 8, head, base)).toBe(verdict === "approve");
    expect(restarted.allowsReview(repo, 8, head, b.base_sha)).toBeFalse();
    expect(restarted.timeoutRepair(b, 8, head, base)).toBe(verdict === "repair");
    expect(restarted.timeoutRepair(b, 8, head, b.base_sha)).toBeFalse();
    expect(restarted.timeoutRepair({ ...b, id: "another" }, 8, head, base)).toBeFalse();
    expect(restarted.timeoutRepair({ ...b, session: "cse_other" }, 8, head, base)).toBeFalse();
    expect(restarted.timeoutRepair(b, 8, "d".repeat(40), base)).toBeFalse();
    expect(s.boot().timeoutRepair(b, 8, head, base)).toBeFalse();
    expect(s.messages).toEqual([]);
    expect(s.pr.state).toBe("open");
    expect(s.events).toHaveLength(1);
    expect(b.state).toBe("waiting");
  }
});

test("Bookmark Save visits a synchronized head before unseen completed tasks after restart", async () => {
  const s = parallelFixture(7);
  const project = "bookmark-save";
  registeredProject(s.db, project, s.board.workspace);
  const effects = new LoopEffects(s.db);
  await effects.once(project, "loop-update-branch", "w/pr/14", "update", async () =>
    "c".repeat(40),
  );
  const cycle = new LoopCycle(s.db, {
    ...s.cycle,
    writer: undefined,
    env: {
      BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_scoped",
      BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "token",
    },
  });
  const rows = new Metrics(s.db).rowsForRepos([repo]).map((r) => ({ ...r, repo: project }));
  await cycle.advance({
    repo: project,
    rows,
    board: s.board,
    tasks: s.board.tasks,
    history: [],
    claimReview: () => true,
    current: () => true,
  });
  expect(s.inspected[0]).toBe(14);
  expect(s.pr.merged).toBeFalse();
});

function stalledBookmark(scenario: "size" | "response" | "wait" | "reminder" | "missing-evidence") {
  const s = reviewFixture(scenario === "reminder" ? "approve" : "wait");
  const project = "bookmark-save";
  registeredProject(s.db, project, s.board.workspace);
  const old = Date.now() - 3600000;
  const source = { private: true, full_name: "franprince/" + project };
  const pull = {
    ...s.pr,
    base: { ...s.pr.base, repo: source },
    head: { ...s.pr.head, repo: source },
    requested_reviewers: [],
    requested_teams: [],
  };
  const rows = new Metrics(s.db).rowsForRepos([repo]).map((row) => ({ ...row, repo: project }));
  const effects = new LoopEffects(s.db);
  const record = (kind: string, subject: string, key: string, data: unknown) => {
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      fingerprint(project, kind, subject, key),
      project,
      kind,
      subject,
      old,
      JSON.stringify(data),
    ]);
  };
  s.task.updated = old + 1000;
  s.task.outcome = "private summary canary";
  if (scenario === "size") {
    rows[0].scope = { status: "waiting", reason: "size" };
    // Stored by a previous worker before the next GitHub refresh.
    rows[0].eligibility = JSON.parse(
      '{"status":"excluded","source":"preliminary","reasons":["too-many-lines"],"lines":2511,"files":1}',
    );
    pull.additions = s.files[0].additions = 2510;
  } else if (scenario === "response") {
    record("fix", "w/t", fingerprint(8, head), "fix");
    record("repair-followup", "w/t", "once", "clarification");
    s.db.run("INSERT INTO loop_regressions VALUES(?,?,?)", [
      fingerprint(project, "w", "t", "a", 8),
      head,
      JSON.stringify({ head, reason: "Falta validar el cálculo.", baseline: [] }),
    ]);
  } else if (scenario === "reminder" || scenario === "missing-evidence") {
    const oldHead = "7".repeat(40);
    s.db.run("INSERT INTO loop_regressions VALUES(?,?,?)", [
      fingerprint(project, "w", "t", "a", 8),
      oldHead,
      JSON.stringify({
        head: oldHead,
        reason: "Falta validar el cálculo.",
        reminded: scenario === "reminder",
        baseline: [],
      }),
    ]);
  } else {
    s.task.state = "FAILED";
    record("routine-review", project + "/8", "proof", {
      pr: 8,
      sha: head,
      autonomous: true,
      vote: { verdict: "wait", path: "", reason: "Falta evidencia del control." },
    });
  }
  const next = async () => {
    const original = s.cycle.client!(project, 8, head);
    const cycle = new LoopCycle(s.db, {
      ...s.cycle,
      writer: undefined,
      env: {
        BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_scoped",
        BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "token",
      },
      client: () => async (path, method, body) =>
        path === "pulls/8" && !method ? pull : original(path, method, body),
    });
    await cycle.advance({
      repo: project,
      rows,
      board: s.board,
      tasks: s.board.tasks,
      history: [],
      current: () => !s.control.paused,
      claimReview: () => true,
    });
  };
  return { ...s, next, rows, pull, effects, record };
}

test("a new Bookmark head with an approval but no added regression receives a pinned repair request", async () => {
  const s = stalledBookmark("reminder");
  await s.next();
  s.sign("verified");
  await s.next();
  await s.next();
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]).toContain("cálculo");
  expect(s.pr.merged).toBeFalse();
  expect(s.effects.receipt("bookmark-save", "fix", "w/t", fingerprint(8, head))?.state).toBe(
    "sent",
  );
});

test("a completed task missing a required regression gets one reminder despite a wait verdict", async () => {
  for (const mode of [
    "confirmed",
    "recent",
    "shared",
    "stale",
    "ordinary",
    "unsigned",
    "paused",
    "covered",
  ]) {
    const s = stalledBookmark("missing-evidence");
    if (mode === "covered") {
      s.addCheck();
      s.pull.additions = s.pr.additions;
      s.pull.changed_files = s.pr.changed_files;
    }
    if (mode === "recent") s.task.updated = Date.now();
    if (mode === "ordinary") s.db.run("DELETE FROM loop_regressions");
    if (mode === "shared")
      s.board.tasks.push({ ...s.task, id: "sibling", pr: undefined, state: "COMPLETED" });
    await s.next();
    if (mode !== "unsigned") s.sign("verified");
    if (mode === "paused") s.control.paused = true;
    if (mode === "stale") s.pull.head.sha = base;
    await s.next();
    await s.next();
    expect(s.messages, mode).toHaveLength(mode === "confirmed" ? 1 : 0);
    if (mode === "confirmed") {
      expect(s.messages[0]).toContain("cálculo");
      expect(s.messages[0]).not.toContain("Dictamen confirmado.");
      expect(s.effects.receipt("bookmark-save", "fix", "w/t", fingerprint(8, head))?.state).toBe(
        "sent",
      );
    }
    expect(s.pr.merged, mode).toBeFalse();
    expect(pendingChecks(s.db, ["bookmark-save"])).toEqual([]);
  }
});

test("a saved wait keeps a missing regression visible only after a confirmed original repair", async () => {
  for (const mode of [
    "same",
    "base",
    "codex",
    "no-claim",
    "no-fix",
    "uncertain",
    "before-fix",
    "failed-review",
  ]) {
    const s = stalledBookmark("missing-evidence");
    if (mode !== "no-fix") s.record("fix", "w/t", fingerprint(8, "7".repeat(40)), "original");
    if (mode === "uncertain") s.db.run("UPDATE loop_effects SET state='unknown' WHERE kind='fix'");
    // Authenticate the response before the publication window opens.
    const completed = s.task.updated;
    s.task.updated = Date.now();
    await s.next();
    s.sign("verified");
    await s.next();
    expect(s.messages, mode).toEqual([]);
    s.task.updated = mode === "before-fix" ? completed - 60000 : completed;
    if (mode === "base") s.pull.base.sha = s.pr.base.sha = "c".repeat(40);
    if (mode === "codex" || mode === "no-claim")
      s.db.run(
        "UPDATE loop_effects SET result=json_set(json_remove(result,'$.session','$.id'),'$.provider','codex','$.purpose','review','$.claim',?) WHERE kind='routine-review'",
        [mode === "codex" ? "a".repeat(32) : null],
      );
    if (mode === "failed-review")
      s.db.run(
        "UPDATE loop_effects SET result=json_set(result,'$.failed',1) WHERE kind='routine-review'",
      );
    await s.next();
    await s.next();
    expect(
      s.events.filter((e) => e.endsWith("/fire")),
      mode,
    ).toHaveLength(1);
    expect(s.messages, mode).toHaveLength(["same", "base", "codex"].includes(mode) ? 1 : 0);
    expect(s.pr.merged).toBeFalse();
    expect(pendingChecks(s.db, ["bookmark-save"])).toEqual([]);
  }
});

test("a legacy size exclusion never requests a smaller patch or grants approval", async () => {
  const s = stalledBookmark("size");
  await s.next();
  await s.next();
  expect(s.messages).toEqual([]);
  expect(s.pr.merged).toBeFalse();
  expect(pendingChecks(s.db, ["bookmark-save"])).toEqual([]);
});

test("stalled Bookmark Save tasks receive one scoped request with no CI or approval across restart", async () => {
  for (const kind of ["response", "wait"] as const) {
    const s = stalledBookmark(kind);
    if (kind === "wait") s.pull.additions = s.files[0].additions = 2533;
    await s.next();
    await s.next();
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toContain(head);
    expect(s.messages[0]).toContain(kind === "response" ? "cálculo" : "evidencia");
    expect(s.messages[0]).not.toContain("Reducí el diff");
    expect(s.messages[0]).not.toContain("canary");
    expect(s.pr.merged).toBeFalse();
    expect(s.effects.latest("bookmark-save", "merge", "w/pr/8")).toBeNull();
    expect(pendingChecks(s.db, ["bookmark-save"])).toEqual([]);
  }
});

test("Bookmark Save cannot contact a stale, shared, protected or ambiguous task", async () => {
  for (const mode of [
    "head",
    "changed",
    "shared",
    "recent",
    "paused",
    "rejected",
    "fork",
    "file",
    "size",
    "lost",
    "unknown",
    "archive",
    "feedback",
    "other",
  ]) {
    const s = stalledBookmark("response");
    if (mode === "head")
      s.google.readTask = async () => {
        s.pull.head.sha = "d".repeat(40);
        return s.task;
      };
    if (mode === "changed") s.google.readTask = async () => ({ ...s.task, state: "ACTIVE" });
    if (mode === "shared")
      s.board.tasks.push({ ...s.task, id: "other", pr: undefined, state: "ACTIVE" });
    if (mode === "recent") s.task.updated = Date.now();
    if (mode === "paused") s.control.paused = true;
    if (mode === "rejected") s.rows[0].rejected = true;
    if (mode === "fork") s.pull.head.repo = { private: true, full_name: "other/bookmark-save" };
    if (mode === "file") s.files[0].filename = ".github/workflows/release.yml";
    if (mode === "size") s.pull.additions = 4;
    if (mode === "unknown") s.db.run("UPDATE loop_effects SET state='unknown' WHERE kind='fix'");
    if (mode === "archive") s.task.remoteArchived = true;
    if (mode === "feedback") s.rows[0].reviewDecision = "CHANGES_REQUESTED";
    if (mode === "other") s.rows[0].sha = "d".repeat(40);
    if (mode === "lost")
      s.google.message = async () => {
        s.messages.push("lost");
        throw Error("lost");
      };
    await s.next();
    await s.next();
    expect(s.messages).toEqual(mode === "lost" ? ["lost"] : []);
    expect(s.pr.merged).toBeFalse();
  }
});

test("a confirmed same-head reminder needs newly recognized evidence for the diagnosed file before fresh review", async () => {
  for (const mode of [
    "new",
    "interaction",
    "interaction-other",
    "interaction-existing",
    "interaction-known",
    "interaction-no-reply",
    "existing",
    "unavailable",
    "truncated",
    "other",
    "lost",
    "changed",
    "stale",
    "repair",
  ]) {
    const s = stalledBookmark("reminder");
    const project = "bookmark-save";
    const first = "7".repeat(40);
    const key = fingerprint(project, "w", "t", "a", 8);
    s.addCheck();
    const file = s.files[1];
    const interaction = mode.startsWith("interaction");
    file.patch = interaction
      ? '@@ -0,0 +1 @@\n+it.each(["pen"])("use %s", (input) => { tap(panel, input); expect(panel).toBeVisible(); });'
      : '@@ -0,0 +1 @@\n+/* eslint no-restricted-imports: ["error", { "paths": ["fs", "node:fs"] }] */';
    s.pull.additions = s.pr.additions;
    s.pull.changed_files = s.pr.changed_files;
    const prior = {
      head: first,
      path: mode.endsWith("other")
        ? "src/other.test.ts"
        : interaction
          ? s.files[0].filename
          : file.filename,
      ...(interaction && { inlineEvidence: true }),
      ...(mode === "interaction-known" && { interactionEvidence: true }),
      baseline: [],
      reason: "prohibir importaciones",
      pythonEvidence: true,
    };
    s.db.run("UPDATE loop_regressions SET data=? WHERE subject=?", [JSON.stringify(prior), key]);
    s.db.run("INSERT INTO loop_regressions VALUES(?,?,?)", [
      key,
      head,
      JSON.stringify({
        ...prior,
        reminded: true,
        ...(mode === "changed" && { reason: "a different defect" }),
      }),
    ]);
    s.record("routine-review", project + "/8", "old", {
      sha: head,
      pr: 8,
      autonomous: true,
      vote: { verdict: mode === "repair" ? "repair" : "approve", reason: "anterior", path: "" },
    });
    s.record("fix", "w/t", fingerprint(8, head), "request");
    if (mode !== "interaction-no-reply")
      s.record("bookmark-evidence", "w/t", fingerprint(8, head), "evidence");
    s.record("repair-followup", "w/t", "once", "clarification");
    if (mode === "stale") s.task.updated -= 2000;
    if (mode === "lost") s.db.run("UPDATE loop_effects SET state='unknown' WHERE kind='fix'");
    const original = s.cycle.client!(project, 8, head);
    s.cycle.client = () => async (path, method, data) => {
      if (path === "compare/" + base + "..." + first + "?per_page=1") {
        if (mode === "unavailable") throw Error("missing");
        return {
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          files: [
            s.files[0],
            ...(mode.endsWith("existing")
              ? [file]
              : mode === "truncated"
                ? [{ ...file, patch: "@@ -0,0 +1,2 @@\n+text" }]
                : []),
          ],
        };
      }
      return original(path, method, data);
    };
    await s.next();
    if (mode === "new" || mode === "interaction") {
      expect(s.body()).toMatchObject({
        context: { regression: { head: first, checks: [file.filename] } },
      });
      const id = s.body()?.id;
      await s.next();
      expect(s.body()?.id).toBe(id);
    } else expect(s.body()).toBeUndefined();
    expect(s.messages).toHaveLength(mode === "interaction-no-reply" ? 1 : 0);
    expect(s.pr.merged).toBeFalse();
    expect(s.effects.latest(project, "merge", "w/pr/8")).toBeNull();
  }
});

test("a full Stitch queue defers a recovery repair until capacity returns", async () => {
  const s = reviewFixture("repair");
  s.cycle.writer = (r) => r === repo;
  s.cycle.currentHold = () => true;
  const b = reviewBatch("recovering");
  b.recovery = [{ pr: 8, sha: head, status: "queued", reason: "Nueva revisión" }];
  s.history.push(b);
  await s.loops.tick();
  s.sign("verified");
  s.board.tasks.push({
    ...s.task,
    id: "other",
    assessment: "busy",
    state: "ACTIVE",
    pr: undefined,
    insights: [],
  });
  s.loops.saveLimit(1, 1, 0);
  await s.boot().tick();
  expect(s.messages).toEqual([]);
  s.board.tasks.pop();
  await s.boot().tick();
  expect(s.messages).toHaveLength(1);
});

test("automatic selection waits for room in the project's next batch", async () => {
  const s = fixture();
  s.add();
  s.cycle.writer = (r) => r === repo;
  s.cycle.batchSize = () => 1;
  s.board.tasks.push({
    ...s.task,
    id: "other",
    assessment: "busy",
    state: "ACTIVE",
    pr: undefined,
    insights: [],
    goals: [],
  });
  await s.loops.tick();
  expect(s.events).not.toContain("start");
  s.board.tasks.pop();
  await s.boot().tick();
  expect(s.events).toContain("start");
});

test("a completed task still occupies batch space while its PR is open", async () => {
  const s = fixture();
  s.add();
  s.cycle.writer = (r) => r === repo;
  s.cycle.batchSize = () => 1;
  s.board.tasks.push({ ...s.task, id: "other", assessment: "busy", insights: [], goals: [] });
  await s.loops.tick();
  expect(s.events).not.toContain("start");
  s.board.tasks.pop();
  await s.boot().tick();
  expect(s.events).toContain("start");
});

test("Bookmark Save finishes its selected PR, then collects no more sources than fit in one batch", async () => {
  const s = parallelFixture(7);
  const project = "bookmark-save",
    effects = new LoopEffects(s.db);
  registeredProject(s.db, project, s.board.workspace);
  const now = Date.now();
  const group = new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
  group.individual(8, head);
  await group.advance(new Map([[8, head]]));
  s.db.run("UPDATE project_batch_state SET data=?", [
    JSON.stringify({
      since: now,
      separate: [{ pr: 8, sha: head }],
      waiting: { member: { pr: 9, sha: head }, since: now, base },
    }),
  ]);
  for (const pr of [9, 10, 11]) {
    const body = {
      pr,
      sha: head,
      id: "session-" + pr,
      ...(pr !== 11 && { vote: { verdict: "approve" } }),
    };
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      "a" + pr,
      project,
      "routine-review",
      project + "/" + pr,
      now - 30000,
      JSON.stringify(body),
    ]);
  }
  const cycle = new LoopCycle(s.db, {
    ...s.cycle,
    writer: undefined,
    batchSize: () => 3,
    env: {
      BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_scoped",
      BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "token",
    },
    client: () => async (path) => {
      if (path === "git/matching-refs/heads/claude/review-session-11")
        return [{ ref: "refs/heads/claude/review-session-11" }];
      throw Error("unexpected read " + path);
    },
  });
  const seen: number[] = [];
  const review = (cycle as unknown as { review: LoopReview }).review;
  review.inspect = async (_repo, _board, task) => {
    seen.push(task.pr!);
    if (task.pr === 11) throw Error("unconfirmed");
    return { action: "hold", note: "waiting", pending: true };
  };
  const rows = new Metrics(s.db).rowsForRepos([repo]).map((r) => ({ ...r, repo: project }));
  const next = async (expected: number) => {
    seen.length = 0;
    let claims = 0;
    await cycle.advance({
      repo: project,
      rows,
      board: s.board,
      tasks: s.board.tasks,
      history: [],
      claimReview: () => ++claims <= 4,
      current: () => true,
    });
    expect(claims).toBe(expected);
    return [...seen];
  };
  expect(await next(1)).toEqual([8]);
  expect(await next(1)).toEqual([8]);
  rows.find((r) => r.num === 8)!.state = "CLOSED";
  s.board.tasks = s.board.tasks.filter((t) => t.pr !== 8);
  // Identical heads cannot be batched. A pending review keeps the choice fixed.
  expect(await next(1)).toEqual([9]);
  expect(await next(1)).toEqual([9]);
  expect(s.fired).toEqual([]);
  expect(s.messages).toEqual([]);
});

test("a review ref with no commit message cannot authenticate a session or consume another trigger", async () => {
  const s = reviewFixture();
  await s.loops.tick();
  const original = s.cycle.client!(repo, 8, head);
  let valid = false;
  s.cycle.client = () => async (path, method, data) => {
    const response = await original(path, method, data);
    if (!valid && path.startsWith("commits/") && response?.commit) response.commit.message = "";
    return response;
  };
  s.sign("verified");
  const loop = s.boot();
  await loop.tick();
  expect(loop.pendingReview(repo, 8, head)).toMatchObject({
    reason: expect.stringContaining("sin mensaje"),
  });
  expect(s.pr.merged).toBeFalse();
  expect(s.events).toHaveLength(1);
  expect(s.messages).toEqual([]);
  valid = true;
  await loop.tick();
  expect(s.pr.merged).toBeTrue();
  expect(s.events.filter((v) => v.includes("routines/"))).toHaveLength(1);
});

test("only a recent confirmed completion may keep an individual Bookmark turn while Stitch responds", async () => {
  for (const mode of ["live", "expired", "unknown", "changed", "other", "shared", "missing"]) {
    const s = stalledBookmark("response");
    const group = new ProjectBatch(s.db, s.effects, "bookmark-save", "w", 4, () => true);
    group.individual(8, head);
    await group.advance(new Map([[8, head]]));
    s.task.state = "ACTIVE";
    s.task.updated = Date.now();
    if (mode === "shared") s.board.tasks.push({ ...s.task, id: "other", pr: 12 });
    if (mode === "changed") s.rows[0].sha = "1".repeat(40);
    if (mode !== "missing") {
      s.record(
        "ci-completion",
        mode === "other" ? "w/different" : "w/t",
        fingerprint(8, head),
        "received",
      );
      s.db.run("UPDATE loop_effects SET state=?,created=? WHERE kind='ci-completion'", [
        mode === "unknown" ? "unknown" : "sent",
        Date.now() - (mode === "expired" ? 16 : 1) * 60000,
      ]);
    }
    await s.next();
    await s.next();
    const restarted = new ProjectBatch(s.db, s.effects, "bookmark-save", "w", 4, () => true);
    expect(restarted.solo(8, head)).toBe(mode === "live");
    expect(s.pr.merged).toBeFalse();
    expect(s.messages).toEqual([]);
    expect(s.body()).toBeUndefined();
  }
});

test("a selected stale Bookmark merge can only request a pinned update on verified ancestry and a current approval", async () => {
  const workflow = await Bun.file(new URL("./review/pc/stitch-ci.yml", import.meta.url)).text();
  for (const mode of [
    "ok",
    "unknown",
    "diverged",
    "workflow",
    "changed",
    "task",
    "paused",
    "feedback",
  ]) {
    const s = reviewFixture();
    const project = "bookmark-save",
      old = "1".repeat(40),
      previous = "2".repeat(40);
    const effects = new LoopEffects(s.db);
    const group = new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
    let refresh: ((previous: string) => Promise<boolean>) | undefined;
    group.offer = (o) => {
      refresh = o.refresh;
    };
    loopFallback(s.db, project, 8, "stitch/test", head, old).save({
      run: 21,
      attempt: 1,
      checkIds: [7],
    });
    const writes: unknown[] = [];
    let selected = false;
    const owner = { private: true, full_name: "franprince/" + project };
    const mock = s.cycle.client!(project, 8, head);
    const client: API = async (path, method, body) => {
      if (method === "PUT") {
        writes.push([path, body]);
        if (mode === "unknown") throw Error("lost");
        return {};
      }
      if (path === "pulls/8" && !method)
        return {
          ...s.pr,
          requested_reviewers: mode === "feedback" && selected ? [{}] : [],
          requested_teams: [],
          base: { ref: "develop", sha: old, repo: owner },
          head: { ...s.pr.head, sha: mode === "changed" && selected ? old : head, repo: owner },
        };
      for (const sha of [old, previous]) {
        if (path === "compare/" + sha + "..." + base + "?per_page=1")
          return {
            base_commit: { sha },
            merge_base_commit: { sha },
            files: [],
            status: mode === "diverged" && sha === previous ? "diverged" : "ahead",
            behind_by: 0,
            ahead_by: 1,
          };
      }
      if (path.startsWith("contents/.github/workflows/"))
        return {
          type: "file",
          encoding: "base64",
          sha: mode === "workflow" && path.endsWith(head) ? old : head,
          content: Buffer.from(workflow).toString("base64"),
        };
      return mock(path, method, body);
    };
    const review = new LoopReview(s.db, effects, {
      ...s.cycle,
      writer: undefined,
      client: () => client,
      env: {
        BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_scoped",
        BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "token",
      },
    });
    const row = { ...new Metrics(s.db).rowsForRepos([repo])[0], repo: project };
    const inspect = () =>
      review.inspect(
        project,
        s.board,
        s.task,
        row,
        false,
        () => !(selected && mode === "paused"),
        async () => !(selected && mode === "task"),
        { group, claimRefresh: () => true },
      );
    await inspect();
    expect(refresh).toBeUndefined();
    s.sign("verified");
    await inspect();
    expect(refresh).toBeDefined();
    expect(writes).toEqual([]);
    selected = true;
    for (let n = 0; n < 2; n++) expect(await refresh!(previous), mode).toBe(mode === "ok");
    expect(writes, mode).toEqual(
      ["ok", "unknown"].includes(mode)
        ? [["pulls/8/update-branch", { expected_head_sha: head }]]
        : [],
    );
    expect(s.pr.merged).toBeFalse();
    expect(pendingChecks(s.db, [project])).toEqual([]);
  }
});

function bookmarkCodexRotation(
  project = "bookmark-save",
  batchSize = 4,
  inventory?: (n: number) => string,
) {
  const s = parallelFixture(10);
  registeredProject(s.db, project, s.board.workspace);
  const effects = new LoopEffects(s.db);
  const start = Date.now() - 20000;
  const insert = (pr: number, verdict?: string, sha = head, extra = {}) => {
    s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'sent',?)", [
      "receipt" + pr,
      project,
      "routine-review",
      project + "/" + pr,
      start + pr,
      JSON.stringify({
        provider: "codex",
        purpose: "review",
        autonomous: true,
        pr,
        base,
        sha,
        claim: "d".repeat(32),
        ...(verdict && {
          vote: { verdict, path: verdict === "repair" ? "src/file.ts" : "", reason: "test" },
        }),
        ...extra,
      }),
    ]);
  };
  const cycle = new LoopCycle(s.db, {
    ...s.cycle,
    writer: undefined,
    batchSize: () => batchSize,
    env: {
      BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID: "trig_scoped",
      BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN: "token",
    },
    client: (_r, n, sha) => async (path) => {
      if (inventory && path === "pulls/" + n)
        return {
          ...s.pr,
          number: n,
          head: {
            ...s.pr.head,
            sha,
            ref: "stitch/task-" + n,
            repo: { full_name: "franprince/" + project },
          },
        };
      if (inventory && path === "pulls/" + n + "/files?per_page=100")
        return [{ ...s.files[0], filename: inventory(n) }];
      throw Error("unexpected pending ref lookup " + path);
    },
  });
  const visited: number[] = [];
  const review = (cycle as unknown as { review: LoopReview }).review;
  review.inspect = async (_repo, _board, task) => {
    visited.push(task.pr!);
    return { action: "hold", note: "Need current base and checks" };
  };
  const rows = new Metrics(s.db).rowsForRepos([repo]).map((r) => ({ ...r, repo: project }));
  const tick = async (expected = 4, history: Batch[] = []) => {
    visited.length = 0;
    let claims = 0;
    await cycle.advance({
      repo: project,
      rows,
      board: s.board,
      tasks: s.board.tasks,
      history,
      claimReview: () => ++claims <= Math.max(4, batchSize),
      current: () => true,
    });
    expect(claims).toBe(expected);
    return [...visited];
  };
  return { s, effects, project, insert, tick, rows, review };
}

test("a manual PR releases a saved individual turn without releasing its reservation", async () => {
  const { s, effects, project, tick } = bookmarkCodexRotation();
  const group = new ProjectBatch(s.db, effects, project, "w", 4, () => true);
  group.individual(8, head);
  await group.advance(new Map([[8, head]]));
  expect(group.solo(8, head)).toBeTrue();
  const held: Batch = {
    id: "manual",
    repo: project,
    base_sha: base,
    started: Date.now(),
    attempt: 1,
    state: "observing",
    items: [{ pr: 8, head_sha: head, paths: ["src/item.ts"] }],
    recovery: [
      {
        pr: 8,
        sha: head,
        status: "observing",
        reason: "En observación hasta que lo retomes desde el panel.",
      },
    ],
  };
  expect(await tick(4, [held])).not.toContain(8);
  expect(new ProjectBatch(s.db, effects, project, "w", 4, () => true).solo(8, head)).toBeFalse();
  expect(held.recovery?.[0].status).toBe("observing");
});

test("sending task feedback holds the project until the next successful board read", async () => {
  const s = fixture();
  s.control.verdict = "repair";
  await s.loops.tick();
  expect(s.messages).toHaveLength(1);
  expect(s.loops.occupied(repo)).toBeTrue();
  expect(s.loops.occupied("another-app")).toBeFalse();
  const restarted = s.boot();
  expect(restarted.occupied(repo)).toBeTrue();
  await restarted.tick();
  expect(restarted.occupied(repo)).toBeFalse();
  expect(s.messages).toHaveLength(1);
});

test("a reserved individual defers new work only in its own workspace until expiry", async () => {
  for (const mode of ["individual", "review", "expired", "other"]) {
    const s = fixture();
    s.add();
    const now = Date.now();
    const workspace = mode === "other" ? "other" : s.board.workspace;
    new ProjectBatch(s.db, new LoopEffects(s.db), repo, workspace, 4, () => true);
    s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      repo,
      workspace,
      JSON.stringify({
        since: now,
        separate: [
          {
            pr: 8,
            sha: head,
            reviewUntil:
              mode === "review" ? now + 60000 : mode === "expired" ? now - 1000 : undefined,
          },
        ],
      }),
    ]);
    await s.loops.tick();
    if (mode === "review" || mode === "individual") {
      expect(s.events).toEqual([]);
      s.db.run(
        "UPDATE project_batch_state SET data=json_remove(json_set(data,'$.since',0),'$.separate[0].reviewUntil')",
      );
      await s.boot().tick();
    }
    expect(s.events, mode).toEqual(["loop_decision", "start"]);
  }
});

test("a freshly reviewed individual keeps its handoff ahead of a different repair", async () => {
  for (const mode of ["ready", "billing", "missing", "unrelated", "expired"]) {
    const { s, effects, insert, tick, review } = bookmarkCodexRotation();
    const now = Date.now();
    new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
    const selected = { pr: 8, sha: head, reviewUntil: now + (mode === "expired" ? -1000 : 60000) };
    s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
      "bookmark-save",
      "w",
      JSON.stringify({ since: now, separate: [selected] }),
    ]);
    insert(8, "approve");
    insert(9, "repair");
    review.inspect = async (_repo, _board, t, _row, _block, _current, _verified, { group }) => {
      if (t.pr === 9) return { action: "repair", note: "fix", verified: true };
      if (mode === "billing") group!.individual(8, head);
      else if (mode !== "missing")
        group!.offer({
          item: {
            pr: 8,
            head_sha: mode === "unrelated" ? base : head,
            paths: ["src/item.ts"],
            branch: "stitch/item",
            lines: 5,
          },
          base,
          check: async () => undefined,
        });
      return { action: "hold", note: "pending" };
    };
    const approved = mode === "ready" || mode === "billing";
    await tick(approved || mode === "expired" ? 1 : 2);
    expect(s.messages, mode).toHaveLength(approved ? 0 : 1);
    expect(
      new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true).solo(8, head),
      mode,
    ).toBe(approved);
    expect(s.pr.merged).toBeFalse();
  }
});

test("an active integration group does not admit queued separate PRs for inspection or repair", async () => {
  const { s, effects, insert, tick, review } = bookmarkCodexRotation();
  const now = Date.now();
  new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
  s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    "bookmark-save",
    "w",
    JSON.stringify({
      active: {
        id: "g1",
        base,
        pr: 20,
        head: "d".repeat(40),
        members: [{ pr: 8, sha: head }],
        created: now,
      },
      separate: [{ pr: 9, sha: head }],
    }),
  ]);
  insert(8, "approve");
  insert(9, "repair");
  const inspected: number[] = [];
  let advanced = false;
  review.inspect = async (_repo, _board, t, _row, _block, _current, _verified, { group }) => {
    inspected.push(t.pr!);
    if (group) {
      group.advance = async () => {
        advanced = true;
      };
    }
    if (t.pr === 9) return { action: "repair", note: "fix", verified: true };
    return { action: "hold", note: "active group member" };
  };
  await tick(1);
  expect(inspected).toEqual([8]);
  expect(s.messages).toHaveLength(0);
  expect(advanced).toBeTrue();
});

test("an unrelated repair cannot discard a ready single source or verified individual check", async () => {
  for (const mode of ["ready", "billing", "early", "new-base", "missing", "lost"]) {
    const { s, effects, insert, tick, review } = bookmarkCodexRotation();
    new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
    if (mode !== "billing" && mode !== "lost") {
      const since = Date.now() - (mode === "early" ? 1 : 20) * 60000;
      s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
        "bookmark-save",
        "w",
        JSON.stringify({ waiting: { member: { pr: 8, sha: head }, since, base } }),
      ]);
    }
    insert(8, "approve");
    insert(9, "repair");
    review.inspect = async (_repo, _board, t, _row, _block, _current, _verified, { group }) => {
      if (t.pr === 9) return { action: "repair", note: "fix", verified: true };
      if (mode === "billing") group!.individual(8, head);
      else if (mode !== "missing")
        group!.offer({
          item: { pr: 8, head_sha: head, paths: ["src/item.ts"], branch: "stitch/item", lines: 5 },
          base: mode === "new-base" ? head : base,
          check: async () => undefined,
        });
      return { action: "hold", note: "pending" };
    };
    // The compatible set was closed before review. No repair can join it.
    const ready = mode !== "missing";
    await tick(ready ? 1 : 2);
    expect(s.messages, mode).toHaveLength(ready ? 0 : 1);
    const after = new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
    expect(after.solo(8, head), mode).toBe(ready);
    if (mode === "lost") expect(after.priority(8, head)).toBeTrue();
    expect(s.pr.merged).toBeFalse();
  }
});

test("a compatible group reaches selection before an unrelated repair can take the turn", async () => {
  const scenarios = [
    { mode: "ready", claims: 4, expected: [8, 9, 11, 12] },
    { mode: "five", claims: 5, expected: [8, 9, 11, 12, 13] },
    { mode: "changed", claims: 3, expected: [8, 9] },
    { mode: "overlap", claims: 1, expected: [8] },
    { mode: "missing", claims: 4, expected: [8, 11, 12] },
    { mode: "reserved", claims: 1, expected: [9] },
  ];
  for (const { mode, claims, expected } of scenarios) {
    const { s, effects, insert, tick, rows, review } = bookmarkCodexRotation(
      "bookmark-save",
      mode === "five" ? 5 : 4,
      (n) => "src/" + (mode === "overlap" ? 8 : n) + ".ts",
    );
    const sha = (n: number) => n.toString(16).padStart(40, "0");
    for (const row of rows) row.sha = sha(row.num);
    insert(8, "approve", sha(8));
    insert(9, "approve", sha(9));
    insert(10, mode === "changed" ? "approve" : "repair", sha(10));
    if (mode === "changed") s.board.tasks = s.board.tasks.filter((t) => t.pr! <= 10);
    // The fixed group must start with peers at the same stage even
    // when one of them later fails to offer a fresh approval.
    if (mode === "five") insert(13, "approve", sha(13));
    if (mode === "ready" || mode === "missing" || mode === "five") {
      insert(11, "approve", sha(11));
      insert(12, "approve", sha(12));
    }
    if (mode === "reserved") {
      const group = new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
      group.individual(9, sha(9));
      await group.advance(new Map([[9, sha(9)]]));
    }
    const offered: number[] = [];
    let selected: number[] = [];
    review.inspect = async (_repo, _board, t, row, _block, _current, _verified, { group }) => {
      if (!group || !row) throw Error("Missing group");
      const n = row.num;
      if (n === 10)
        return { action: "repair", note: "regression", verified: true, revision: "repair" };
      if (mode !== "missing" || n !== 9) {
        group.offer({
          item: {
            pr: n,
            head_sha: row.sha,
            paths: ["src/" + (mode === "overlap" ? 8 : n) + ".ts"],
            lines: 5,
            branch: "stitch/task-" + n,
          },
          base,
          check: async () => undefined,
        });
        offered.push(n);
      }
      // Stop at the actual handoff to the group planner. No remote publisher.
      group.advance = async (heads) => {
        selected = offered.filter((pr) => heads.get(pr) === sha(pr));
      };
      return { action: "hold", note: t.title };
    };
    await tick(claims);
    expect(selected, mode).toEqual(expected);
    expect(s.messages, mode).toHaveLength(selected.length ? 0 : 1);
    if (mode === "ready") {
      // The repair waits until the selected batch leaves the queue.
      await tick(4);
      expect(s.messages).toHaveLength(0);
      for (const row of rows) if (selected.includes(row.num)) row.state = "CLOSED";
      s.board.tasks = s.board.tasks.filter((t) => !selected.includes(t.pr!));
      await tick(1);
      expect(s.messages).toHaveLength(1);
    }
    expect(s.pr.merged).toBeFalse();
  }
});

test("Bookmark Save collects delivered Codex decisions before losing their base and rotates the remaining slots", async () => {
  const { s, effects, project, insert, tick } = bookmarkCodexRotation();
  insert(8, undefined, head, { failed: true });
  insert(9, "approve", "f".repeat(40));
  insert(10, "approve", head, { failed: true });
  insert(11, "wait");
  insert(12, "repair");
  insert(13, "approve");
  insert(14, "approve");
  insert(15, "approve");
  insert(16, "repair");
  insert(17, "approve");
  expect(effects.recentReviews(project)).toEqual([]);
  const first = await tick();
  expect(first.slice(0, 3)).toEqual([13, 14, 12]);
  expect(first).toContain(8);
  const second = await tick();
  expect(second.slice(0, 3)).toEqual([15, 17, 16]);
  expect(second).toContain(9);
  expect(s.fired).toEqual([]);
  expect(s.messages).toEqual([]);
  expect(s.pr.merged).toBeFalse();
});

test("Bookmark Save checks only the fixed group until its combined CI releases the repository", async () => {
  const { s, effects, insert, tick } = bookmarkCodexRotation();
  new ProjectBatch(s.db, effects, "bookmark-save", "w", 4, () => true);
  // Replay only the selection phase with a persisted group and no publisher.
  s.board.readOnly = true;
  const members = [16, 17].map((pr) => ({ pr, sha: head }));
  const active = {
    members,
    base,
    id: fingerprint("w", base, members).slice(0, 32),
    pr: 18,
    created: Date.now(),
  };
  s.db.run("INSERT INTO project_batch_state VALUES(?,?,?)", [
    "bookmark-save",
    "w",
    JSON.stringify({ active }),
  ]);
  insert(8, "repair");
  insert(9, "repair");
  for (const pr of [12, 13, 14, 15, 16, 17]) insert(pr, "approve");
  expect(await tick(2)).toEqual([16, 17]);
  expect(await tick(2)).toEqual([16, 17]);
  s.db.run("DELETE FROM project_batch_state WHERE workspace='w'");
  s.board.readOnly = false;
  expect((await tick()).slice(0, 2)).toEqual([12, 13]);
  expect(s.fired).toEqual([]);
  expect(s.messages).toEqual([]);
  expect(s.pr.merged).toBeFalse();
});

async function independentFixture(limit = 4) {
  const s = overflowFixture();
  const apps = new LoopApps(
    s.db,
    [repo],
    () => s.board.workspace,
    () => false,
    "test",
  );
  apps.api.workspaces = async () => [
    {
      name: "workspaces/" + s.board.workspace,
      repositories: [{ url: "franprince/" + repo, config: { baseBranch: "develop" } }],
    },
  ];
  apps.api.workspaceBranch = async () => "develop";
  await apps.migrate();
  s.loops.turns.planner = { db: s.db, limit: () => limit };
  const controls = new ReviewControls(s.db);
  const settings = controls.read();
  settings.projects = { [repo]: { ci: "auto", reviewer: "codex" } };
  settings.parallelBatches = limit;
  s.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(settings)]);
  const working = {
    ...s.task,
    id: "working",
    assessment: "different",
    insights: ["j"],
    pr: 9,
    state: "ACTIVE",
  };
  s.board.tasks.push(working);
  s.board.activeInsights!.push({ ...issue, id: "j" });
  return { ...s, working };
}

test("PC offers can queue at capacity and pickup wins against a concurrent Loop write", async () => {
  const s = await independentFixture(1);
  registeredProject(s.db, "peer", "other");
  s.db.run("UPDATE project_registry SET ci_at=?,ci_pr=1 WHERE repo='peer'", [Date.now()]);
  await s.loops.tick();
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  expect(await s.take()).toBeNull();
  s.db.run("UPDATE project_registry SET ci_at=NULL,ci_pr=NULL WHERE repo='peer'");
  const turns = s.loops.turns;
  const done = await turns.acquire(repo, "scan", () => true);
  expect(done).toBeFunction();
  try {
    const job = await s.take();
    expect(job?.change.pr).toBe(8);
    expect(turns.reserveLoop(repo, "loop")).toBeUndefined();
    expect(projectUsage(s.db).active).toMatchObject([{ repo, pr: 8 }]);
  } finally {
    done?.();
  }
});

test("one independent PC review can use the only turn while the project's writer stays exclusive", async () => {
  const s = await independentFixture(1);
  await s.loops.tick();
  expect(projectUsage(s.db).background).toMatchObject([{ repo, tasks: 1, pr: 9 }]);
  expect(occupiedSlots(projectUsage(s.db))).toBe(0);
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  const job = await s.take();
  expect(job?.change.pr).toBe(8);
  expect(projectUsage(s.db).active).toMatchObject([{ repo, pr: 8 }]);
  expect(occupiedSlots(projectUsage(s.db))).toBe(1);
  expect(await s.take()).toBeNull();
  expect(completeCodex(s.db, { ...job!, review: approval })).toBeTrue();
  expect(occupiedSlots(projectUsage(s.db))).toBe(0);
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-result");
  await s.boot().tick();
  expect(s.events).toEqual([]);
  expect(s.pr.merged).toBeFalse();
  expect(await s.take()).toBeNull();
  s.board.tasks.pop();
  await s.boot().tick();
  expect(s.pr.merged).toBeFalse();
  await s.boot().tick();
  expect(s.pr.merged).toBeTrue();
});

test("a parallel PC claim refuses stale, ambiguous, shared and over-capacity work", async () => {
  for (const mode of [
    "stale",
    "overlap",
    "uncertain",
    "same",
    "full",
    "changed",
    "pause",
    "policy",
  ]) {
    const s = await independentFixture(mode === "full" ? 1 : 4);
    if (mode === "overlap") s.working.insights = ["i"];
    if (mode === "uncertain") s.working.ambiguousPR = true;
    if (mode === "same") s.working.pr = 8;
    await s.loops.tick();
    if (mode === "full") {
      registeredProject(s.db, "other-project", "other");
      s.db.run("UPDATE project_registry SET ci_pr=2,ci_at=? WHERE repo='other-project'", [
        Date.now(),
      ]);
    }
    if (mode === "stale") s.db.run("UPDATE project_registry SET observed=0");
    if (mode === "pause") s.db.run("UPDATE review_controls SET data=json_set(data,'$.paused',1)");
    if (mode === "policy")
      s.db.run("UPDATE review_controls SET data=json_remove(data,'$.projects')");
    if (mode === "changed") {
      s.task.updated++;
      recordTasks(s.db, repo, s.board.tasks, s.board);
    }
    expect(await s.take(), mode).toBeNull();
    expect(s.events, mode).toEqual([]);
    expect(s.pr.merged).toBeFalse();
  }
});

test("a withdrawn test edit stops driving correction requests, including stored follow-ups", async () => {
  for (const mode of ["ordinary", "reminder", "response"] as const) {
    const legacy = mode === "ordinary" ? undefined : stalledBookmark(mode);
    const s = legacy ?? reviewFixture();
    const project = legacy ? "bookmark-save" : repo;
    const rejected = "7".repeat(40);
    const path = "src/filters.test.tsx";
    const reason = "Exigir una sincronización de filtros en la prueba.";
    const key = fingerprint(project, "w", "t", "a", 8);
    s.db.run("INSERT OR REPLACE INTO loop_regressions VALUES(?,?,?)", [
      key,
      mode === "response" ? head : rejected,
      JSON.stringify({
        head: rejected,
        path,
        reason,
        baseline: ["old-control"],
        reminded: !!legacy,
      }),
    ]);
    const client = s.cycle.client!(project, 8, head);
    s.cycle.client = () => async (url, method, body) => {
      if (url === "compare/" + base + "..." + rejected + "?per_page=1")
        return {
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          files: [
            {
              filename: path,
              status: "modified",
              additions: 1,
              deletions: 1,
              patch: "@@ -1 +1 @@\n-});\n+}, 15000);",
            },
          ],
        };
      return client(url, method, body);
    };
    const next = legacy?.next ?? (() => s.loops.tick());
    await next();
    s.sign("verified");
    await next();
    await next();
    expect(s.messages, mode).toHaveLength(1);
    expect(s.messages[0]).toContain("comportamiento solicitado en la tarea original");
    expect(s.messages[0]).not.toContain(reason);
    expect(s.messages[0]).not.toContain(path);
    expect(s.pr.merged).toBeFalse();
    const saved = s.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM loop_regressions WHERE subject=? AND sha=?",
      )
      .get(key, head);
    expect(JSON.parse(saved!.data).baseline).toEqual(["old-control"]);
  }
});

test("every registered project allows only a static review beside an independent task", async () => {
  for (const mode of ["scoped", "batch"]) {
    const s = await independentFixture();
    s.cycle.writer = () => mode === "batch";
    s.board.tasks[1].pr = undefined;
    await s.loops.tick();
    const job = await s.take();
    expect(job?.purpose, mode).toBe("review");
    const review = JSON.stringify({
      verdict: "repair",
      path: "src/calc.ts",
      reason: "Cubrir el caso cero.",
    });
    expect(completeCodex(s.db, { ...job!, review })).toBeTrue();
    await s.loops.tick();
    expect(s.events).toEqual([]);
    expect(s.messages).toEqual([]);
    expect(s.pr.merged).toBeFalse();
    expect(await s.take()).toBeNull();
  }
});

test("the PC atomically rechecks the deadline and independent task after GitHub preflight", async () => {
  for (const race of ["claim", "expiry", "task", "capacity"]) {
    const s = await independentFixture();
    await s.loops.tick();
    let changed = false;
    const job = await claimCodex(s.db, s.cycle.env!, () => async (path, method, body) => {
      if (!changed) {
        changed = true;
        if (race === "claim") expect((await s.take())?.purpose).toBe("review");
        if (race === "expiry")
          s.db.run("UPDATE loop_effects SET created=? WHERE kind='routine-review'", [
            Date.now() - 300000,
          ]);
        if (race === "task") {
          s.working.pr = 8;
          recordTasks(s.db, repo, s.board.tasks, s.board);
        }
        if (race === "capacity") {
          registeredProject(s.db, "other-project", "other");
          s.db.run("UPDATE project_registry SET ci_pr=2,ci_at=? WHERE repo='other-project'", [
            Date.now(),
          ]);
          s.db.run("UPDATE review_controls SET data=json_set(data,'$.parallelBatches',1)");
        }
      }
      return s.api(path, method, body);
    });
    expect(changed).toBeTrue();
    expect(job, race).toBeNull();
    expect(s.pr.merged).toBeFalse();
  }
});

async function importProject(db: Queue["db"], name: string, workspace: string) {
  const apps = new LoopApps(
    db,
    [name],
    () => workspace,
    () => false,
    "test",
  );
  apps.api.workspaces = async () => [
    {
      name: "workspaces/" + workspace,
      repositories: [{ url: "franprince/" + name, config: { baseBranch: "develop" } }],
    },
  ];
  apps.api.workspaceBranch = async () => "develop";
  await apps.migrate();
  return apps;
}

test("the batch collection window runs before review and survives restart", async () => {
  const s = reviewFixture();
  await importProject(s.db, repo, s.board.workspace);
  s.cycle.writer = (r) => r === repo;
  s.cycle.batchSize = () => 4;
  await s.loops.tick();
  expect(s.events).toEqual([]);
  const waiting = s.boot();
  await waiting.tick();
  expect(s.events).toEqual([]);
  expect(waiting.allowsReview(repo, 8, head, base)).toBeFalse();
  expect(s.pr.merged).toBeFalse();
  s.db.run("UPDATE project_batch_state SET data=json_set(data,'$.waiting.since',?)", [
    Date.now() - 301000,
  ]);
  await waiting.tick();
  expect(s.events).toHaveLength(1);
  s.sign("verified");
  const selected = s.boot();
  await selected.tick();
  expect(selected.allowsReview(repo, 8, head, base)).toBeTrue();
  expect(selected.allowsReview(repo, 8, head, "c".repeat(40))).toBeFalse();
  expect(selected.allowsReview(repo, 9, head, base)).toBeFalse();
  // Losing the selection invalidates the handoff, even with a fresh approval.
  s.db.run("UPDATE project_batch_state SET data='{}' WHERE repo=?", [repo]);
  expect(selected.allowsReview(repo, 8, head, base)).toBeFalse();
  expect(s.events).toHaveLength(1);
});

test("selecting a PC reviewer needs no other provider and cannot bypass batch admission or CI", async () => {
  const s = overflowFixture();
  await importProject(s.db, repo, s.board.workspace);
  s.cycle.env = {};
  s.cycle.writer = (r) => r === repo;
  s.cycle.batchSize = () => 1;
  const controls = new ReviewControls(s.db);
  const choose = (reviewer: string) =>
    controls.changeProject(
      new URLSearchParams({
        action: "project",
        repo,
        reviewer,
        ci: "auto",
        claudeLimit: "",
        batchLimit: "",
        revision: String(controls.read().revision),
      }),
      [repo],
      [repo],
      () => true,
    );
  expect(choose("codex")).toBe("project");
  const loop = s.boot();
  await loop.tick();
  expect(loop.pendingReview(repo, 8, head)).toBe("codex-queued");
  expect(loop.allowsReview(repo, 8, head, base)).toBeFalse();
  const job = await s.take();
  expect(job?.purpose).toBe("review");
  expect(choose("claude")).toBe("project");
  expect(completeCodex(s.db, { ...job!, review: approval })).toBeTrue();
  await loop.tick();
  expect(loop.allowsReview(repo, 8, head, base)).toBeTrue();
  expect(loop.allowsReview(repo, 8, head, "d".repeat(40))).toBeFalse();
  expect(s.pr.merged).toBeFalse();
  expect(s.events).toEqual([]);
});

test("oldest open PRs get the first pass, then untouched sources advance through passive waits", async () => {
  for (const name of [ownRepo, "bookmark-save", "new-import"]) {
    const { s, rows, tick, project } = bookmarkCodexRotation(name);
    for (const row of rows) {
      row.createdAt = new Date(Date.UTC(2026, 0, 20 - row.num)).toISOString();
      row.updated = new Date(Date.UTC(2026, 0, row.num)).toISOString();
    }
    savePRBlock(s.db, project, 17, head, { reason: "Manual", manual: true }, Date.now());
    expect(await tick()).toEqual([16, 15, 14, 13]);
    expect(await tick()).toEqual([12, 11, 10, 9]);
    rows.find((r) => r.num === 17)!.sha = base;
    expect((await tick()).slice(0, 2)).toEqual([17, 8]);
  }
});

test("a passive individual yields to the next approved PR, while a quota wait keeps its turn", async () => {
  for (const queued of [true, false]) {
    const { s, project, review, effects, tick } = bookmarkCodexRotation();
    const group = new ProjectBatch(s.db, effects, project, "w", 1, () => true);
    group.individual(8, head);
    await group.advance(new Map([[8, head]]));
    const visited: number[] = [];
    review.inspect = async (_repo, _board, t, _row, _prior, _current, _verified, { group }) => {
      visited.push(t.pr!);
      if (t.pr === 9) group!.individual(9, head);
      return { action: "hold", note: "Esperando evidencia.", queued: t.pr === 8 && queued };
    };
    await tick(queued ? 1 : 2);
    expect(visited).toEqual(queued ? [8] : [8, 9]);
    const next = new ProjectBatch(s.db, effects, project, "w", 1, () => true);
    expect(next.solo(8, head)).toBe(queued);
    expect(next.solo(9, head)).toBe(!queued);
  }
});
test("the open PR limit defers automatic task creation and resumes after the backlog drains", async () => {
  for (const limit of [undefined, "1", "0", "invalid"]) {
    const s = fixture();
    s.add();
    if (limit !== undefined) s.cycle.env!.LOOP_OPEN_PR_LIMIT = limit;
    const n = limit === "1" || limit === "0" ? 1 : 10;
    for (let i = 0; i < n; i++) {
      const pr = i + 8;
      s.board.tasks.push({
        ...s.task,
        pr,
        id: "task" + pr,
        assessment: "other" + pr,
        insights: [],
        goals: [],
      });
      if (i)
        s.db.run(
          "INSERT INTO metrics SELECT repo,?,json_set(data,'$.num',?) FROM metrics WHERE num=8",
          [pr, pr],
        );
    }
    s.control.verdict = "wait";
    await s.loops.tick();
    expect(s.events.includes("start")).toBe(limit === "0");
    if (limit !== "0") {
      expect(s.loops.view().projects[0].solutions[0].automatic).toContain("PRs abiertos");
      s.db.run("UPDATE metrics SET data=json_set(data,'$.state','CLOSED') WHERE num=8");
      await s.loops.tick();
      expect(s.events).toContain("start");
    }
  }
});

test("a temporary block lets another PR advance and expires for the same revision", async () => {
  const { s, rows, tick, project } = bookmarkCodexRotation();
  for (const row of rows) row.createdAt = "2026-12-10T00:00:00Z";
  const now = Date.now();
  const block = { reason: "Retry", manual: false, retryAt: now + 60000 };
  savePRBlock(s.db, project, 8, head, block, now);
  expect(await tick()).toEqual([9, 10, 11, 12]);
  savePRBlock(s.db, project, 8, head, { ...block, retryAt: now - 1 }, now);
  expect(await tick()).toEqual([8, 13, 14, 15]);
});

test("a direct import honors an explicit workflow or job after restart without becoming a writer", async () => {
  for (const settings of [
    { SAMPLE_APP_CI_WORKFLOW: "required.yml" },
    { SAMPLE_APP_CI_JOBS: "Unit" },
  ]) {
    const s = fixture();
    registeredProject(s.db, repo, "w", false);
    s.cycle.writer = () => false;
    Object.assign(s.cycle.env!, settings);
    await s.boot().tick();
    await s.boot().tick();
    expect(s.events).toContain("loop_review");
    expect(s.pr.merged).toBeFalse();
  }
});

test("a historical PR leaves a stalled task eligible when all PR turns are in use", async () => {
  for (const merged of [true, false]) {
    const s = reviewFixture();
    registeredProject(s.db, repo, "w", false);
    registeredProject(s.db, "peer", "other", false);
    s.db.run("UPDATE project_registry SET ci_pr=11,ci_at=? WHERE repo='peer'", [Date.now()]);
    s.pr.merged = merged;
    s.sync();
    s.board.tasks.push({ ...s.task, id: "earlier", assessment: "a-old", insights: ["past"] });
    delete s.task.pr;
    s.task.state = "ACTIVE";
    s.task.updated = Date.now() - 90_000_000;
    s.loops.turns.planner = { db: s.db, limit: () => 1 };
    await s.loops.tick();
    expect(s.events).toEqual(merged ? ["fix t"] : []);
    expect(occupiedSlots(projectUsage(s.db))).toBe(1);
  }
});

test("task admission counts distinct linked PRs including drafts, separately from integration and task limits", async () => {
  for (const mode of ["multiple", "duplicate", "draft", "disabled", "full"]) {
    const s = fixture();
    s.add();
    registeredProject(s.db, repo, "w", false);
    s.loops.turns.planner = { db: s.db, limit: () => 1 };
    s.cycle.batchSize = () => 4;
    s.cycle.writer = () => true;
    if (mode === "disabled" || mode === "full") s.cycle.env!.LOOP_OPEN_PR_LIMIT = "0";
    s.cycle.client = () => async (path, method, body) => {
      const match = /^pulls\/(\d+)$/.exec(path);
      if (match)
        return {
          ...s.pr,
          number: Number(match[1]),
          head: { ...s.pr.head, ref: "stitch/source-" + match[1] },
        };
      return s.api(path.replace(/^pulls\/\d+\//, "pulls/8/"), method, body);
    };
    if (mode === "multiple") {
      const client = new StitchLoops(
        "test",
        () => "w",
        () => false,
        (async () =>
          Response.json({
            name: "workspaces/w/tasks/multi",
            state: "COMPLETED",
            artifacts: [8, 9].map((n) => ({
              pullRequest: { url: "https://github.com/franprince/" + repo + "/pull/" + n },
            })),
          })) as unknown as typeof fetch,
      );
      const task = await client.readTask(repo, s.board, "multi");
      expect(task.ambiguousPR).toBeTrue();
      s.board.tasks.push(task);
    }
    for (let pr = 8; pr < 18; pr++) {
      if (pr > 8)
        s.db.run(
          "INSERT INTO metrics SELECT repo,?,json_set(data,'$.num',?) FROM metrics WHERE num=8",
          [pr, pr],
        );
      if (mode === "draft" && pr === 17)
        s.db.run("UPDATE metrics SET data=json_set(data,'$.draft',json('true')) WHERE num=17");
      if (mode === "multiple" && pr < 10) continue;
      s.board.tasks.push({
        ...s.task,
        id: "task" + pr,
        pr: mode === "duplicate" && pr === 17 ? 16 : pr,
        assessment: "other" + pr,
        goals: [],
        insights: [],
      });
    }
    if (mode === "full") {
      s.loops.saveLimit(1, 0, 0);
      s.board.tasks.push({
        ...s.task,
        pr: undefined,
        id: "older",
        goals: [],
        insights: [],
        state: "ACTIVE",
        updated: Date.now(),
      });
    }
    s.control.verdict = "wait";
    await s.loops.tick();
    expect({ mode, started: s.events.includes("start") }).toEqual({
      mode,
      started: mode === "duplicate" || mode === "disabled",
    });
  }
});

test("dated approvals and finished checks resume once before ordinary rotation in every project", async () => {
  for (const project of [ownRepo, "bookmark-save", "new-import"]) {
    const { s, rows, insert, tick } = bookmarkCodexRotation(project);
    for (const row of rows) row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
    expect(await tick()).toEqual([8, 9, 10, 11]);
    // The offer predates our last visit. The response arrived afterwards.
    insert(11, "approve");
    insert(9, "approve");
    insert(8, "approve", base);
    insert(10, "approve", head, { failed: true });
    expect(await tick()).toEqual([9, 11, 12, 13]);
    const row = rows.find((r) => r.num === 11)!;
    row.ciPassedHead = head;
    expect(await tick()).toEqual([11, 14, 15, 16]);
    expect((await tick())[0]).toBe(17);
    expect(s.db.query("SELECT * FROM loop_approvals").all()).toEqual([]);
    savePRBlock(
      s.db,
      project,
      11,
      head,
      { manual: false, reason: "Cooldown", retryAt: Date.now() - 1 },
      Date.now(),
    );
    expect((await tick())[0]).toBe(11);
  }
});

test("a verified solo handoff reaches the writer before unrelated inspections", async () => {
  const { s, effects, project, review, rows, tick, insert } = bookmarkCodexRotation(ownRepo);
  for (const row of rows) row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
  const group = new ProjectBatch(s.db, effects, project, "w", 1, () => true);
  group.individual(9, head);
  await group.advance(new Map([[9, head]]));
  insert(8, "approve");
  const seen: number[] = [];
  review.inspect = async (_repo, _board, t) => {
    seen.push(t.pr!);
    return { action: "handoff", note: "ready", base };
  };
  await tick(1);
  expect(seen).toEqual([9]);
  expect(s.db.query("SELECT key FROM loop_approvals").values()).toEqual([[project + "/9/" + head]]);
});

test("an accepted write waits for its poll without reviewing another PR or dropping the selection", async () => {
  const { s, effects, project, rows, tick, insert } = bookmarkCodexRotation();
  for (const row of rows) row.createdAt = "2026-12-12T00:00:00Z";
  const boot = () => new ProjectBatch(s.db, effects, project, "w", 1, () => true);
  const group = boot();
  group.individual(8, head);
  await group.advance(new Map([[8, head]]));
  insert(8, "approve");
  const block = {
    reason: "Updating",
    manual: false,
    retryAt: Date.now() + 30000,
    retainTurn: true,
  };
  savePRBlock(s.db, project, 8, head, block, Date.now());
  expect(await tick(0)).toEqual([]);
  expect(boot().solo(8, head)).toBeTrue();
  savePRBlock(s.db, project, 8, head, { ...block, retryAt: Date.now() - 1 }, Date.now());
  expect((await tick())[0]).toBe(8);
});

test("both orders of conflicting multi-PR links block review, admission and direct merge", async () => {
  for (const primary of [8, 9]) {
    const s = fixture();
    registeredProject(s.db, repo, "w", false);
    s.cycle.writer = () => false;
    const client = new StitchLoops(
      "test",
      () => "w",
      () => false,
      (async () =>
        Response.json({
          name: "workspaces/w/tasks/multi",
          state: "COMPLETED",
          artifacts: [primary, 17 - primary].map((n) => ({
            pullRequest: { url: "https://github.com/franprince/" + repo + "/pull/" + n },
          })),
        })) as unknown as typeof fetch,
    );
    s.board.tasks.push(await client.readTask(repo, s.board, "multi"));
    for (let i = 0; i < 2; i++) {
      const loop = s.boot();
      loop.turns.planner = { db: s.db, limit: () => 1 };
      await loop.tick();
      for (const num of [8, 9]) expect(loop.allowsReview(repo, num, head, base)).toBeFalse();
    }
    expect(s.events).not.toContain("loop_review");
    expect(s.pr.merged).toBeFalse();
  }
});

test("the tenth linked draft counts outside the writer branch scope without gaining eligibility", async () => {
  const s = fixture();
  s.add();
  registeredProject(s.db, repo, "w", false);
  s.loops.turns.planner = { db: s.db, limit: () => 1 };
  const metrics = new Metrics(s.db);
  const pulls = Array.from({ length: 10 }, (_, i) => ({
    number: 23 + i,
    title: "Open",
    state: "OPEN",
    updatedAt: new Date().toISOString(),
    baseRefName: "develop",
    headRefName: (i === 9 ? "feature/" : "stitch/") + i,
    isCrossRepository: false,
    headRefOid: head,
    isDraft: true,
    additions: 1,
    deletions: 1,
    files: { totalCount: 1, nodes: [{ path: "file.ts", changeType: "MODIFIED" }] },
    commits: { totalCount: 1 },
    reviews: { totalCount: 0, nodes: [] },
    labels: { nodes: [] },
  }));
  for (const row of pulls)
    s.board.tasks.push({
      ...s.task,
      pr: row.number,
      id: "task" + row.number,
      goals: [],
      insights: [],
      assessment: "other" + row.number,
    });
  const sync = () =>
    metrics.sync(repo, (async () =>
      Response.json({
        data: { repository: { pullRequests: { nodes: pulls, pageInfo: { hasNextPage: false } } } },
      })) as unknown as typeof fetch);
  await sync();
  expect(metrics.pullRows(repo, 32)).toEqual([]);
  // On upgrade the last GitHub sync can still be fresh, but that version
  // recorded only branches eligible for the writer.
  s.db.run("DELETE FROM loop_other_pulls WHERE repo=?", [repo]);
  await s.loops.tick();
  expect(s.events).not.toContain("start");
  await sync();
  await s.loops.tick();
  expect(s.events).not.toContain("start");
  pulls[9].state = "CLOSED";
  await sync();
  await s.loops.tick();
  expect(s.events).toContain("start");
});

test("legacy batch capacity counts every distinct open task artifact", async () => {
  const s = fixture();
  s.add();
  s.cycle.writer = () => true;
  s.cycle.batchSize = () => 2;
  s.db.run("INSERT INTO metrics SELECT repo,9,json_set(data,'$.num',9) FROM metrics WHERE num=8");
  s.board.tasks.push({
    ...s.task,
    id: "else",
    goals: [],
    insights: [],
    assessment: "else",
    ambiguousPR: true,
    otherPRs: [9],
  });
  s.control.verdict = "wait";
  await s.loops.tick();
  expect(s.events).not.toContain("start");
  s.db.run("UPDATE metrics SET data=json_set(data,'$.state','CLOSED') WHERE num=9");
  await s.loops.tick();
  expect(s.events).toContain("start");
});

test("a matching approval still wakes once on green CI more than an hour after the offer", async () => {
  const { s, rows, insert, tick } = bookmarkCodexRotation("new-import");
  for (const row of rows) row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
  insert(9, "approve");
  expect((await tick())[0]).toBe(9);
  s.db.run("UPDATE loop_effects SET created=? WHERE id='receipt9'", [Date.now() - 61 * 60000]);
  rows.find((r) => r.num === 9)!.ciPassedHead = head;
  expect(await tick()).toEqual([9, 12, 13, 14]);
  expect((await tick())[0]).toBe(15);
});

test("develop changes wake approved heads once in creation order across imports", async () => {
  for (const project of [ownRepo, "bookmark-save", "new-import"]) {
    const { s, rows, insert, tick } = bookmarkCodexRotation(project);
    for (const row of rows) {
      row.createdAt = new Date(Date.UTC(2026, 0, 20 - row.num)).toISOString();
      row.developOid = base;
    }
    insert(9, "approve");
    insert(11, "approve");
    insert(10, "repair");
    insert(8, "approve", base);
    expect(await tick()).toEqual([11, 9, 17, 16]);
    expect(await tick()).toEqual([15, 14, 13, 12]);
    for (const row of rows) row.developOid = "c".repeat(40);
    expect((await tick()).slice(0, 2)).toEqual([11, 9]);
    expect((await tick())[0]).not.toBe(11);
    savePRBlock(s.db, project, 11, head, { reason: "Manual", manual: true }, Date.now());
    for (const row of rows) row.developOid = "d".repeat(40);
    const next = await tick();
    expect(next[0]).toBe(9);
    expect(next).not.toContain(11);
    expect(s.db.query("SELECT * FROM loop_approvals").all()).toEqual([]);
    expect(s.pr.merged).toBeFalse();
  }
});

test("a superseded unclaimed PC review is reconsidered immediately without replaying a live offer", async () => {
  const { s, rows, tick, insert } = bookmarkCodexRotation();
  for (const row of rows) {
    row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
    row.developOid = base;
  }
  expect(await tick()).toEqual([8, 9, 10, 11]);
  const next = "c".repeat(40);
  insert(8, undefined, head, { claim: undefined, base: next });
  insert(9, undefined, base, { claim: undefined });
  insert(10, undefined, head, { claim: undefined });
  insert(11, undefined, head, { claim: undefined, failed: true });
  s.db.run("UPDATE loop_effects SET state='retry' WHERE kind='routine-review'");
  for (const row of rows) row.developOid = next;
  expect(await tick()).toEqual([10, 12, 13, 14]);
  expect((await tick())[0]).toBe(15);
  expect(s.db.query("SELECT COUNT(*) FROM loop_effects WHERE state='sent'").values()).toEqual([
    [0],
  ]);
  expect(s.db.query("SELECT * FROM loop_approvals").all()).toEqual([]);
});

test("a recorded PC offer holds the project until it finishes or yields", async () => {
  for (const mode of ["renew", "updated", "passive", "existing"]) {
    const { s, rows, tick, insert, effects, project, review } = bookmarkCodexRotation();
    for (const row of rows) {
      row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
      row.developOid = "c".repeat(40);
    }
    const group = new ProjectBatch(s.db, effects, project, "w", 1, () => true);
    if (mode === "updated") {
      group.individual(8, base);
      await group.advance(new Map([[8, base]]));
    } else if (mode === "existing") {
      group.individual(8, head);
      await group.advance(new Map([[8, head]]));
      insert(8, undefined, head, { claim: undefined, base: "c".repeat(40) });
      s.db.run("UPDATE loop_effects SET state='retry' WHERE id='receipt8'");
    } else insert(8, "approve");
    insert(9, "approve");
    insert(10, "repair");
    const visited: number[] = [];
    review.inspect = async (_repo, _board, t) => {
      visited.push(t.pr!);
      if (t.pr === 10)
        return { action: "repair", note: "regression", verified: true, revision: "repair" };
      if (
        t.pr === 8 &&
        (mode === "renew" || mode === "updated") &&
        !effects.resumableReview(project, 8, head)?.queued
      ) {
        s.db.run("INSERT INTO loop_effects VALUES(?,?,?,?,?,1,'retry',?)", [
          "fresh",
          project,
          "routine-review",
          project + "/8",
          Date.now(),
          JSON.stringify({
            pr: 8,
            sha: head,
            base: "c".repeat(40),
            provider: "codex",
            purpose: "review",
            autonomous: true,
          }),
        ]);
      }
      return { action: "hold", queued: t.pr === 8, note: "waiting" };
    };
    // An individual already selected finishes before any sibling or repair.
    const selected = mode === "updated" || mode === "existing";
    const fresh = mode === "renew";
    await tick(selected || fresh ? 1 : 3);
    expect(visited, mode).toEqual(selected || fresh ? [8] : [8, 9, 10]);
    expect(s.messages, mode).toHaveLength(mode === "passive" ? 1 : 0);
    if (fresh) {
      await tick(1);
      expect(visited).toEqual([8, 8]);
      expect(s.messages).toHaveLength(0);
    }
  }
});

test("a returning PC review must approve the current develop before the individual merge", async () => {
  const s = await independentFixture();
  const tip = (sha: string) => {
    s.pr.base.sha = sha;
    s.db.run(
      "UPDATE metrics SET data=json_set(data,'$.createdAt','2026-12-01T00:00:00Z','$.developOid',?) WHERE num=8",
      [sha],
    );
  };
  tip(base);
  await s.loops.tick();
  const old = await s.take();
  expect(old?.change.base_sha).toBe(base);
  expect(completeCodex(s.db, { ...old!, review: approval })).toBeTrue();
  tip("d".repeat(40));
  await s.loops.tick();
  const effects = new LoopEffects(s.db);
  expect(effects.resumableReview(repo, 8, head)?.base).toBe(s.pr.base.sha);
  tip("e".repeat(40));
  expect(await s.take()).toBeNull();
  await s.loops.tick();
  const fresh = await s.take();
  expect(fresh?.change.base_sha).toBe(s.pr.base.sha);
  expect(s.pr.merged).toBeFalse();
  expect(completeCodex(s.db, { ...fresh!, review: approval })).toBeTrue();
  await s.loops.tick();
  expect(s.pr.merged).toBeFalse();
  s.board.tasks.pop();
  await s.loops.tick();
  s.control.ci = true;
  await s.loops.tick();
  expect(s.pr.merged).toBeFalse();
  expect(s.loops.pendingReview(repo, 8, head)).toMatchObject({
    reason: "CI pendiente, omitido o sin verificar.",
  });
  // A passive CI hold released the individual selection. First select again,
  // then verify and merge the exact approved revision.
  s.control.ci = false;
  await s.loops.tick();
  expect(s.pr.merged).toBeFalse();
  await s.loops.tick();
  expect(s.pr.merged).toBeTrue();
  expect(s.events).toHaveLength(1);
  expect(s.events[0]).toContain("merge ");
});

test("expired PC offers return once by age even without another develop change", async () => {
  for (const project of [ownRepo, "bookmark-save", "new-import"]) {
    const { s, rows, tick, insert } = bookmarkCodexRotation(project);
    for (const row of rows) {
      row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
      row.developOid = project === "new-import" ? undefined : base;
    }
    expect(await tick()).toEqual([8, 9, 10, 11]);
    for (const n of [11, 10, 9, 8]) insert(n, undefined, head, { claim: undefined });
    s.db.run("UPDATE loop_effects SET state='retry' WHERE kind='routine-review'");
    expect(await tick()).toEqual([12, 13, 14, 15]);
    const expire = () =>
      s.db.run("UPDATE loop_effects SET created=? WHERE kind='routine-review' AND id!='receipt9'", [
        Date.now() - 300000,
      ]);
    expire();
    savePRBlock(s.db, project, 10, head, { reason: "Manual", manual: true }, Date.now());
    expect(await tick()).toEqual([8, 11, 16, 17]);
    expire();
    expect((await tick()).slice(0, 2)).toEqual([9, 12]);
    expect(s.db.query("SELECT * FROM loop_approvals").all()).toEqual([]);
    expect(s.events).toEqual([]);
  }
});

test("only a completed review without a verdict yields its individual turn without approving", async () => {
  for (const mode of ["completed", "running", "malformed", "partial", "cached-running"]) {
    const s = await independentFixture();
    s.board.tasks.pop();
    const effects = new LoopEffects(s.db);
    const batch = () => new ProjectBatch(s.db, effects, repo, s.board.workspace, 1, () => true);
    const group = batch();
    group.individual(8, head);
    await group.advance(new Map([[8, head]]));
    expect(batch().solo(8, head)).toBeTrue();
    const code_review = {
      commit_sha: mode === "malformed" ? head.slice(0, 7) : head,
      status: mode === "running" ? "running" : "completed",
      has_any_findings: null,
      has_unresolved_findings: mode === "partial" ? undefined : null,
    };
    const comment = {
      id: 1,
      user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
      body:
        "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
        JSON.stringify({ code_review }) +
        " -->",
    };
    if (mode === "cached-running")
      s.db.run("UPDATE metrics SET data=json_set(data,'$.codexReview','RUNNING') WHERE num=8");
    const client = s.cycle.client!(repo, 8, head);
    s.cycle.client = () => async (path, method, data) =>
      path === "issues/8/comments?per_page=100" ? [comment] : client(path, method, data);
    await s.boot().tick();
    expect(batch().solo(8, head), mode).toBe(mode !== "completed");
    expect(s.pr.merged).toBeFalse();
    expect(s.events).toEqual([]);
    expect(await s.take()).toBeNull();
  }
});

test("a finished GitHub review stops protecting an unclaimed PC offer from expiry", async () => {
  const s = await independentFixture();
  s.board.tasks.pop();
  const effects = new LoopEffects(s.db);
  const boot = (now = Date.now()) =>
    new ProjectBatch(
      s.db,
      effects,
      repo,
      s.board.workspace,
      1,
      () => true,
      undefined,
      undefined,
      now,
    );
  const client = s.cycle.client!(repo, 8, head);
  let running = true;
  s.cycle.client = () => async (path, method, data) => {
    if (path !== "issues/8/comments?per_page=100") return client(path, method, data);
    const code_review = {
      commit_sha: head,
      status: running ? "running" : "completed",
      has_any_findings: false,
      has_unresolved_findings: false,
    };
    return [
      {
        id: 1,
        user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
        body:
          "<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 " +
          JSON.stringify({ code_review }) +
          " -->",
      },
    ];
  };
  const afterLimit = () => {
    const batch = boot(Date.now() + 46 * 60000);
    batch.refreshTurn(
      new Map([
        [8, head],
        [9, head],
      ]),
      new Set(),
    );
    return batch.mustWait(9);
  };
  await s.boot().tick();
  expect(afterLimit()).toBeTrue();
  running = false;
  await s.boot().tick();
  expect(effects.codexState(repo, 8, head)).toBe("codex-queued");
  expect(afterLimit()).toBeFalse();
});

test("a project finishes one PR before reviewing the next across new commits and manual holds", async () => {
  for (const project of [ownRepo, "bookmark-save", "new-import"]) {
    const s = bookmarkCodexRotation(project, 1);
    for (const row of s.rows) row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
    const visited: number[] = [];
    let state: object = { pending: true };
    s.review.inspect = async (_repo, _board, t) => {
      visited.push(t.pr!);
      return { action: "hold", note: "Reviewing", ...(t.pr === 9 ? {} : state) };
    };
    const pass = async (expected: number[]) => {
      visited.length = 0;
      await s.tick(expected.length);
      expect(visited, project).toEqual(expected);
    };
    await pass([8]);
    // A sync changes the head. The PR keeps its turn.
    s.rows.find((r) => r.num === 8)!.sha = "9".repeat(40);
    state = { retainTurn: true };
    await pass([8]);
    expect(s.s.board.tasks.find((t) => t.pr === 10)?.progress).toContain("#8");
    // Merged. The next one has nothing to do, so the one after it takes the turn.
    s.rows.find((r) => r.num === 8)!.state = "MERGED";
    s.s.board.tasks = s.s.board.tasks.filter((t) => t.pr !== 8);
    await pass([9, 10]);
    await pass([10]);
    // A manual hold or 45 minutes without progress releases the project.
    savePRBlock(s.s.db, project, 10, head, { reason: "Manual", manual: true }, Date.now());
    await pass([11]);
    s.s.db.run("UPDATE project_batch_state SET data=json_set(data,'$.turn[0].since',?)", [
      Date.now() - 46 * 60000,
    ]);
    await pass([12]);
  }
});

test("an outdated protected PR asks for a sync before spending a review", async () => {
  for (const mode of ["stale", "current", "finding", "other project"]) {
    const s = reviewFixture();
    const review = new LoopReview(s.db, new LoopEffects(s.db), s.cycle);
    const row = JSON.parse(
      s.db.query<{ data: string }, []>("SELECT data FROM metrics WHERE num=8").get()!.data,
    );
    if (mode === "finding") row.codexReview = "FINDINGS";
    const client = s.cycle.client!;
    const old = "c".repeat(40);
    s.cycle.client = (r, n, h) => async (path, method, data) => {
      if (path === "compare/" + old + "..." + base + "?per_page=1")
        return {
          base_commit: { sha: old },
          merge_base_commit: { sha: old },
          status: "ahead",
          behind_by: 0,
          ahead_by: 1,
          files: [],
        };
      const value = await client(r, n, h)(path, method, data);
      return path === "pulls/8" && mode !== "current"
        ? { ...value, base: { ...value.base, sha: old } }
        : value;
    };
    const result = await review.inspect(
      repo,
      s.board,
      s.task,
      row,
      false,
      () => true,
      async () => true,
      {
        claimRefresh: () => true,
        access: {
          protectedPR: mode !== "other project",
          externalWriter: false,
          handoff: true,
          combine: false,
          synchronize: false,
        },
      },
    );
    expect(result.synchronize, mode).toBe(mode === "stale" ? true : undefined);
    if (mode === "stale") {
      expect(result).toMatchObject({ action: "hold", retainTurn: true });
      expect(s.body()).toBeUndefined();
    } else expect(s.body(), mode).toBeDefined();
  }
});

test("an expired individual selection gives the next PR a turn before renewing", async () => {
  const { s, project, effects, rows, tick, review } = bookmarkCodexRotation("bookmark-save", 1);
  for (const row of rows) row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
  const group = new ProjectBatch(
    s.db,
    effects,
    project,
    "w",
    1,
    () => true,
    undefined,
    undefined,
    Date.now() - 46 * 60000,
  );
  group.individual(8, head);
  await group.advance(new Map([[8, head]]));
  const seen: number[] = [];
  review.inspect = async (_r, _b, t) => {
    seen.push(t.pr!);
    return { action: "hold", note: "Waiting", retainTurn: true };
  };
  await tick(1);
  expect(seen).toEqual([9]);
});

test("PC pickup respects an individual selection made after a different PR was offered", async () => {
  const s = await independentFixture(1);
  s.board.tasks.pop();
  await s.loops.tick();
  expect(s.loops.pendingReview(repo, 8, head)).toBe("codex-queued");
  // A second source wins selection before the PC comes online.
  const group = new ProjectBatch(s.db, new LoopEffects(s.db), repo, "w", 2, () => true);
  const otherHead = "f".repeat(40);
  // The first offer is still visible to the PC after its project turn ends.
  group.leaveTurn(8);
  group.individual(9, otherHead);
  await group.advance(
    new Map([
      [8, head],
      [9, otherHead],
    ]),
  );
  expect(group.mustWait(8)).toBeTrue();
  expect((await s.take())?.change.pr).toBeUndefined();
});

test("a recheck waits for the selected PR to finish CI and merge before starting", async () => {
  const s = parallelFixture(2);
  registeredProject(s.db, repo);
  const group = new ProjectBatch(s.db, new LoopEffects(s.db), repo, "w", 1, () => true);
  group.individual(8, head);
  await group.advance(
    new Map([
      [8, head],
      [9, head],
    ]),
  );
  savePRBlock(
    s.db,
    repo,
    8,
    head,
    { reason: "Waiting", retryAt: Date.now() + 60000, manual: false, retainTurn: true },
    Date.now(),
  );
  const cycle = new LoopCycle(s.db, { ...s.cycle, batchSize: () => 1 });
  const rows = new Metrics(s.db).rowsForRepos([repo]);
  const tick = () =>
    cycle.advance({
      repo,
      rows,
      board: s.board,
      tasks: s.board.tasks,
      history: [],
      claimReview: () => true,
      current: () => true,
    });
  cycle.recheck(repo, 9, head);
  await tick();
  expect(s.fired).toEqual([]);
  rows.find((row) => row.num === 8)!.state = "MERGED";
  s.board.tasks = s.board.tasks.filter((task) => task.pr !== 8);
  await tick();
  expect(s.fired).toEqual([9]);
});

for (const mode of ["direct", "background", "diverged", "truncated"] as const) {
  test("an outdated protected PR defers Loop review before sync in mode " + mode, async () => {
    const s =
      mode === "background"
        ? await independentFixture()
        : mode === "direct"
          ? fixture()
          : reviewFixture();
    const review = new LoopReview(s.db, new LoopEffects(s.db), s.cycle);
    const row = new Metrics(s.db).rowsForRepos([repo]).find((r) => r.num === 8)!;
    const previous = s.cycle.client!;
    const fork = "c".repeat(40);
    s.cycle.client =
      (...args) =>
      async (path, method, data) => {
        if (mode === "truncated" && path === "compare/" + fork + "..." + base + "?per_page=1")
          throw Error("Concurrent comparison truncated");
        if (path === "compare/" + fork + "..." + base + "?per_page=1")
          return {
            base_commit: { sha: fork },
            merge_base_commit: { sha: fork },
            status: "ahead",
            behind_by: 0,
            ahead_by: 1,
            files: [
              {
                filename: "other.ts",
                status: "modified",
                patch: "@@ -1 +1 @@\n-x\n+y",
                additions: 1,
                deletions: 1,
              },
            ],
          };
        const value = await previous(...args)(path, method, data);
        if (path === "compare/" + base + "..." + head + "?per_page=1")
          return {
            ...value,
            merge_base_commit: { sha: fork },
            status: "diverged",
            behind_by: 1,
            ahead_by: 1,
          };
        if (path === "pulls/8" && mode !== "diverged")
          return { ...value, base: { ...value.base, sha: fork } };
        return value;
      };
    const result = await review.inspect(
      repo,
      s.board,
      s.task,
      row,
      false,
      () => true,
      async () => true,
      {
        reviewOnly: mode === "background",
        claimRefresh: () => true,
        access: {
          protectedPR: true,
          externalWriter: false,
          handoff: true,
          combine: false,
          synchronize: false,
        },
      },
    );
    expect(s.events).toEqual([]);
    expect(result.queued).not.toBeTrue();
    if (mode !== "background") expect(result.synchronize).toBeTrue();
  });
}

test("the first reviewer sees a selection that survives a worker restart", async () => {
  const s = parallelFixture(2);
  registeredProject(s.db, repo);
  const effects = new LoopEffects(s.db);
  const reload = () => new ProjectBatch(s.db, effects, repo, "w", 1, () => true);
  const dispatch = s.cycle.request!;
  const beforeReview: number[][] = [];
  const cycle = new LoopCycle(s.db, {
    ...s.cycle,
    batchSize: () => 1,
    request: (async (...args: Parameters<typeof fetch>) => {
      beforeReview.push(reload().turnPRs);
      return dispatch(...args);
    }) as typeof fetch,
  });
  await cycle.advance({
    repo,
    rows: new Metrics(s.db).rowsForRepos([repo]),
    board: s.board,
    tasks: s.board.tasks,
    history: [],
    claimReview: () => true,
    current: () => true,
  });
  expect(s.fired).toEqual([8]);
  expect(reload().turnPRs).toEqual([8]);
  expect(beforeReview).toEqual([[8]]);
});

test("two PRs changing the same file cannot both receive a PC offer in one turn", async () => {
  const s = parallelFixture(2);
  registeredProject(s.db, repo);
  const settings = new ReviewControls(s.db).read();
  settings.projects = { [repo]: { ci: "auto", reviewer: "codex" } };
  s.db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(settings)]);
  const otherHead = "f".repeat(40);
  const rows = new Metrics(s.db).rowsForRepos([repo]);
  rows.find((r) => r.num === 9)!.sha = otherHead;
  const original = s.cycle.client!;
  const cycle = new LoopCycle(s.db, {
    ...s.cycle,
    batchSize: () => 2,
    client: (r, n, h) => async (path, method, data) => {
      const value = await original(r, n, h)(path, method, data);
      if (path === "pulls/9")
        return { ...value, head: { ...value.head, sha: otherHead, ref: "stitch/second" } };
      return value;
    },
  });
  expect(s.files.map((f) => f.filename)).toEqual(["src/calc.ts"]);
  await cycle.advance({
    repo,
    rows,
    board: s.board,
    tasks: s.board.tasks,
    history: [],
    claimReview: () => true,
    current: () => true,
  });
  const effects = new LoopEffects(s.db);
  expect(effects.codexState(repo, 8, head)).toBe("codex-queued");
  expect(effects.codexState(repo, 9, otherHead)).toBeUndefined();
});

test("an unconfirmed protected merge keeps the project when a sibling check arrives", async () => {
  const { s, project, effects, rows } = bookmarkCodexRotation(ownRepo, 1);
  const group = new ProjectBatch(s.db, effects, project, "w", 1, () => true);
  group.individual(8, head);
  await group.advance(
    new Map([
      [8, head],
      [9, head],
    ]),
  );
  expect(group.mustWait(9)).toBeTrue();
  savePRBlock(
    s.db,
    project,
    8,
    head,
    { reason: "Awaiting merge confirmation", manual: true, retainTurn: true },
    Date.now(),
  );
  const target = { repo: project, pr: 9, head, base, branch: "stitch/test" };
  requestChecks(s.db, target, {
    run: 44,
    job: 89,
    original: { run: 43, attempt: 1, checkIds: [88] },
  });
  expect(confirmChecks(s.db, pendingChecks(s.db, [project])[0].id)).toBeTrue();
  const seen: number[] = [];
  const poll = async () => {
    const cycle = new LoopCycle(s.db, { ...s.cycle, writer: undefined, batchSize: () => 1 });

    const reviews = (cycle as unknown as { review: LoopReview }).review;
    reviews.inspect = async (_repo, _board, task) => {
      seen.push(task.pr!);
      return { action: "hold", note: "Pending", retainTurn: true };
    };
    await cycle.advance({
      repo: project,
      rows,
      board: s.board,
      tasks: s.board.tasks,
      history: [],
      claimReview: () => true,
      current: () => true,
    });
  };
  await poll();
  expect(seen).not.toContain(9);
  const block = () => prBlocks(s.db, project).get("8:" + head);
  const deadline = block()?.retainUntil;
  expect(deadline).toBeGreaterThan(Date.now());
  const realNow = Date.now;
  try {
    Date.now = () => deadline!;
    seen.length = 0;
    await poll();
    expect(seen).toEqual([9]);
    expect(block()?.manual).toBeTrue();
    expect(batchState(s.db, project, "w")?.separate ?? []).toEqual([]);
  } finally {
    Date.now = realNow;
  }
});

test("a second project merges while the first waits for CI, then its next review sees the merged base", async () => {
  const s = fixture();
  const events: string[] = [];
  s.control.ci = true;
  function project(name: string, first: number, waiting: boolean) {
    registeredProject(s.db, name, name, false);
    let tip = base,
      pending = waiting;
    const merged = new Set<number>();
    const tasks = [first, first + 1].map((pr) => ({ ...s.task, id: name + pr, pr }));
    const github =
      (num: number, sha: string): API =>
      async (path, method, data) => {
        const branch = "stitch/pr-" + num;
        const origin = { full_name: "franprince/" + name };
        if (path === "pulls/" + num) {
          return {
            ...s.pr,
            number: num,
            head: { sha, ref: branch, repo: origin },
            base: { ref: "develop", sha: tip },
          };
        }
        if (path === "branches/develop") return { commit: { sha: tip } };
        if (path.startsWith("compare/"))
          return { base_commit: { sha: tip }, merge_base_commit: { sha: tip }, files: s.files };
        if (path.startsWith("actions/runs?")) {
          events.push("CI " + num + " " + (pending ? "pending" : "complete"));
          return {
            total_count: 1,
            workflow_runs: [
              {
                id: 12,
                path: ".github/workflows/verify.yml",
                event: "pull_request",
                head_sha: sha,
                head_branch: branch,
                head_repository: origin,
                status: pending ? "in_progress" : "completed",
                conclusion: pending ? null : "success",
                pull_requests: [{ number: num, base: { ref: "develop", sha: tip }, head: { sha } }],
              },
            ],
          };
        }
        if (path.includes("/jobs?"))
          return {
            total_count: 1,
            jobs: [
              {
                name: "Verify",
                head_sha: sha,
                run_id: 12,
                status: "completed",
                conclusion: "success",
              },
            ],
          };
        if (method === "PUT" && path === "pulls/" + num + "/merge") {
          events.push("merge " + num);
          merged.add(num);
          tip = "f".repeat(40);
          return { merged: true, sha: tip };
        }
        return s.api(path.replace("pulls/" + num + "/", "pulls/8/"), method, data);
      };
    const tick = async () => {
      const currentTasks = tasks.filter((t) => !merged.has(t.pr));
      const board = { ...s.board, workspace: name, tasks: currentTasks };
      const row = new Metrics(s.db).rowsForRepos([repo])[0];
      const rows = currentTasks.map((t) => ({
        ...row,
        repo: name,
        num: t.pr,
        sha: t.pr.toString(16).padStart(40, "0"),
      }));
      const cycle = new LoopCycle(s.db, {
        ...s.cycle,
        batchSize: () => 1,
        client: (_r, n, h) => github(n, h),
        google: { ...s.google, readTask: async (_r, _b, id) => tasks.find((t) => t.id === id)! },
        request: (async (...args: Parameters<typeof fetch>) => {
          const choice = new ProjectBatch(s.db, new LoopEffects(s.db), name, name, 1, () => true)
            .turnPRs;
          events.push("review " + choice.join(",") + " " + tip[0]);
          return s.cycle.request!(...args);
        }) as typeof fetch,
      });
      await cycle.advance({
        repo: name,
        rows,
        board,
        tasks: board.tasks,
        history: [],
        current: () => true,
        claimReview: () => true,
      });
    };
    return {
      tick,
      pass: () => {
        pending = false;
      },
    };
  }
  const a = project(repo, 8, true),
    b = project("second-app", 3, false);
  await a.tick();
  await a.tick();
  expect(events).toEqual(["review 8 b", "CI 8 pending"]);
  // Restart with a running check older than the idle selection limit.
  const started = Date.now() - 46 * 60000;
  s.db.run(
    "UPDATE project_batch_state SET data=json_set(data,'$.turn[0].since',?,'$.since',?) WHERE repo=?",
    [started, started, repo],
  );
  await b.tick();
  await b.tick();
  expect(events.slice(2)).toEqual(["review 3 b", "CI 3 complete", "merge 3"]);
  a.pass();
  await a.tick();
  await a.tick();
  expect(events.slice(5)).toEqual(["CI 8 complete", "merge 8", "review 9 f"]);
});

test("a reply dispatched before selection can be collected without starting a review or moving the turn", async () => {
  const s = parallelFixture(2);
  await s.loops.tick();
  expect(s.fired).toEqual([8]);
  registeredProject(s.db, repo);
  const effects = new LoopEffects(s.db);
  const group = () => new ProjectBatch(s.db, effects, repo, "w", 1, () => true);
  const selected = group();
  selected.individual(9, head);
  await selected.advance(new Map([[9, head]]));
  s.replies.set(
    8,
    JSON.stringify({ verdict: "repair", path: "src/calc.ts", reason: "Corregí el cálculo." }),
  );
  const next = new LoopCycle(s.db, s.cycle);
  await next.advance({
    repo,
    board: s.board,
    tasks: s.board.tasks,
    rows: new Metrics(s.db).rowsForRepos([repo]),
    current: () => true,
    history: [],
    claimReview: () => true,
  });
  expect(next.owner(repo)).toBeUndefined();
  expect(group().turnPRs).toEqual([9]);
  expect(s.fired).toEqual([8]);
  expect(s.messages).toEqual([]);
  expect(next.admitted(s.board, repo, 8, head)).toBeFalse();
});

test("PR435 one direct review slot allows the oldest compatible PR to advance", async () => {
  const s = parallelFixture(2);
  registeredProject(s.db, repo, "w", false);
  const rows = new Metrics(s.db).rowsForRepos([repo]);
  rows.find((r) => r.num === 9)!.sha = "c".repeat(40);
  const original = s.cycle.client!;
  const cycle = new LoopCycle(s.db, {
    ...s.cycle,
    env: { OPENAI_API_KEY: "test" },
    batchSize: () => 2,
    request: fixture().cycle.request,
    client: (r, n, h) => async (path, method, data) => {
      const val = await original(r, n, h)(path, method, data);
      if (path === "pulls/" + n)
        return { ...val, head: { ...val.head, sha: h, ref: "stitch/" + n } };
      if (path.includes("files?")) return [{ ...val[0], filename: "src/" + n + ".ts" }];
      if (path.startsWith("compare/"))
        return { ...val, files: [{ ...val.files[0], filename: "src/" + n + ".ts" }] };
      return val;
    },
  });
  expect(cycle.usesQueue(repo)).toBeFalse();
  s.loops.budget.setLimit(40);
  const realNow = Date.now,
    start = realNow();
  try {
    for (let round = 0; round < 4; round++) {
      Date.now = () => start + round * 2 * 60_000;
      let approved = 0;
      await cycle.advance({
        repo,
        rows,
        board: s.board,
        tasks: s.board.tasks,
        history: [],
        claimReview: () => ++approved <= 1,
        current: () => true,
      });
    }
    expect(cycle.admitted(s.board, repo, 8, head, base)).toBeTrue();
  } finally {
    Date.now = realNow;
  }
});

test("all worker roles prioritize CI plus approval, CI alone, then approval and age", async () => {
  for (const [role, project] of [
    ["maintainer", ownRepo],
    ["projects", "spoty-stats"],
    ["combined", "new-import"],
  ] as const) {
    const { s, rows, insert, tick } = bookmarkCodexRotation(project);
    bindRole(s.db, role, [project]);
    for (const row of rows) {
      row.createdAt = new Date(Date.UTC(2026, 0, row.num)).toISOString();
      row.developOid = base;
      if ([13, 15, 16].includes(row.num)) row.ciPassedHead = row.sha;
    }
    insert(17, "approve");
    insert(16, "approve");
    expect(await tick()).toEqual([16, 13, 15, 17]);
    expect(await tick()).toEqual([8, 9, 10, 11]);
    rows.find((r) => r.num === 17)!.ciPassedHead = head;
    expect((await tick())[0]).toBe(17);
    expect((await tick())[0]).not.toBe(17);
  }
});

test("only current evidence raises a PR above other approvals", async () => {
  const { rows, insert, tick } = bookmarkCodexRotation();
  for (const row of rows) {
    row.createdAt = "2026-12-15T00:00:00Z";
    row.developOid = base;
    if (row.num === 8) row.ciPassedHead = "b".repeat(40);
    if (row.num === 9) {
      row.ciPassedHead = head;
      row.baseSha = "c".repeat(40);
    }
    if (row.num === 11) row.codexReview = "COMMENTED";
    if (row.num === 15) row.codexReview = "CLEAN";
  }
  insert(10, "approve", head, { base: "d".repeat(40) });
  insert(12, "approve", "e".repeat(40));
  insert(13, "approve", head, { failed: true });
  insert(14, "approve", head, { provider: "claude", failed: true });
  insert(17, "approve");
  expect(await tick()).toEqual([15, 17, 8, 9]);
});

function selectionRotation(project = "bookmark-save", size = 4) {
  const fixture = bookmarkCodexRotation(project, size, (n) => "src/" + n + ".ts");
  for (const row of fixture.rows) {
    row.createdAt = "2026-12-15T00:00:00Z";
    row.developOid = base;
    row.sha = row.num.toString(16).padStart(40, "0");
  }
  const row = (n: number) => fixture.rows.find((r) => r.num === n)!;
  const visited: number[] = [];
  const retain = () => {
    fixture.review.inspect = async (_r, _b, t) => {
      visited.push(t.pr!);
      return { action: "hold", note: "checking", retainTurn: true };
    };
  };
  const greenDuringTurn = async (count: number) => {
    row(8).ciPassedHead = row(8).sha;
    visited.length = 0;
    await fixture.tick(count);
    return visited;
  };
  return { ...fixture, row, retain, visited, greenDuringTurn };
}

test("skipped checks cannot displace approved work on either worker", async () => {
  for (const [role, project] of [
    ["projects", "spoty-stats"],
    ["maintainer", ownRepo],
  ] as const) {
    for (const conclusion of ["SKIPPED", "SUCCESS"]) {
      const { s, row, insert, retain, tick, visited } = selectionRotation(project);
      bindRole(s.db, role, [project]);
      insert(8, "approve", row(8).sha);
      // A previously stored aggregate-only success must not outrank the approval.
      Object.assign(row(15), { ciHead: row(15).sha });
      const candidate = row(16);
      const nodes =
        role === "projects"
          ? [
              checkRun("verify", conclusion, "deployment-persistence.yml"),
              checkRun("Stitch verify", "SUCCESS", "stitch-ci.yml"),
            ]
          : [
              checkRun("Verify", conclusion),
              checkRun("Build and smoke test container", "SUCCESS", "container-release.yml"),
            ];
      const metrics = new Metrics(s.db, {});
      const pull = {
        updatedAt: "2026-12-15T00:00:00Z",
        isDraft: false,
        isCrossRepository: false,
        number: 16,
        headRefOid: candidate.sha,
        baseRefOid: base,
        baseRefName: "develop",
        headRefName: "stitch/task-16",
        state: "OPEN",
        title: "Change",
        additions: 1,
        deletions: 0,
        files: { totalCount: 1, nodes: [{ path: "src/16.ts", changeType: "MODIFIED" }] },
        labels: { nodes: [] },
        reviews: { totalCount: 0, nodes: [] },
        commits: commitsWithRollup(candidate.sha, rollup("SUCCESS", nodes)),
      };
      await metrics.sync(project, (async () =>
        Response.json({
          data: {
            repository: { pullRequests: { nodes: [pull], pageInfo: { hasNextPage: false } } },
          },
        })) as unknown as typeof fetch);
      candidate.ciPassedHead = metrics.pullRows(project, 16)[0].ciPassedHead;
      expect(candidate.ciPassedHead).toBe(conclusion === "SUCCESS" ? candidate.sha : undefined);
      retain();
      await tick(1);
      expect(visited).toEqual([conclusion === "SUCCESS" ? 16 : 8]);
    }
  }
});

test("Claude approvals rank the same way for individual turns and compatible batches", async () => {
  for (const [role, project, expected] of [
    ["maintainer", ownRepo, [16]],
    ["projects", "bookmark-save", [16, 17]],
  ] as const) {
    const { s, row, tick, insert, retain, visited } = selectionRotation(project);
    bindRole(s.db, role, [project]);
    for (const n of [14, 15, 16, 17])
      insert(n, "approve", row(n).sha, {
        provider: undefined,
        purpose: undefined,
        claim: undefined,
        session: "cse_verified",
        id: "id-" + n,
        base: n === 14 ? undefined : n === 15 ? "d".repeat(40) : base,
      });
    retain();
    await tick(expected.length);
    expect(visited).toEqual([...expected]);
  }
});

test("a ready selection uses compatible peers at the same stage without collecting new work", async () => {
  for (const expected of [[16], [16, 17]]) {
    const { s, project, row, tick, insert, retain, visited, greenDuringTurn } = selectionRotation();
    for (const n of expected) insert(n, "approve", row(n).sha);
    retain();
    await tick(expected.length);
    expect(visited).toEqual(expected);
    expect(batchState(s.db, project, "w")?.turn?.map((m) => m.pr)).toEqual(expected);
    expect(await greenDuringTurn(expected.length)).toEqual(expected);
  }
});

test("fresh confirmations match both revisions and a green PR can end an uncommitted collection", async () => {
  const { s, project, row, tick, retain, visited } = selectionRotation();
  const first = s.board.tasks.find((t) => t.pr === 8)!;
  const tasks = s.board.tasks;
  s.board.tasks = [first];
  expect(await tick(1)).toEqual([]);
  expect(batchState(s.db, project, "w")?.waiting?.member.pr).toBe(8);
  s.board.tasks = tasks;
  const target = {
    repo: project,
    pr: 9,
    head: row(9).sha,
    base: "d".repeat(40),
    branch: "stitch/task-9",
  };
  requestChecks(s.db, target, {
    run: 42,
    job: 122,
    original: { run: 41, attempt: 1, checkIds: [121] },
  });
  expect(confirmChecks(s.db, pendingChecks(s.db, [project])[0].id)).toBeTrue();
  row(16).ciPassedHead = row(16).sha;
  retain();
  await tick(1);
  expect(visited).toEqual([16]);
  expect(batchState(s.db, project, "w")?.turn?.map((m) => m.pr)).toEqual([16]);
});

test("a passive green PR preserves the original collection deadline", async () => {
  const { s, project, row, tick } = selectionRotation();
  const tasks = s.board.tasks;
  const realNow = Date.now;
  const start = realNow();
  try {
    Date.now = () => start;
    s.board.tasks = tasks.filter((t) => t.pr === 8);
    expect(await tick(1)).toEqual([]);
    Date.now = () => start + 240000;
    s.board.tasks = tasks.filter((t) => t.pr === 8 || t.pr === 16);
    row(16).ciPassedHead = row(16).sha;
    expect(await tick(2)).toEqual([16]);
    expect(batchState(s.db, project, "w")?.waiting?.since).toBe(start);
    Date.now = () => start + 300000;
    s.board.tasks = tasks.filter((t) => t.pr === 8);
    expect(await tick(1)).toEqual([8]);
  } finally {
    Date.now = realNow;
  }
});

test("a late approval against another base cannot wake an inspected green PR", async () => {
  for (const stillGreen of [true, false]) {
    const { s, rows, insert, tick } = bookmarkCodexRotation();
    for (const r of rows) {
      r.developOid = base;
      r.createdAt = new Date(Date.UTC(2026, 0, 18 - r.num)).toISOString();
    }
    const row = rows.find((r) => r.num === 17)!;
    row.ciPassedHead = head;
    expect(await tick()).toEqual([17, 16, 15, 14]);
    if (!stillGreen) row.ciPassedHead = undefined;
    insert(17, "approve", head, { base: "d".repeat(40) });
    s.db.run("UPDATE loop_effects SET created=? WHERE id='receipt17'", [Date.now() + 1]);
    expect(await tick()).toEqual([13, 12, 11, 10]);
  }
});

test("losing green outside the inspection budget allows one visit on recovery", async () => {
  const { rows, tick } = bookmarkCodexRotation();
  for (const r of rows) r.createdAt = "2026-12-15T00:00:00Z";
  const row = rows.find((r) => r.num === 17)!;
  row.ciPassedHead = head;
  expect(await tick()).toEqual([17, 8, 9, 10]);
  row.ciPassedHead = undefined;
  expect(await tick()).toEqual([11, 12, 13, 14]);
  row.ciPassedHead = head;
  expect((await tick())[0]).toBe(17);
  expect((await tick())[0]).not.toBe(17);
});

test("renewing a PC offer cannot restore its expiry priority on the same tip", async () => {
  for (const green of [true, false]) {
    const { s, rows, tick, insert } = bookmarkCodexRotation();
    for (const r of rows) {
      r.createdAt = "2026-12-15T00:00:00Z";
      r.developOid = base;
      if (green && r.num === 17) r.ciPassedHead = head;
    }
    insert(17, undefined, head, { claim: undefined });
    const offer = (age: number) =>
      s.db.run("UPDATE loop_effects SET state='retry', created=? WHERE id='receipt17'", [
        Date.now() - age,
      ]);
    offer(310000);
    expect(await tick()).toEqual([17, 8, 9, 10]);
    offer(1000);
    expect(await tick()).toEqual([11, 12, 13, 14]);
    // Equal visit timestamps can put #17 on either side of the window.
    if (!(await tick()).includes(17)) expect(await tick()).toContain(17);
    offer(310000);
    expect((await tick())[0]).not.toBe(17);
    for (const r of rows) r.developOid = "c".repeat(40);
    expect((await tick())[0]).toBe(17);
  }
});

test("undated approvals respect known bases and only join matching peers", async () => {
  const { rows, insert, row, tick, retain, visited } = selectionRotation();
  for (const r of rows) {
    r.createdAt = undefined;
    r.developOid = undefined;
    r.baseSha = base;
  }
  insert(15, "approve", row(15).sha, { base: "d".repeat(40) });
  insert(16, "approve", row(16).sha);
  insert(17, "approve", row(17).sha);
  retain();
  await tick(2);
  expect(visited).toEqual([16, 17]);
});

test("a preserved collection cannot block individual CI for the selected PR", async () => {
  const { s, project, row, tick, review } = selectionRotation();
  const tasks = s.board.tasks;
  s.board.tasks = tasks.filter((t) => t.pr === 8);
  expect(await tick(1)).toEqual([]);
  const original = batchState(s.db, project, "w")?.waiting;
  expect(original?.member.pr).toBe(8);
  s.board.tasks = tasks;
  row(16).ciPassedHead = row(16).sha;
  review.inspect = async (
    _repo,
    _board,
    _task,
    current,
    _block,
    _current,
    _verified,
    { group },
  ) => {
    group!.individual(current!.num, current!.sha);
    return { action: "hold", note: "checking" };
  };
  await tick(1);
  const state = batchState(s.db, project, "w");
  expect(state?.separate?.[0]?.pr).toBe(16);
  expect(state?.waiting).toEqual(original);
});

test("green PRs waiting for remote review results rotate after the ref check", async () => {
  const { rows, insert, tick, review } = bookmarkCodexRotation();
  const checked: number[] = [];
  review.reviews.ready = async (row) => {
    checked.push(row.num);
    return false;
  };
  for (const row of rows) {
    row.createdAt = "2026-12-15T00:00:00Z";
    if (row.num < 14) continue;
    row.ciPassedHead = head;
    insert(row.num, undefined, head, {
      provider: "claude",
      claim: undefined,
      id: "job-" + row.num,
    });
  }
  expect(await tick()).toEqual([]);
  expect(checked).toEqual([14, 15, 16, 17]);
  expect(await tick()).toEqual([8, 9, 10, 11]);
});

test("both split workers keep the same individual turn when another PR turns green", async () => {
  for (const [role, project] of [
    ["maintainer", ownRepo],
    ["projects", "spoty-stats"],
  ] as const) {
    const { s, row, tick, insert, retain, visited, greenDuringTurn } = selectionRotation(
      project,
      1,
    );
    bindRole(s.db, role, [project]);
    insert(16, "approve", row(16).sha);
    insert(17, "approve", row(17).sha);
    retain();
    await tick(1);
    expect(visited, role).toEqual([16]);
    expect(await greenDuringTurn(1), role).toEqual([16]);
    expect(
      batchState(s.db, project, "w")?.turn?.map((m) => m.pr),
      role,
    ).toEqual([16]);
  }
});

test("undated approvals break ties by PR number before the pre-sync limit", async () => {
  const { s, insert, tick } = bookmarkCodexRotation();
  for (const pr of [17, 16, 8]) insert(pr, "approve");
  s.db.run("UPDATE loop_effects SET created=created-1000 WHERE id='receipt17'");
  s.db.run("UPDATE loop_effects SET created=created-500 WHERE id='receipt16'");
  expect((await tick()).slice(0, 2)).toEqual([8, 16]);
  expect((await tick())[0]).toBe(17);
});

test("recentReviews scopes to active PRs, deduplicates input, respects shadowing and includePCResults", () => {
  const db = new Database(":memory:");
  try {
    const effects = new LoopEffects(db);
    const now = Date.now();
    const hour = 3_600_000;
    const insert = (
      id: string,
      pr: number,
      created: number,
      state: string,
      result: Record<string, unknown>,
    ) => {
      db.run(
        "INSERT INTO loop_effects(id,repo,kind,subject,created,attempts,state,result) VALUES(?,?,?,?,?,1,?,?)",
        [id, repo, "routine-review", `${repo}/${pr}`, created, state, JSON.stringify(result)],
      );
    };

    // PR 1: recent Claude pending review
    insert("r1", 1, now - 60_000, "sent", {
      pr: 1,
      sha: head,
      base,
      provider: "claude",
      id: "claude-1",
    });
    // PR 2: older (>1h) approved Codex review
    insert("r2", 2, now - 2 * hour, "sent", {
      pr: 2,
      sha: head,
      base,
      provider: "codex",
      purpose: "review",
      autonomous: true,
      claim: "c".repeat(32),
      vote: { verdict: "approve" },
    });
    // PR 3: recent Codex repair review
    insert("r3", 3, now - 30_000, "sent", {
      pr: 3,
      sha: head,
      base,
      provider: "codex",
      purpose: "review",
      autonomous: true,
      claim: "c".repeat(32),
      vote: { verdict: "repair" },
    });
    // PR 4: older sent approval shadowed by a newer retry row
    insert("r4-sent", 4, now - 90_000, "sent", {
      pr: 4,
      sha: head,
      base,
      provider: "codex",
      purpose: "review",
      autonomous: true,
      claim: "c".repeat(32),
      vote: { verdict: "approve" },
    });
    insert("r4-retry", 4, now - 20_000, "retry", {
      pr: 4,
      sha: head,
      base,
      provider: "codex",
      purpose: "review",
      autonomous: true,
    });
    // PR 5: older sent Claude review shadowed by a newer unknown row
    insert("r5-sent", 5, now - 80_000, "sent", {
      pr: 5,
      sha: head,
      base,
      provider: "claude",
      id: "claude-5",
    });
    insert("r5-unknown", 5, now - 10_000, "unknown", {
      pr: 5,
      sha: head,
      base,
      provider: "claude",
    });
    // PR 6: historical approved review not in active PR list
    insert("r6", 6, now - 3 * hour, "sent", {
      pr: 6,
      sha: head,
      base,
      provider: "codex",
      purpose: "review",
      autonomous: true,
      claim: "c".repeat(32),
      vote: { verdict: "approve" },
    });
    // PR 7: recent failed Codex review (must be excluded even with includePCResults=true)
    insert("r7", 7, now - 15_000, "sent", {
      pr: 7,
      sha: head,
      base,
      provider: "codex",
      purpose: "review",
      autonomous: true,
      claim: "c".repeat(32),
      failed: true,
      vote: { verdict: "approve" },
    });
    // PR 8: older (>1h) approved Claude review
    insert("r8", 8, now - 2 * hour - 1000, "sent", {
      pr: 8,
      sha: head,
      base,
      provider: "claude",
      vote: { verdict: "approve" },
    });

    // Empty PR list returns [] without querying SQLite.
    let queries = 0;
    const origQuery = db.query.bind(db);
    db.query = ((...args: Parameters<typeof db.query>) => {
      queries++;
      return origQuery(...args);
    }) as typeof db.query;
    expect(effects.recentReviews(repo, true, [])).toEqual([]);
    expect(effects.recentReviews(repo, false, new Set())).toEqual([]);
    expect(queries).toBe(0);
    db.query = origQuery;

    // Scoped with includePCResults=true deduplicates PRs, includes older approvals and recent PC repairs,
    // respects retry/unknown shadowing, and omits non-active PR 6 and failed PR 7.
    const withPC = effects.recentReviews(repo, true, [1, 2, 2, 3, 4, 5, 7, 8, 1]);
    expect(withPC.map((r) => r.pr)).toEqual([8, 2, 1, 3]);
    expect(withPC.find((r) => r.pr === 1)?.pending).toBe(1);
    expect(withPC.find((r) => r.pr === 2)?.approved).toBe(1);
    expect(withPC.find((r) => r.pr === 2)?.pcResult).toBe(1);
    expect(withPC.find((r) => r.pr === 3)?.approved).toBe(0);

    // Scoped with includePCResults=false excludes Codex rows and older (>1h) rows.
    const withoutPC = effects.recentReviews(repo, false, [1, 2, 2, 3, 4, 5, 8]);
    expect(withoutPC.map((r) => r.pr)).toEqual([1]);

    // Unscoped calls preserve existing semantics.
    expect(effects.recentReviews(repo, false).map((r) => r.pr)).toEqual([1]);
    expect(effects.recentReviews(repo, true).map((r) => r.pr)).toEqual([6, 8, 2, 1, 3]);
  } finally {
    db.close();
  }
});

test("recentReviews uses covering index for scoped calls and created range bound for unscoped non-PC calls", () => {
  const db = new Database(":memory:");
  try {
    const effects = new LoopEffects(db);
    const origQuery = db.query.bind(db);
    const explain = (run: () => void) => {
      let captured: { sql: string; params: SQLQueryBindings[] } | undefined;
      db.query = ((sql: string) => {
        const stmt = origQuery(sql);
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...params: SQLQueryBindings[]) => {
          captured = { sql, params };
          return origAll(...(params as []));
        }) as typeof stmt.all;
        return stmt;
      }) as typeof db.query;
      try {
        run();
      } finally {
        db.query = origQuery;
      }
      expect(captured).toBeDefined();
      return origQuery<{ detail: string }, SQLQueryBindings[]>(
        `EXPLAIN QUERY PLAN ${captured!.sql}`,
      )
        .all(...captured!.params)
        .map((r) => r.detail)
        .join(" | ");
    };

    const scopedPCPlan = explain(() => effects.recentReviews(repo, true, [1, 2]));
    expect(scopedPCPlan).toContain("SEARCH loop_effects USING COVERING INDEX loop_effects_subject");
    expect(scopedPCPlan).not.toContain("SCAN loop_effects");

    const scopedNonPCPlan = explain(() => effects.recentReviews(repo, false, [1, 2]));
    expect(scopedNonPCPlan).toContain(
      "SEARCH loop_effects USING COVERING INDEX loop_effects_subject",
    );
    expect(scopedNonPCPlan).not.toContain("SCAN loop_effects");

    const unscopedNonPCPlan = explain(() => effects.recentReviews(repo, false));
    expect(unscopedNonPCPlan).toContain(
      "idx_loop_effects_repo_kind_created (repo=? AND kind=? AND created>?)",
    );
    expect(unscopedNonPCPlan).not.toContain("SCAN loop_effects");
  } finally {
    db.close();
  }
});

test("a selected PR or batch has priority over starting another Stitch task", async () => {
  for (const project of [ownRepo, "spoty-stats"]) {
    const { s, tick, retain } = selectionRotation(project);
    retain();
    await tick(project === ownRepo ? 1 : 4);
    expect(hasReviewTurn(s.db, project, "w")).toBeTrue();
    expect(hasReviewTurn(s.db, project, "other")).toBeFalse();
    expect(hasReviewTurn(s.db, project, "w", Date.now() + 46 * 60000)).toBeFalse();
  }
});

test.each([0, 8, 9])(
  "a failed selection splits after restart even when PR %s changes",
  async (changed) => {
    const { project, s, rows, retain, visited, tick } = selectionRotation();
    retain();
    await tick(4);
    expect(visited).toEqual([8, 9, 10, 11]);
    const failed: Batch = {
      id: "failed",
      repo: project,
      base_sha: base,
      attempt: 1,
      started: Date.now(),
      state: "superseded",
      pr: 42,
      selected: true,
      reviewVerdict: "ok",
      message: "Falló el CI del lote. Se requiere una corrección.",
      items: visited.map((pr) => ({
        pr,
        head_sha: rows.find((r) => r.num === pr)!.sha,
        paths: ["src/" + pr + ".ts"],
      })),
      recovery: visited.map((pr) => ({ pr, status: "skipped", reason: "split" })),
    };
    s.board.tasks = s.board.tasks.filter((t) => visited.includes(t.pr!));
    if (changed) rows.find((r) => r.num === changed)!.sha = "d".repeat(40);
    visited.length = 0;
    await tick(1, [failed]);
    expect(visited).toHaveLength(1);
    expect(batchState(s.db, project, "w")?.turn?.map((m) => m.pr)).toEqual(visited);
  },
);

test.each(["patch", "ancestry", "error"])(
  "an incomplete diff yields to another PR unless a check is live (%s)",
  async (mode) => {
    for (const pending of [false, true]) {
      const s = parallelFixture(2);
      registeredProject(s.db, repo, "w", false);
      if (pending) {
        const group = new ProjectBatch(s.db, new LoopEffects(s.db), repo, "w", 1, () => true);
        await group.select([{ pr: 8, sha: head }], s.cycle.client!, false);
        group.setPending(8, head, "sourceCI", true);
      }
      const client = s.cycle.client!;
      const cycle = new LoopCycle(s.db, {
        ...s.cycle,
        batchSize: () => 1,
        client: (r, n, h) => async (path, method, data) => {
          const old = "c".repeat(40);
          if (
            n === 8 &&
            mode !== "patch" &&
            path === "compare/" + old + "..." + base + "?per_page=1"
          ) {
            if (mode === "error") throw new GitHubError(422, "GET", path);
            return {};
          }
          const response = await client(r, n, h)(path, method, data);
          if (n === 8 && mode !== "patch" && path === "pulls/8")
            return { ...response, base: { ...response.base, sha: old } };
          if (
            n === 8 &&
            mode === "patch" &&
            path === "compare/" + base + "..." + head + "?per_page=1"
          )
            return {
              ...response,
              files: response.files.map((f: object) => ({ ...f, patch: undefined })),
            };
          return response;
        },
      });
      const rows = new Metrics(s.db).rowsForRepos([repo]);
      await cycle.advance({
        repo,
        rows,
        board: s.board,
        tasks: s.board.tasks,
        history: [],
        current: () => true,
        claimReview: () => true,
      });
      expect(s.board.tasks.find((t) => t.pr === 8)?.progress).toContain("verificar el diff");
      expect(cycle.admitted(s.board, repo, 8, head, base)).toBeFalse();
      expect(s.fired).toEqual(pending ? [] : [9]);
      expect(batchState(s.db, repo, "w")?.turn?.map((m) => m.pr)).toEqual([pending ? 8 : 9]);
    }
  },
);

test("an unanswered read-only hosted check leaves other selections available", async () => {
  const { s, project, row, tick, retain, visited } = selectionRotation();
  requestChecks(
    s.db,
    { repo: project, pr: 8, head: row(8).sha, base, branch: "stitch/task-8" },
    { run: 11, attempt: 1, job: 22, hosted: true },
  );
  row(16).ciPassedHead = row(16).sha;
  retain();
  await tick(1);
  expect(visited).toEqual([16]);
  expect(pendingChecks(s.db, [project])[0].pr).toBe(8);
});
