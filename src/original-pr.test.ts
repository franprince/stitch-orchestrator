import { expect, test } from "bun:test";
import { integrationReady } from "./auto-recovery";
import { actionsGate, checks, matchesRunPR, workflows } from "./ci";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { registeredProject } from "./fixtures/project";
import { type API, GitHubError } from "./github";
import type { Board } from "./loop-api";
import { Loops } from "./loops";
import { batchSummaries, classify, Metrics, type Row } from "./metrics";
import { inspectWorkflow } from "./onboard";
import { createVerifiedCommit } from "./original-pr";
import { approvedBatch, pcWait } from "./pc-ci";
import { requests } from "./pc-queue";
import { projectRetry } from "./processing";
import { refreshProjects, registrations, verifiedProjects } from "./project-registry";
import { fullName, Queue } from "./queue";
import { blockedReview } from "./review/review-report";
import { reviewTarget } from "./review/review-requests";
import { sweepFeedback } from "./stitch";
import { type Batch, Worker } from "./worker";
import { WorkerRollout } from "./worker-rollout";

const sha = (c: string) => c.repeat(40);
const base = sha("a"),
  source = sha("b"),
  tree = sha("c"),
  corrected = sha("d");
const branch = "stitch/issue-23";
const repo = "nihongo-renshuu";
const workflow = `on:
  pull_request:
    branches: [develop, main]
    types: [opened, synchronize, reopened, labeled]
jobs:
  verify:
    if: >-
      \${{ !startsWith(github.head_ref, 'stitch/') || (github.event.action == 'labeled'
      && github.event.label.name == 'stitch-ci' && github.base_ref == 'develop'
      && github.event.pull_request.head.repo.full_name == github.repository) }}
    name: "\${{ startsWith(github.head_ref, 'stitch/') && github.event.label.name != 'stitch-ci' && 'Await integration' || 'Verify' }}"
`;
const label = { name: "stitch-ci" };

function sandbox(adjust = false, { fromLoop = false } = {}) {
  const q = new Queue();
  const b: Batch = {
    repo,
    id: "first",
    attempt: 1,
    started: Date.now(),
    state: "awaiting",
    base_sha: base,
    session: "cse_start",
    items: [{ pr: 23, branch, head_sha: source, paths: ["src/style.css"], lines: 2 }],
  };
  const pr = {
    number: 23,
    title: "style: contrast",
    draft: false,
    state: "open",
    base: { ref: "develop", sha: base },
    head: { ref: branch, sha: source, repo: { full_name: fullName(repo) } },
    mergeable: true as boolean | null,
    mergeable_state: "clean",
    merge_commit_sha: sha("f"),
    merged: false,
    auto_merge: null as any,
    labels: [{ name: "keep" }],
    additions: 1,
    deletions: 1,
    changed_files: 1,
    created_at: new Date().toISOString(),
  };
  if (!fromLoop) q.replace(repo, [pr]);
  const config = {
    base,
    workflow,
    fork: base,
    overlap: true,
    merge: adjust ? sha("0") : tree,
    missingLabel: false,
    changes: false,
    loseRef: false,
    loseLabel: false,
    changedAtPush: false,
    resolvedAtPush: false,
    external: false,
    job: "success",
    hostedJob: {} as Record<string, unknown>,
    onJobs: () => {},
    onRead: undefined as ((path: string) => Promise<void> | void) | undefined,
    resultTree: tree,
    proposed: "adjusted",
    applied: "original",
    linked: false,
    rejectSource: false,
    rejectCandidate: false,
    declined: false,
    alternative: "propose",
    opinions: 0,
    scopeHeads: [] as string[],
    mergedHead: source,
    mergedBase: base,
    ancestor: true,
    unrelated: "",
    result: sha("e"),
  };
  const writes: string[] = [],
    reads: string[] = [],
    calls: any[] = [],
    runs: any[] = [],
    commits: any[] = [];
  let current = b;
  function run(id: number, conclusion = "success") {
    return {
      id,
      event: "pull_request",
      created_at: new Date().toISOString(),
      status: "completed",
      conclusion,
      run_attempt: 1,
      path: ".github/workflows/ci.yml",
      head_branch: branch,
      head_sha: pr.head.sha,
      head_repository: pr.head.repo,
      pull_requests: [{ number: pr.number, base: { ...pr.base }, head: { sha: pr.head.sha } }],
    };
  }
  const file = (value: string) => ({
    filename: "src/style.css",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: "@@ -1 +1 @@\n-old\n+" + value,
  });
  const api: API = async (path, method, data: any) => {
    if (method) writes.push(method + " " + path);
    else {
      reads.push(path);
      if (config.onRead) await config.onRead(path);
    }
    if (path === "branches/develop") return { commit: { sha: config.base } };
    if (path === "pulls/23") return structuredClone(pr);
    if (path === "pulls?state=open&base=develop&per_page=100&page=1")
      return pr.state === "open" ? [pr] : [];
    if (path === "pulls/23/files?per_page=100") return [file(config.applied)];
    if (path.startsWith("pulls/23/reviews?"))
      return config.changes
        ? [
            {
              id: 1,
              state: "CHANGES_REQUESTED",
              author_association: "OWNER",
              user: { id: 42, login: "owner" },
            },
          ]
        : [];
    if (path.startsWith("pulls?state=all&head=")) return [];
    if (path.startsWith("git/matching-refs/heads/claude/stitch-"))
      return [
        {
          ref: "refs/heads/claude/stitch-" + current.id,
          object: { sha: config.result },
        },
      ];
    if (path === "commits/" + sha("e"))
      return {
        sha: sha("e"),
        parents: [{ sha: current.base_sha }],
        files: [file(config.proposed)],
        stats: { total: 2 },
        commit: {
          tree: { sha: config.resultTree },
          message:
            "Stitch-Result: " +
            current.id +
            (config.declined ? " blocked\nCannot preserve both requirements.\n" : " ok\n") +
            "Claude-Session: https://claude.ai/code/" +
            current.session!.replace("cse_", "session_"),
        },
      };
    if (path === "contents/.github/workflows/ci.yml?ref=" + current.base_sha)
      return { encoding: "base64", content: btoa(config.workflow) };
    if (path === "git/commits/" + pr.merge_commit_sha)
      return {
        sha: pr.merge_commit_sha,
        parents: [{ sha: config.mergedBase }, { sha: config.mergedHead }],
        tree: { sha: config.merge },
      };
    if (
      path === "compare/" + sha("1") + "..." + sha("3") + "?per_page=1" ||
      path === "compare/" + sha("3") + "..." + base + "?per_page=1"
    ) {
      const older = path.slice(8, 48);
      return {
        base_commit: { sha: older },
        merge_base_commit: { sha: older },
        status: config.unrelated === older ? "diverged" : "ahead",
      };
    }
    if (path === "compare/" + sha("1") + "..." + base + "?per_page=1")
      return {
        base_commit: { sha: sha("1") },
        merge_base_commit: { sha: config.ancestor ? sha("1") : sha("9") },
        status: config.ancestor ? "ahead" : "diverged",
        files: config.overlap ? [file("upstream")] : [],
      };
    if (path === "compare/" + base + "..." + config.result + "?per_page=1")
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        files: [file(config.proposed)],
      };
    if (path === "compare/" + base + "..." + pr.head.sha + "?per_page=1")
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: config.fork },
        files: [file(config.applied)],
      };
    if (path === "git/commits" && method === "POST") {
      commits.push(data);
      if (config.changedAtPush) pr.head.sha = sha("1");
      if (config.resolvedAtPush) {
        pr.mergeable = true;
        pr.mergeable_state = "clean";
      }
      return {
        sha: commits.length === 1 ? corrected : sha("2"),
        tree: { sha: data.tree },
        parents: data.parents.map((sha: string) => ({ sha })),
      };
    }
    if (path === "git/refs/heads/" + branch && method === "PATCH") {
      expect(data.force).toBeFalse();
      expect(commits.at(-1).parents[0]).toBe(pr.head.sha);
      pr.head.sha = config.mergedHead = data.sha;
      config.applied = config.proposed;
      config.merge = config.resultTree;
      pr.mergeable = true;
      pr.mergeable_state = "clean";
      if (config.loseRef) throw Error("ref response lost");
      return { ref: "refs/heads/" + branch, object: { sha: data.sha } };
    }
    if (path === "labels/stitch-ci") {
      if (config.missingLabel) throw new GitHubError(404, "GET", path);
      return label;
    }
    if (path === "labels" && method === "POST") {
      expect(data.name).toBe(label.name);
      return label;
    }
    if (path === "issues/23/labels/stitch-ci" && method === "DELETE") {
      pr.labels = pr.labels.filter((l) => l.name !== label.name);
      return pr.labels;
    }
    if (path === "issues/23/labels" && method === "POST") {
      expect(data).toEqual({ labels: [label.name] });
      pr.labels.push(label);
      if (config.loseLabel) throw Error("label response lost");
      return pr.labels;
    }
    if (path.startsWith("actions/runs?")) return { total_count: runs.length, workflow_runs: runs };
    const attempt = path.match(/^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/);
    if (attempt) {
      const id = Number(attempt[1]);
      return {
        total_count: 1,
        jobs: [
          {
            id: id + 100,
            name: "Verify",
            head_sha: pr.head.sha,
            run_id: id,
            run_attempt: Number(attempt[2]),
            runner_id: 0,
            runner_name: "",
            steps: [],
            labels: ["ubuntu-latest"],
            conclusion: "failure",
            check_run_url:
              "https://api.github.com/repos/" + fullName(repo) + "/check-runs/" + (id + 100),
            ...config.hostedJob,
          },
        ],
      };
    }
    if (path === "actions/runs/12/jobs?per_page=100" && runs[0]?.status === "queued")
      return {
        total_count: 1,
        jobs: [
          {
            name: "Verify",
            head_sha: source,
            status: "queued",
            run_id: 12,
            run_attempt: 1,
            labels: ["stitch-pc-12"],
          },
        ],
      };
    if (path.match(/^actions\/runs\/\d+\/jobs\?/)) {
      config.onJobs();
      return {
        jobs: [{ name: "Verify", head_sha: pr.head.sha, conclusion: config.job }],
      };
    }
    if (path === "commits/" + pr.head.sha + "/check-runs?per_page=100")
      return {
        total_count: 1,
        check_runs: [
          {
            app: { id: 15368 },
            name: config.external ? "other" : "Verify",
            status: "completed",
            conclusion: config.external ? "failure" : runs.at(-1)?.conclusion,
          },
        ],
      };
    if (path === "pulls/23/merge" && method === "PUT") {
      expect(data).toEqual({ sha: pr.head.sha, merge_method: "squash" });
      pr.merged = true;
      pr.state = "closed";
      return { merged: true };
    }
    throw Error("Unexpected call " + path);
  };
  const boot = () => {
    const w = new (fromLoop ? Worker : ApprovedWorker)(
      q,
      () => api,
      (async (_: string, options: RequestInit) => {
        const body = JSON.parse(String(options.body));
        if (body.text?.format?.name === "alternative_repair") {
          config.opinions++;
          expect(JSON.parse(body.input).refusal).toBe("Cannot preserve both requirements.");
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
                      verdict: config.alternative,
                      path: "src/style.css",
                      reason: "Validate before caching.",
                    }),
                  },
                ],
              },
            ],
          });
        }
        if (body.text?.format?.name === "pr_scope") {
          const input = JSON.parse(body.input);
          const evidence = input.candidate ?? input;
          config.scopeHeads.push(evidence.head_sha);
          if (input.candidate) {
            expect(input.rejected).toMatchObject({ head: source, reason: "missing validation" });
            expect(evidence.files[0].patch).toContain("+adjusted");
          } else expect(evidence.files[0].patch).toContain("+" + config.applied);
          const rejected = input.candidate
            ? config.rejectCandidate
            : evidence.head_sha === source && config.rejectSource;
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
                    text: JSON.stringify(
                      rejected
                        ? { verdict: "manual", reason: "missing validation" }
                        : { verdict: "allow", reason: "style" },
                    ),
                  },
                ],
              },
            ],
          });
        }
        calls.push(JSON.parse(body.text));
        return Response.json({ claude_code_session_id: "cse_retry" });
      }) as unknown as typeof fetch,
      {
        OPENAI_API_KEY: "test",
        NIHONGO_RENSHUU_ROUTINE_ID: "trig_sonnet",
        NIHONGO_RENSHUU_ROUTINE_TOKEN: "mock",
        NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_opus",
        NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "mock",
      },
    );
    w.loopTargets = (_, repair) => {
      if (!config.linked) return [];
      if (pr.mergeable_state === "dirty" && (repair?.num !== 23 || repair.sha !== pr.head.sha))
        return [];
      return [{ repo, num: 23, sha: pr.head.sha }];
    };
    return w;
  };
  if (!fromLoop) boot().save(b, "awaiting");
  const latest = () => boot().all()[0];
  const step = async (allow = true) => {
    const w = boot();
    current = w.all()[0];
    await w.step(current, allow);
    return latest();
  };
  return {
    config,
    runs,
    run,
    pr,
    step,
    latest,
    boot,
    api,
    calls,
    commits,
    reads,
    writes,
  };
}

async function rejectedLoop(recovery = false, conflict = false) {
  const s = sandbox(true, { fromLoop: true });
  if (conflict) {
    s.config.fork = sha("1");
    s.pr.mergeable = false;
    s.pr.mergeable_state = "dirty";
  }
  s.pr.created_at = new Date(Date.now() - 7200000).toISOString();
  s.config.rejectSource = true;
  const w = s.boot();
  if (recovery)
    w.save(
      {
        repo,
        id: "prior",
        attempt: 1,
        started: Date.now() - 60000,
        state: "recovering",
        base_sha: base,
        items: [{ pr: 23, head_sha: sha("9"), paths: ["src/style.css"], lines: 2 }],
        recovery: [{ pr: 23, sha: source, status: "queued", reason: "new commit" }],
        recoveryChecked: Date.now(),
      },
      "recovering",
    );
  await w.tick([repo]);
  await Bun.sleep(0);
  await w.tick([repo]);
  expect(w.scopeDecision(repo, 23, source)?.verdict).toBe("manual");
  expect(s.calls).toEqual([]);
  s.config.linked = true;
  return s;
}

test("busy projects defer an isolated repair turn and revalidate permissions at dispatch", async () => {
  for (const guard of ["active", "disabled", "new-base", "changes-requested"]) {
    const s = await rejectedLoop();
    const w = s.boot();
    const integration: Batch = {
      id: "backup",
      repo,
      base_sha: base,
      head: sha("6"),
      pr: 333,
      started: Date.now(),
      session: "verified",
      reviewVerdict: "ok",
      pc: { run: 42, attempt: 1, checkIds: [2] },
      recoveryChecked: Date.now(),
      attempt: 1,
      state: "waiting",
      items: [{ pr: 332, head_sha: sha("7"), paths: ["src/demo.ts"] }],
    };
    w.save(integration, "waiting", pcWait);
    w.q.db.run("UPDATE pr_eligibility SET updated=0");
    await w.tick([repo]);
    expect(s.calls).toEqual([]);
    w.q.db.run("UPDATE pr_eligibility SET updated=0");
    expect(w.findActive()).toEqual([]);
    expect(w.scopeDecision(repo, 23, source)?.verdict).toBe("manual");
    w.save(integration, "done");
    if (guard === "disabled") s.config.linked = false;
    if (guard === "new-base") s.config.base = sha("3");
    if (guard === "changes-requested") s.config.changes = true;
    await s.boot().tick([repo]);
    expect(s.calls).toHaveLength(guard === "active" ? 1 : 0);
    if (guard === "active") expect(s.calls[0].scope_finding).toBe("missing validation");
    expect(s.writes).toEqual([]);
  }
});

test("a Loop scope refusal only produces a corrected source, requiring a new review after restart", async () => {
  for (const recovery of [false, true]) {
    const s = await rejectedLoop(recovery);
    await s.boot().tick([repo]);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({
      mode: "batch",
      scope_finding: "missing validation",
      items: [{ pr: 23, head_sha: source }],
    });
    expect(s.latest().review?.model).toBe("opus");
    expect(s.latest().isolatedFrom).toBe(recovery ? "prior" : undefined);
    const checking = await s.step();
    expect(batchSummaries([checking])[0].verdict).toBe("pending");
    expect(s.writes).toEqual([]);
    await Bun.sleep(0);
    s.config.loseRef = true;
    await expect(s.step()).rejects.toThrow("ref response lost");
    expect((await s.step()).state).toBe("superseded");
    expect(s.writes).toEqual(["POST git/commits", "PATCH git/refs/heads/" + branch]);
    expect(s.pr.head.sha).toBe(corrected);
    expect(s.boot().scopeDecision(repo, 23, source)?.verdict).toBe("manual");
    await s.boot().tick([repo]);
    await Bun.sleep(0);
    expect(s.config.scopeHeads).toEqual([source, s.config.result, corrected]);
    await s.boot().tick([repo]);
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1].items).toEqual([{ pr: 23, head_sha: corrected }]);
    expect(s.calls[1].scope_finding).toBeUndefined();
    expect(s.pr.merged).toBeFalse();
  }
});

test("a rejected Loop PR with overlapping edits needs a separately approved resolution on develop", async () => {
  for (const scenario of [
    "current",
    "lagging",
    "unknown",
    "no-overlap",
    "markers",
    "changed",
    "rejected",
    "unrelated",
  ]) {
    const s = await rejectedLoop(false, true);
    if (scenario === "lagging" || scenario === "unrelated") s.pr.base.sha = sha("1");
    if (scenario === "unknown") s.pr.mergeable = null;
    if (scenario === "no-overlap") s.config.overlap = false;
    if (scenario === "markers") s.config.proposed = "<<<<<<< HEAD";
    if (scenario === "rejected") s.config.rejectCandidate = true;
    await s.boot().tick([repo]);
    expect(s.writes).toEqual([]);
    if (scenario === "unknown" || scenario === "no-overlap") {
      expect(s.calls).toHaveLength(0);
      continue;
    }
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].recovery).toContain("conflictos");
    await s.step();
    await Bun.sleep(0);
    if (scenario === "changed") s.pr.mergeable_state = "unknown";
    if (scenario === "unrelated") s.config.ancestor = false;
    await s.step();
    if (s.pr.base.sha !== base) {
      expect(s.writes).toEqual([]);
      await s.step();
    }
    if (scenario === "current" || scenario === "lagging") {
      expect(s.commits[0]).toMatchObject({ tree, parents: [source, base] });
      expect(s.writes).toEqual(["POST git/commits", "PATCH git/refs/heads/" + branch]);
      expect((await s.step()).state).toBe("superseded");
    } else expect(s.writes).toEqual([]);
    expect(s.pr.merged).toBeFalse();
    expect(s.boot().scopeDecision(repo, 23, source)?.verdict).toBe("manual");
  }
});

test("a conflict resolved after preparing the commit prevents the branch update", async () => {
  const s = await rejectedLoop(false, true);
  await s.boot().tick([repo]);
  await s.step();
  await Bun.sleep(0);
  s.config.resolvedAtPush = true;
  await s.step();
  expect(s.writes).toEqual(["POST git/commits"]);
  expect(s.pr.head.sha).toBe(source);
  expect(s.pr.merged).toBeFalse();
});

test("only one independent proposal can follow a verified refusal and the result still needs fresh scope", async () => {
  for (const outcome of ["propose", "manual", "malformed", "second-refusal", "unlinked"]) {
    const s = await rejectedLoop();
    s.config.declined = true;
    await s.boot().tick([repo]);
    await s.step();
    expect(s.latest().message).toBe(blockedReview);
    if (outcome === "unlinked") s.config.linked = false;
    if (outcome === "manual" || outcome === "malformed") s.config.alternative = outcome;
    await s.boot().tick([repo]);
    if (outcome === "propose" || outcome === "second-refusal") {
      expect(s.calls).toHaveLength(2);
      expect(s.calls[1].astra_resolution.proposal).toBe("Validate before caching.");
      s.config.declined = outcome === "second-refusal";
      s.config.rejectCandidate = true;
      await s.step();
      await Bun.sleep(0);
      await s.step();
    } else expect(s.calls).toHaveLength(1);
    await s.boot().tick([repo]);
    expect(s.config.opinions).toBe(outcome === "unlinked" ? 0 : 1);
    expect(s.writes).toEqual([]);
    expect(s.boot().scopeDecision(repo, 23, source)?.verdict).toBe("manual");
  }
});

test("an unchanged, rejected, stale or disabled repair cannot update a branch or trigger another session", async () => {
  for (const scenario of ["same", "manual", "base", "review", "unlinked", "sameTree", "drift"]) {
    const s = await rejectedLoop();
    await s.boot().tick([repo]);
    if (scenario === "same") s.config.proposed = "original";
    if (scenario === "manual") s.config.rejectCandidate = true;
    if (scenario === "sameTree") s.config.merge = tree;
    await s.step();
    await Bun.sleep(0);
    if (scenario === "base") s.config.base = sha("1");
    if (scenario === "review") s.config.changes = true;
    if (scenario === "unlinked") s.config.linked = false;
    if (scenario === "drift") s.config.result = sha("2");
    await s.step();
    await s.boot().tick([repo]);
    expect(s.calls).toHaveLength(1);
    expect(s.writes).toEqual([]);
    expect(s.pr.head.sha).toBe(source);
  }
});

test("a Loop suggestion reaches review, fresh CI, merge and one Stitch notification without dashboard actions", async () => {
  const s = sandbox(false, { fromLoop: true });
  s.pr.state = "absent";
  s.pr.created_at = new Date(Date.now() - 7200000).toISOString();
  const worker = s.boot();
  const { db } = worker.q;
  const metrics = new Metrics(db);
  db.run("INSERT INTO fetched VALUES(?,?)", [repo, new Date().toISOString()]);
  const board: Board = {
    workspace: "w",
    goals: [{ id: "accessibility", title: "Accessibility" }],
    tasks: [],
    solutions: [
      {
        id: "contrast",
        key: "v1",
        title: s.pr.title,
        problem: "Low contrast",
        summary: "Improve contrast",
        goals: ["accessibility"],
        insights: ["a"],
        risk: "LOW",
        updated: 1,
      },
    ],
  };
  const loops = new Loops(
    db,
    [repo],
    {
      read: async () => structuredClone(board),
      check: async () => true,
      start: async (_repo, _board, item) => {
        s.pr.state = "open";
        const task = {
          id: "task",
          assessment: item.id,
          title: item.title,
          goals: item.goals,
          insights: item.insights,
          state: "COMPLETED",
          updated: 2,
          pr: s.pr.number,
        };
        board.tasks.push(task);
        return task;
      },
    },
    () => false,
    metrics,
    undefined,
    (repos) => worker.listForRepos(repos),
    {
      repos: [repo],
      env: { OPENAI_API_KEY: "test" },
      request: (async (_url: string) =>
        Response.json({
          model: "gpt-6.3-astra",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({ action: "start", choice: 1, reason: "Cambio útil." }),
                },
              ],
            },
          ],
        })) as typeof fetch,
    },
  );
  const notifications: string[] = [];
  const notify = () =>
    sweepFeedback(db, [repo], () => "w", "fixture", {
      request: (async (_url: string, opts: RequestInit) => {
        if (opts.method === "POST") {
          notifications.push(JSON.parse(String(opts.body)).data);
          return Response.json({});
        }
        return Response.json({
          tasks: board.tasks.map((t) => ({
            name: t.id,
            artifacts: [
              { pullRequest: { url: "https://github.com/" + fullName(repo) + "/pull/" + t.pr } },
            ],
          })),
        });
      }) as typeof fetch,
    });
  await worker.tick([repo]);
  expect(s.calls).toHaveLength(0);
  await loops.tick();
  const evaluated = new Promise<void>((resolve) => {
    worker.onWake = resolve;
  });
  await worker.tick([repo]);
  expect(s.calls).toHaveLength(0);
  await evaluated;
  await worker.tick([repo]);
  expect(s.calls[0].items).toEqual([{ pr: s.pr.number, head_sha: source }]);
  expect((await s.step()).reviewVerdict).toBe("ok");
  await s.step();
  expect(s.writes).toContain("POST issues/23/labels");
  await notify();
  expect(notifications).toHaveLength(0);
  expect(s.pr.merged).toBeFalse();
  s.runs.push(s.run(12));
  expect((await s.step()).state).toBe("closing");
  expect((await s.step()).state).toBe("done");
  expect(s.pr.merged).toBeTrue();
  await loops.tick();
  await notify();
  await notify();
  expect(board.tasks).toHaveLength(1);
  expect(notifications).toHaveLength(1);
  expect(JSON.parse(notifications[0])).toMatchObject({
    tasks: ["task"],
    status: "merged",
    branch: "develop",
  });
});

function blockedSource() {
  const s = sandbox();
  Object.assign(s.pr.head.repo, { private: true });
  Object.assign(s.pr.base, { repo: s.pr.head.repo });
  s.pr.labels.push(label);
  const run = { ...s.run(11, "failure"), actor: { login: "franprince" } };
  s.runs.push(run);
  const w = s.boot();
  const b = s.latest();
  b.reviewVerdict = "blocked";
  b.sourceFailures = [{ pr: 23, head_sha: source, run_id: 11, run_attempt: 1 }];
  b.recovery = [{ pr: 23, sha: source, status: "waiting", reason: blockedReview }];
  b.recoveryChecked = Date.now();
  w.save(b, "waiting", blockedReview);
  w.requests.enqueue({ repo, num: 23, sha: source });
  return { ...s, failed: run };
}

test("a private source that never started gets reviewed and fresh CI, then PC fallback on the reviewed base", async () => {
  const s = blockedSource();
  s.failed.pull_requests[0].base.sha = sha("1");
  await s.boot().tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].ci_fix).toBeUndefined();
  expect(s.latest().base_sha).toBe(base);
  const queue = () => requests(s.boot().q.db, [repo]);
  expect(queue()).toEqual([]);
  expect((await s.step()).reviewVerdict).toBe("ok");
  expect((await s.step()).direct?.ci?.after).toBe(11);
  expect(s.writes).toContain("POST issues/23/labels");
  await s.step();
  expect(queue()).toEqual([]);
  expect(s.pr.merged).toBeFalse();
  s.runs.push(s.run(12, "failure"));
  expect((await s.step()).message).toBe(pcWait);
  expect(queue()).toMatchObject([{ pr: 23, head: source, base, run: 12, checkIds: [112] }]);
  s.runs.push(s.run(13));
  expect((await s.step()).state).toBe("closing");
  expect(s.pr.merged).toBeTrue();
  expect(s.calls).toHaveLength(1);
});

test("real or unverifiable source failures still request an Opus repair", async () => {
  for (const kind of [
    "executed",
    "public",
    "missing PR",
    "different head",
    "PC",
    "runner",
    "other actor",
  ]) {
    const s = blockedSource();
    if (kind === "executed") s.config.hostedJob = { steps: [{ conclusion: "failure" }] };
    if (kind === "public") Object.assign(s.pr.head.repo, { private: false });
    if (kind === "missing PR") s.failed.pull_requests = [];
    if (kind === "different head") s.failed.pull_requests[0].head.sha = sha("4");
    if (kind === "PC") s.config.hostedJob = { labels: ["stitch-pc-11"] };
    if (kind === "runner") s.config.hostedJob = { runner_id: 42 };
    if (kind === "other actor") s.failed.actor.login = "other";
    await s.boot().tick([repo]);
    expect(s.calls[0].ci_fix?.source_failures[0].run_id).toBe(11);
    expect(requests(s.boot().q.db, [repo])).toEqual([]);
  }
});

function fallback(local: boolean) {
  const s = sandbox();
  const worker = s.boot();
  const b = s.latest();
  Object.assign(s.pr.head.repo, { private: true });
  Object.assign(s.pr.base, { repo: s.pr.head.repo });
  s.pr.labels.push(label);
  const run = {
    ...s.run(local ? 12 : 11, "failure"),
    actor: { login: "franprince" },
    status: local ? "queued" : "completed",
    conclusion: local ? null : "failure",
  };
  if (local) s.pr.labels.push({ name: "stitch-ci-pc" });
  s.runs.push(run);
  const waiting: Batch = {
    ...b,
    id: "isolated",
    isolatedFrom: "first",
    reviewVerdict: "ok",
    pr: 23,
    head: source,
    items: [{ ...b.items[0], head_sha: sha("9") }],
    direct: {
      branch,
      tree,
      result: sha("e"),
      ci: { after: 10, start: Date.now() },
    },
    pc: { run: 11, attempt: 1, checkIds: [44] },
    recovery: [{ pr: 23, sha: source, status: "waiting", reason: pcWait }],
    recoveryChecked: 0,
  };
  worker.save({ ...b, items: waiting.items }, "superseded");
  worker.save(waiting, "waiting", pcWait);
  return { ...s, worker, waiting, oldRun: run };
}

test("a reviewed original PR on an outdated base retains its claim while awaiting Loop", async () => {
  const s = fallback(true);
  s.config.base = sha("7");
  s.worker.loopAdmission = () => false;
  await s.worker.tick([repo]);
  await s.worker.tick([repo]);
  expect(s.calls).toHaveLength(0);
  expect(s.worker.planningNote({ repo, num: 23, sha: source })?.waitingForLoop).toBeTrue();
  expect(s.worker.findById("isolated")?.state).toBe("recovering");
  s.worker.loopAdmission = () => true;
  await s.worker.tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].base_sha).toBe(s.config.base);
});

test("an approved recovery stranded by develop gets one fresh review, never credit for old CI", async () => {
  for (const local of [true, false]) {
    const s = fallback(local);
    s.config.base = sha("7");
    await s.worker.tick([repo]);
    await s.boot().tick([repo]);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].base_sha).toBe(s.config.base);
    expect(s.calls[0].items).toEqual([{ pr: 23, head_sha: source }]);
    expect(s.calls[0].ci_fix).toBeUndefined();
    const next = s.latest();
    expect(next.isolatedFrom).toBe("isolated");
    expect(s.writes).toEqual([]);
    s.pr.base.sha = s.config.mergedBase = s.config.base;
    expect((await s.step()).state).toBe("checking");
    const checking = await s.step();
    expect(checking.direct?.ci?.after).toBe(s.oldRun.id);
    expect(s.writes).toContain("POST issues/23/labels");
    await s.step();
    expect(s.pr.merged).toBeFalse();
    s.runs.push(s.run(13));
    expect((await s.step()).state).toBe("closing");
  }
});

test("a pending PC check keeps its poll interval during a drain", async () => {
  const s = fallback(true);
  s.worker.draining = () => true;
  let reads = 0;
  let wakes = 0;
  s.config.onRead = async () => {
    reads++;
  };
  s.worker.onWake = () => {
    wakes++;
  };
  await s.worker.tick([repo]);
  expect(s.worker.projectCIWait(repo)).toBeDefined();
  const first = reads;
  expect(first).toBeGreaterThan(0);
  await s.worker.tick([repo]);
  expect(reads).toBe(first);
  expect(wakes).toBe(0);
});

test("a catalog outage cannot hide an admitted PC wait or allow a rollout", () => {
  const { worker } = fallback(true);
  const db = worker.q.db;
  registeredProject(db, repo);
  const gate = new WorkerRollout(
    db,
    () => worker.turns.busy,
    Date.now,
    () => worker.waitingForPC(),
  );
  gate.command(["stage", source, base, "1"]);
  gate.decide(source, "drain");
  expect(gate.command(["lock", source, "c".repeat(32)])).toBe("busy");
  refreshProjects(
    db,
    registrations(db)!.map((record) => ({ record })),
  );
  expect(verifiedProjects(db)).toEqual([]);
  expect(gate.snapshot()?.projects).toEqual([repo]);
  expect(gate.command(["lock", source, "c".repeat(32)])).toBe("busy");
});

test("draining collects successful PC checks without planning a new batch", async () => {
  const s = fallback(true);
  const w = s.worker;
  const gate = new WorkerRollout(
    w.q.db,
    () => w.turns.busy,
    Date.now,
    () => w.waitingForPC(),
  );
  gate.command(["stage", source, base, "1"]);
  gate.decide(source, "drain");
  w.draining = () => gate.draining;
  const planned: string[] = [];
  w.plan = async (r) => {
    planned.push(r);
    return undefined;
  };
  expect(gate.snapshot()?.projects).toEqual([repo]);
  expect(gate.command(["lock", source, "c".repeat(32)])).toBe("busy");
  Object.assign(s.oldRun, s.run(12), { status: "completed", conclusion: "success" });
  await w.tick([repo, "asaichi-coffee"]);
  expect(w.projectCIWait(repo)).toBeUndefined();
  expect(w.findById("isolated")?.state).toBe("closing");
  expect(planned).toEqual([]);
});

test("PC fallback reserves only its project, even across a worker restart", async () => {
  const s = fallback(true);
  s.waiting.recoveryChecked = Date.now();
  s.worker.save(s.waiting, "waiting", pcWait);
  const worker = s.boot();
  const planned: string[] = [];
  worker.plan = async (r) => {
    planned.push(r);
    return undefined;
  };
  await worker.tick([repo, "asaichi-coffee"]);
  expect(planned).toEqual(["asaichi-coffee"]);
  s.waiting.direct!.ci!.start -= 7200001;
  s.worker.save(s.waiting, "waiting", pcWait);
  await worker.tick([repo]);
  expect(planned).toEqual(["asaichi-coffee"]);
});

test("legacy approved PC holds get one automatic review on a different base", async () => {
  for (const local of [true, false]) {
    const s = fallback(local);
    s.config.base = sha("7");
    s.worker.save(s.waiting, "waiting", "Candidate or inputs stale");
    await s.worker.tick([repo]);
    await s.boot().tick([repo]);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].ci_fix).toBeUndefined();
    expect(s.latest()).toMatchObject({
      manual: false,
      base_sha: s.config.base,
      previousPC: { run: 11, attempt: 1, base, head: source },
    });
  }
});

test("returning to a previously reviewed base cannot spend another recovery", async () => {
  const s = fallback(false);
  s.config.base = sha("7");
  await s.worker.tick([repo]);
  expect(s.calls).toHaveLength(1);
  const next = s.latest();
  s.config.base = base;
  s.worker.save(
    {
      ...next,
      pr: 23,
      head: source,
      reviewVerdict: "ok",
      direct: s.waiting.direct,
      pc: s.waiting.pc,
    },
    "waiting",
    pcWait,
  );
  await s.boot().tick([repo]);
  expect(s.calls).toHaveLength(1);
  expect(s.latest().recovery?.[0].status).toBe("waiting");
});

test("a new failed attempt still needs a repair, other queues still block a stale review", async () => {
  for (const kind of [
    "failure",
    "new-attempt",
    "other-owner",
    "new-base",
    "running",
    "other-label",
    "changes",
  ]) {
    const s = fallback(kind !== "new-attempt");
    s.config.base = sha("7");
    if (kind === "failure") Object.assign(s.oldRun, { status: "completed", conclusion: "failure" });
    if (kind === "new-attempt") s.oldRun.run_attempt = 2;
    if (kind === "other-owner") s.oldRun.actor.login = "other";
    if (kind === "new-base") s.oldRun.pull_requests[0].base.sha = s.config.base;
    if (kind === "running") s.oldRun.status = "in_progress";
    if (kind === "other-label") s.oldRun.id = 17;
    if (kind === "changes") s.config.changes = true;
    await s.worker.tick([repo]);
    if (kind === "failure" || kind === "new-attempt") {
      expect(s.calls[0].ci_fix.source_failures[0].run_id).toBe(s.oldRun.id);
    } else {
      expect(s.calls).toHaveLength(0);
    }
    expect(s.writes).toEqual([]);
  }
});

test("onboarding only accepts the scoped label event alongside ordinary PR events", () => {
  expect(inspectWorkflow(workflow, ["Verify"])).toBeTrue();
  const guarded = workflow.replace(
    "!startsWith(github.head_ref, 'stitch/')",
    "(github.event.action != 'labeled' && !startsWith(github.head_ref, 'stitch/'))",
  );
  expect(inspectWorkflow(guarded, ["Verify"])).toBeTrue();
  expect(() =>
    inspectWorkflow(guarded.replace("!= 'labeled'", "== 'labeled'"), ["Verify"]),
  ).toThrow();
  for (const invalid of [
    workflow.replace("reopened, ", ""),
    workflow.replace("labeled]", "labeled, edited]"),
    workflow.replace("== github.repository", "!= github.repository"),
    workflow.replace("== 'develop'", "!= 'develop'"),
    workflow.replace("== 'stitch-ci'", "!= 'stitch-ci'"),
    workflow.replace("branches: [develop, main]", "branches: [main]"),
  ])
    expect(() => inspectWorkflow(invalid, ["Verify"])).toThrow();
});

test("equal merge trees keep the original SHA and require fresh, successful CI on that PR", async () => {
  const s = sandbox();
  s.runs.push(s.run(11));
  s.config.missingLabel = true;
  expect(await s.step()).toMatchObject({
    state: "checking",
    pr: 23,
    head: source,
    direct: { tree, branch },
  });
  expect(s.writes).toEqual([]);
  await s.step();
  expect(s.writes).toEqual(["POST labels", "POST issues/23/labels"]);
  expect(s.pr.labels[0].name).toBe("keep");
  expect((await s.step()).state).toBe("checking");
  s.runs.push({ ...s.run(12), status: "in_progress" });
  expect((await s.step()).state).toBe("checking");
  s.runs.push(s.run(13));
  expect((await s.step()).state).toBe("closing");
  expect((await s.step()).state).toBe("done");
  expect(s.writes).toEqual(["POST labels", "POST issues/23/labels", "PUT pulls/23/merge"]);
});

test("a stale PR base can catch up without losing the review or changing the source", async () => {
  const s = sandbox();
  s.pr.base.sha = s.config.mergedBase = sha("1");
  expect(await s.step()).toMatchObject({
    state: "awaiting",
    reviewVerdict: "ok",
    head: sha("e"),
  });
  s.pr.base.sha = s.config.mergedBase = base;
  expect(await s.step()).toMatchObject({ state: "checking", head: source });
  expect(s.writes).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("persistent lag refreshes the PR with the reviewed tree and waits for a new test merge and CI", async () => {
  const s = sandbox();
  s.pr.base.sha = s.config.mergedBase = s.config.fork = sha("1");
  await s.step();
  expect(s.writes).toEqual([]);
  expect(await s.step()).toMatchObject({ state: "checking", head: corrected });
  expect(s.commits).toMatchObject([{ tree, parents: [source, base] }]);
  expect((await s.step()).state).toBe("checking");
  expect(s.writes).toEqual(["POST git/commits", "PATCH git/refs/heads/" + branch]);
  s.pr.base.sha = base;
  await s.step();
  expect(s.writes).toHaveLength(2);
  s.config.mergedBase = base;
  await s.step();
  expect(s.writes.at(-1)).toBe("POST issues/23/labels");
  s.runs.push(s.run(42));
  expect((await s.step()).state).toBe("closing");
  expect((await s.step()).state).toBe("done");
  expect(s.calls).toEqual([]);
});

test("a lagging PR with an intermediate test merge requires both ancestry proofs and fresh CI", async () => {
  for (const unrelated of ["", sha("1"), sha("3")]) {
    const s = sandbox(true);
    s.pr.base.sha = s.config.fork = sha("1");
    s.config.mergedBase = sha("3");
    s.config.unrelated = unrelated;
    await s.step();
    expect(s.writes).toEqual([]);
    await s.step();
    if (unrelated) {
      expect(s.writes).toEqual([]);
      continue;
    }
    expect(s.commits).toMatchObject([{ tree, parents: [source, base] }]);
    s.pr.base.sha = base;
    await s.step();
    expect(s.writes).toEqual(["POST git/commits", "PATCH git/refs/heads/" + branch]);
    s.config.mergedBase = base;
    await s.step();
    expect(s.writes.at(-1)).toBe("POST issues/23/labels");
    expect(s.pr.merged).toBeFalse();
  }
});

test("stale metadata cannot authorize changes after drift or failed verification", async () => {
  for (const issue of ["base", "source", "ref", "review", "ancestor", "parent", "label"]) {
    const s = sandbox();
    s.pr.base.sha = s.config.mergedBase = s.config.fork = sha("1");
    await s.step();
    if (issue === "base") s.config.base = sha("9");
    if (issue === "source") s.pr.head.sha = sha("9");
    if (issue === "ref") s.config.result = sha("9");
    if (issue === "review") s.config.changes = true;
    if (issue === "ancestor") s.config.ancestor = false;
    if (issue === "parent") s.config.mergedHead = sha("9");
    if (issue === "label") s.pr.labels.push({ name: "rejected" });
    await s.step();
    expect(s.writes).toEqual([]);
  }
});

test("a held approved result resumes once across restarts even at quota, only on its reviewed base", async () => {
  for (const guard of [
    "ok",
    "lagging",
    "expired",
    "pending",
    "base",
    "newer",
    "paused",
    "ref",
    "source",
    "blocked",
  ]) {
    const s = sandbox();
    const w = s.boot();
    const b = s.latest();
    b.head = sha("e");
    b.reviewVerdict = guard === "blocked" ? "blocked" : "ok";
    if (guard === "expired") b.started -= 7200001;
    if (guard === "lagging") s.pr.base.sha = s.config.mergedBase = s.config.fork = sha("1");
    if (guard === "pending") w.requests.enqueue({ repo, num: 23, sha: source });
    b.recovery = [{ pr: 23, sha: source, status: "waiting", reason: "old" }];
    b.recoveryChecked = Date.now();
    w.save(b, "waiting", "Inputs changed");
    w.controls.change(new URLSearchParams("action=save&revision=0&limit=1"), [repo]);
    if (guard === "base") s.config.base = sha("9");
    if (guard === "source") s.pr.head.sha = sha("9");
    if (guard === "ref") s.config.result = sha("9");
    if (guard === "paused")
      w.controls.change(new URLSearchParams("action=stop&revision=1&scope=" + repo), [repo]);
    if (guard === "newer") w.save({ ...b, id: "next" }, "done");
    await w.tick([repo]);
    await s.boot().tick([repo]);
    if (guard === "lagging") {
      expect(s.latest()).toMatchObject({ state: "awaiting", head: b.head });
      await s.boot().tick([repo]);
      expect(s.commits).toHaveLength(1);
    }
    const result = s.boot().findById(b.id)!;
    if (guard === "ok" || guard === "lagging") {
      expect(result).toMatchObject({
        state: "checking",
        pr: 23,
        started: b.started,
      });
      expect(result.recovery).toBeUndefined();
    } else {
      expect(result.state).toBe("waiting");
      expect(s.writes).toEqual([]);
    }
    expect(s.calls).toEqual([]);
    expect(w.budget([repo]).remaining).toBe(0);
  }
});

test("an invalid label guard pauses the attempt before writing a branch or opening another PR", async () => {
  const s = sandbox(true);
  s.config.workflow = workflow.replace("== github.repository", "!= github.repository");
  expect(await s.step()).toMatchObject({ state: "hold" });
  expect(s.writes).toEqual([]);
});

test("a failure arriving before the label cannot be hidden by starting another run", async () => {
  const s = sandbox();
  await s.step();
  s.runs.push(s.run(42, "failure"));
  expect((await s.step(false)).state).toBe("retryQueued");
  await s.step();
  expect(s.calls[0].ci_fix.source_failures[0]).toMatchObject({
    run_id: 42,
    head_sha: source,
  });
  expect(s.writes).toEqual([]);
  // Even a different patch cannot be a repair when it produces the same tree.
  expect((await s.step()).state).toBe("hold");
  expect(s.writes).toEqual([]);
});

test("wait for a published correction to appear on the PR without another write or review", async () => {
  const s = sandbox(true);
  await s.step();
  s.pr.head.sha = source;
  expect((await s.step()).state).toBe("checking");
  expect(s.writes).toHaveLength(2);
  s.pr.head.sha = corrected;
  await s.step();
  expect(s.writes.at(-1)).toBe("POST issues/23/labels");
  expect(s.calls).toEqual([]);
});

test("recover a delayed publication only with the exact result, review, current base and tree", async () => {
  for (const guard of ["ok", "tree", "review", "changed", "observing"]) {
    const s = sandbox(true);
    const b = await s.step();
    delete b.publishingSince;
    b.recovery = [
      {
        pr: 23,
        sha: source,
        status: guard === "observing" ? "observing" : "queued",
        reason: "checking",
      },
    ];
    b.recoveryChecked = Date.now();
    const w = s.boot();
    w.save(b, guard === "observing" ? "observing" : "recovering", "Inputs changed", {
      code: "inputs_changed",
    });
    if (guard === "tree") s.config.merge = sha("8");
    if (guard === "review") s.config.changes = true;
    if (guard === "changed") s.config.result = sha("2");
    await w.tick([repo]);
    expect(s.latest().state === "checking").toBe(guard === "ok");
    expect(s.writes).toHaveLength(2);
    if (guard === "ok") {
      await s.step();
      expect(s.writes.at(-1)).toBe("POST issues/23/labels");
    }
    expect(s.calls).toEqual([]);
  }
});

test("publish only the approved tree without force and recover lost write receipts after restart", async () => {
  for (const conflict of [false, true]) {
    const s = sandbox(true);
    s.config.loseRef = s.config.loseLabel = true;
    if (conflict) {
      s.config.fork = sha("1");
      s.pr.mergeable = false;
      s.pr.mergeable_state = "dirty";
    }
    await expect(s.step()).rejects.toThrow("ref response lost");
    expect(s.commits[0]).toMatchObject({
      tree,
      parents: conflict ? [source, base] : [source],
    });
    expect(s.latest()).toMatchObject({
      pr: 23,
      items: [{ head_sha: source }],
      head: corrected,
    });
    await expect(s.step()).rejects.toThrow("label response lost");
    expect((await s.step()).state).toBe("checking");
    s.runs.push(s.run(10));
    await s.step();
    expect((await s.step()).state).toBe("done");
    expect(s.writes).toEqual([
      "POST git/commits",
      "PATCH git/refs/heads/" + branch,
      "POST issues/23/labels",
      "PUT pulls/23/merge",
    ]);
    expect(reviewTarget([s.latest()], { repo, num: 23, sha: corrected })).toBeUndefined();
  }
});

test("never update a changed source, trust a stale test merge or bypass review gates", async () => {
  for (const condition of [
    "requested",
    "rejected",
    "auto",
    "stale",
    "missing",
    "branch",
    "base",
    "pending",
  ]) {
    const s = sandbox(true);
    if (condition === "requested") s.config.changes = true;
    if (condition === "rejected") s.pr.labels.push({ name: "rejected" });
    if (condition === "auto") s.pr.auto_merge = {};
    if (condition === "stale") s.config.mergedHead = sha("9");
    if (condition === "missing") s.config.resultTree = "";
    if (condition === "branch") s.pr.head.ref = "stitch/other";
    if (condition === "base") s.config.base = sha("1");
    if (condition === "pending") s.pr.mergeable = null;
    await s.step();
    expect(s.writes).toEqual([]);
  }
  const s = sandbox(true);
  s.config.changedAtPush = true;
  expect((await s.step()).state).toBe("hold");
  expect(s.writes).toEqual(["POST git/commits"]);
});

test("stale heads, external failures, skipped jobs and new feedback prevent merge", async () => {
  for (const condition of [
    "base",
    "head",
    "run",
    "review",
    "job",
    "tree",
    "rerun",
    "external",
    "branch",
  ]) {
    const s = sandbox(true);
    await s.step();
    await s.step();
    s.runs.push(s.run(21));
    if (condition === "base") s.pr.base.sha = sha("3");
    if (condition === "head")
      s.config.onJobs = () => {
        s.pr.head.sha = sha("9");
      };
    if (condition === "run") s.runs[0].pull_requests[0].number++;
    if (condition === "review")
      s.config.onJobs = () => {
        s.config.changes = true;
      };
    if (condition === "job") s.config.job = "skipped";
    if (condition === "tree") s.config.merge = sha("3");
    if (condition === "rerun")
      s.config.onJobs = () => {
        s.runs[0].status = "queued";
      };
    if (condition === "external") s.config.external = true;
    if (condition === "branch") s.pr.head.ref = "stitch/not-reviewed";
    await s.step();
    expect(s.pr.merged).toBeFalse();
    expect(s.calls).toHaveLength(0);
  }
});

function withSibling(s: ReturnType<typeof sandbox>): API {
  const sibling = {
    ...s.pr,
    number: 24,
    created_at: "2026-01-01T00:00:00Z",
    head: { ...s.pr.head, ref: "stitch/other", sha: sha("7") },
  };
  return async (path, method, data) => {
    if (path.startsWith("pulls?state=open")) return [s.pr, sibling];
    if (path === "pulls/24") return sibling;
    if (path.startsWith("pulls/24/files?")) return s.api(path.replace("24", "23"));
    if (path.startsWith("actions/runs?") && path.includes(sibling.head.sha))
      return { workflow_runs: [] };
    return s.api(path, method, data);
  };
}

for (const gate of ["Loop", "scope"])
  test(`an original CI retry reserves only its PR while waiting for ${gate} admission`, async () => {
    const s = sandbox(true);
    await s.step();
    await s.step();
    s.runs.push(s.run(11, "failure"));
    const failed = await s.step(false);
    expect(failed.state).toBe("retryQueued");
    const api = withSibling(s);
    let blocked = true;
    class ScopeWorker extends Worker {
      protected override scope(_api: API, _repo: string, item: Batch["items"][number]) {
        return gate === "scope" && blocked && item.pr === 23
          ? ("manual" as const)
          : ("allow" as const);
      }
    }
    const worker = new ScopeWorker(s.boot().q, () => api, fetch, {
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "test",
    });
    const launches: number[][] = [];
    worker.launch = async (plan) => {
      launches.push(plan.items.map((item) => item.pr));
    };
    worker.loopAdmission = (_r, num) => gate === "scope" || num === 24;
    await worker.tick([repo]);
    expect(launches).toEqual([[24]]);
    expect(worker.findById(failed.id)).toEqual(failed);
    expect(projectRetry(worker.all(), worker)).toBeUndefined();
    expect(projectRetry(worker.all(), s.boot())?.id).toBe(failed.id);
    blocked = false;
    worker.loopAdmission = () => true;
    await worker.tick([repo]);
    expect(launches).toEqual([[24], [23]]);
  });

for (const requestState of ["ready", "reserved", "waiting for CI"])
  test(`a direct retry leaves independent work eligible when a review request is ${requestState}`, async () => {
    const s = sandbox(true);
    await s.step();
    await s.step();
    s.runs.push(s.run(11, "failure"));
    const retry = await s.step(false);
    expect(retry.state).toBe("retryQueued");
    const sibling = (number: number, id: string) => ({
      ...s.pr,
      number,
      created_at: "2026-01-01T00:00:00Z",
      head: { ...s.pr.head, ref: "stitch/other-" + number, sha: sha(id) },
    });
    const independent = sibling(24, "7");
    const priority = sibling(25, "8");
    const others = requestState === "reserved" ? [independent] : [independent, priority];
    const worker = s.boot();
    worker.client = () => async (path, method, data) => {
      if (path.startsWith("pulls?state=open")) return [s.pr, ...others];
      for (const p of others) {
        if (path === "pulls/" + p.number) return p;
        if (path.startsWith("pulls/" + p.number + "/files?"))
          return [{ filename: "src/style-" + p.number + ".css", patch: "+style" }];
        if (path.startsWith("pulls/" + p.number + "/reviews?")) return [];
        if (path.startsWith("actions/runs?") && path.includes(p.head.sha)) {
          if (p !== priority || requestState !== "waiting for CI") return { workflow_runs: [] };
          const pending = {
            ...s.run(20),
            status: "in_progress",
            conclusion: null,
            head_sha: p.head.sha,
            head_branch: p.head.ref,
            pull_requests: [{ number: p.number, head: p.head, base: p.base }],
          };
          return { total_count: 1, workflow_runs: [pending] };
        }
      }
      return s.api(path, method, data);
    };
    worker.loopAdmission = (_repo, num) => num !== 23;
    const form = new URLSearchParams({ action: "save", revision: "0", limit: "6", batchSize: "1" });
    expect(worker.controls.change(form, [repo])).toBe("save");
    const target = requestState === "reserved" ? s.pr : priority;
    const request = { repo, num: target.number, sha: target.head.sha };
    worker.requests.enqueue(request);
    await worker.tick([repo]);
    const ready = requestState === "ready";
    const chosen = ready ? priority : independent;
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].items).toEqual([{ pr: chosen.number, head_sha: chosen.head.sha }]);
    expect(worker.requests.pending(repo)).toEqual(ready ? [] : [request]);
    expect(worker.findById(retry.id)).toEqual(retry);
  });

test("a failed direct run sends the current corrected SHA to Opus and repeats CI on the same PR", async () => {
  const s = sandbox(true);
  await s.step();
  await s.step();
  s.runs.push(s.run(11, "failure"));
  expect((await s.step(false)).state).toBe("retryQueued");
  expect(s.calls).toHaveLength(0);
  await s.step();
  expect(s.calls[0]).toMatchObject({
    previous_pr: 23,
    attempt: 2,
    items: [{ pr: 23, head_sha: corrected }],
    ci_fix: { source_failures: [{ head_sha: corrected, run_id: 11 }] },
  });
  s.config.proposed = "repaired";
  s.config.resultTree = sha("3");
  expect((await s.step()).head).toBe(sha("2"));
  await s.step();
  expect(s.writes.slice(-2)).toEqual([
    "DELETE issues/23/labels/stitch-ci",
    "POST issues/23/labels",
  ]);
  s.runs.push(s.run(12));
  await s.step();
  expect((await s.step()).state).toBe("done");
  expect(s.calls).toHaveLength(1);
  expect(s.writes).not.toContain("POST pulls");
});

test("recovery validates the original branch and the dashboard associates the correction with its batch", async () => {
  const s = sandbox(true);
  const b = await s.step();
  const held = { ...b, state: "hold", message: "CI failed twice" };
  expect(await integrationReady(s.api, held)).toBeTrue();
  s.config.changes = true;
  expect(await integrationReady(s.api, held)).toBeFalse();
  const rows = classify(
    [corrected, sha("3")].map((sha) => ({ repo, num: 23, sha, state: "OPEN" }) as Row),
    [b],
  );
  expect(rows[0].batchId).toBe(b.id);
  expect(rows[1].batchId).toBeUndefined();
  expect(batchSummaries([b])[0]).toMatchObject({
    originalBranch: branch,
    items: [{ pr: 23, sha: source, finalSha: corrected }],
  });
});

test("the original PR gate requires all four Asaichi jobs from the right workflow, PR and base", async () => {
  const other = "asaichi-coffee";
  const run = {
    ...sandbox().run(35),
    head_repository: { full_name: fullName(other) },
    path: ".github/workflows/" + workflows[other],
  };
  const jobs = checks[other].map((name) => ({
    name,
    conclusion: "success",
    head_sha: source,
  }));
  const api: API = async (path) => (path.includes("/jobs?") ? { jobs } : { workflow_runs: [run] });
  const gate = () =>
    actionsGate(
      {
        repo: other,
        branch,
        sha: source,
        start: Date.now(),
        original: { after: 34, base, pr: 23 },
      },
      api,
    );
  expect((await gate()).state).toBe("green");
  jobs[2].head_sha = sha("9");
  expect((await gate()).state).toBe("blocked");
  jobs[2].head_sha = source;
  run.pull_requests[0].base.sha = sha("9");
  expect((await gate()).state).toBe("blocked");
});

test("actionsGate extracts failing jobs with its conclusion list, handles API errors, and rejects run PR mismatches", async () => {
  const baseRun = sandbox().run(40, "failure");
  const gate = (run: any, jobsApi: () => Promise<any>) =>
    actionsGate(
      {
        repo,
        branch,
        sha: source,
        start: Date.now(),
        original: { after: 39, base, pr: 23 },
      },
      async (path) => (path.includes("/jobs?") ? jobsApi() : { workflow_runs: [run] }),
    );

  const failed = await gate(baseRun, async () => ({
    jobs: [
      { name: "Cancelled", conclusion: "cancelled" },
      { name: "TimedOut", conclusion: "timed_out" },
      { name: "Startup", conclusion: "startup_failure" },
      { name: "ActionReq", conclusion: "action_required" },
    ],
  }));
  expect(failed).toMatchObject({
    state: "failed",
    detail: "Falló el workflow ci.yml en los jobs TimedOut, Startup, ActionReq.",
  });

  const apiError = await gate(baseRun, async () => {
    throw Error("GitHub 500");
  });
  expect(apiError).toMatchObject({
    state: "failed",
    detail: "Falló el workflow ci.yml.",
  });

  expect(matchesRunPR(baseRun, 23, base, source)).toBeTrue();
  for (const mismatch of [
    {
      ...baseRun,
      pull_requests: [{ number: 99, base: { ref: "develop", sha: base }, head: { sha: source } }],
    },
    {
      ...baseRun,
      pull_requests: [{ number: 23, base: { ref: "main", sha: base }, head: { sha: source } }],
    },
    {
      ...baseRun,
      pull_requests: [
        { number: 23, base: { ref: "develop", sha: sha("9") }, head: { sha: source } },
      ],
    },
    {
      ...baseRun,
      pull_requests: [{ number: 23, base: { ref: "develop", sha: base }, head: { sha: sha("9") } }],
    },
    { ...baseRun, pull_requests: undefined },
  ]) {
    expect(matchesRunPR(mismatch, 23, base, source)).toBeFalse();
    expect((await gate(mismatch, async () => ({ jobs: [] }))).state).toBe("blocked");
  }
});

test("a previously unrecognized workflow resumes the existing approved session even after a long outage", async () => {
  const s = sandbox();
  s.config.workflow = workflow.replace("== github.repository", "!= github.repository");
  const held = await s.step();
  expect(held.message).toContain("configuración de CI");
  held.started -= 9000000;
  s.boot().save(held, "waiting", held.message);
  s.config.workflow = workflow;
  await s.boot().tick([repo]);
  expect(s.latest()).toMatchObject({
    state: "awaiting",
    started: held.started,
    session: held.session,
  });
  await s.step();
  await s.step();
  expect(s.latest().direct?.ci).toBeDefined();
  expect(s.writes).toEqual(["POST issues/23/labels"]);
  expect(s.calls).toHaveLength(0);
});

test("a cancelled original gets one fresh CI request without repeating its routine", async () => {
  const s = sandbox();
  Object.assign(s.pr.base, { repo: s.pr.head.repo });
  await s.step();
  await s.step();
  s.config.hostedJob = { status: "completed", conclusion: "cancelled" };
  s.runs.push(s.run(11, "cancelled"));
  expect((await s.step()).direct?.ci?.after).toBe(11);
  await s.step();
  s.runs.push(s.run(12, "timed_out"));
  await s.step();
  expect(s.writes.filter((w) => w === "POST issues/23/labels")).toHaveLength(2);
  expect(s.pr.merged).toBeFalse();
  expect(s.calls).toHaveLength(0);
  expect(s.boot().canRetryCI(s.latest())).toBeTrue();
});

test("a verified interrupted source is only a cursor for new CI after review", async () => {
  const s = sandbox();
  s.runs.push({ ...s.run(11, "cancelled"), actor: { login: "franprince" } });
  s.config.hostedJob = { status: "completed", conclusion: "cancelled" };
  expect((await s.step()).reviewVerdict).toBe("ok");
  expect((await s.step()).direct?.ci?.after).toBe(11);
  expect(s.writes).toEqual(["POST issues/23/labels"]);
  await s.step();
  expect(s.pr.merged).toBeFalse();
  s.runs.push(s.run(12));
  expect((await s.step()).state).toBe("closing");
  expect(s.calls).toHaveLength(0);
});

test("source cancellation with failed steps or a different PR cannot release a routine", async () => {
  for (const invalid of ["owner", "pr", "job", "step", "pc"]) {
    const s = sandbox();
    const run = { ...s.run(11, "cancelled"), actor: { login: "franprince" } };
    if (invalid === "owner") run.actor.login = "other";
    if (invalid === "pr") run.pull_requests = [];
    s.runs.push(run);
    s.config.hostedJob = { status: "completed", conclusion: "cancelled" };
    if (invalid === "job") s.config.hostedJob.run_id = 10;
    if (invalid === "step") s.config.hostedJob.steps = [{ conclusion: "failure" }];
    if (invalid === "pc") s.config.hostedJob.labels = ["stitch-pc-11"];
    expect((await s.step()).state).toBe("hold");
    expect(s.writes).toEqual([]);
    expect(s.calls).toEqual([]);
  }
});

test("scope repair dispatch avoids duplicate GitHub fetches and strips transient handoff state", async () => {
  for (const mode of ["standard", "conflict", "recovery", "queued"] as const) {
    const s = await rejectedLoop(mode === "recovery", mode === "conflict");
    if (mode === "queued") {
      const w = s.boot();
      const integration: Batch = {
        id: "backup",
        repo,
        base_sha: base,
        head: sha("6"),
        pr: 333,
        started: Date.now(),
        session: "verified",
        reviewVerdict: "ok",
        pc: { run: 42, attempt: 1, checkIds: [2] },
        recoveryChecked: Date.now(),
        attempt: 1,
        state: "waiting",
        items: [{ pr: 332, head_sha: sha("7"), paths: ["src/demo.ts"] }],
      };
      w.save(integration, "waiting", pcWait);
      w.q.db.run("UPDATE pr_eligibility SET updated=0");
      await w.tick([repo]);
      expect(s.calls).toEqual([]);
      w.save(integration, "done");
    }
    s.reads.length = 0;
    const w = s.boot();
    await w.tick([repo]);
    expect(s.calls).toHaveLength(1);
    const count = (pred: (p: string) => boolean) => s.reads.filter(pred).length;
    expect(count((p) => p === "pulls/23")).toBe(2);
    expect(count((p) => p.startsWith("pulls/23/files"))).toBe(1);
    expect(count((p) => p.startsWith("actions/runs?"))).toBe(2);
    expect(count((p) => p.startsWith("pulls/23/reviews?"))).toBe(2);
    expect(count((p) => p.startsWith("contents/.github/workflows/ci.yml"))).toBe(1);
    expect(count((p) => p === `compare/${base}...${source}?per_page=1`)).toBe(1);
    expect(count((p) => p === `compare/${sha("1")}...${base}?per_page=1`)).toBe(
      mode === "conflict" ? 1 : 0,
    );
    expect(s.reads.length).toBeLessThanOrEqual(mode === "conflict" ? 13 : 12);
    const rows = w.q.db.query("SELECT data FROM batches").all() as { data: string }[];
    for (const row of rows) expect(row.data).not.toContain("verifiedScopeRepair");
  }
});

test("direct Worker.launch without a verified scope repair handoff runs full validation and re-checks PR state after reading files", async () => {
  const plainPlan = {
    repo,
    base_sha: base,
    items: [{ pr: 23, head_sha: source, branch, paths: ["src/style.css"], lines: 2 }],
    scopeRepair: {
      finding: { head: source, evidence: sha("0"), reason: "stale placeholder" },
      alternative: false,
    },
  };

  const s = await rejectedLoop();
  s.reads.length = 0;
  const w = s.boot();
  await w.launch(plainPlan);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0].scope_finding).toBe("missing validation");
  expect(s.reads.filter((p) => p === "pulls/23")).toHaveLength(2);
  expect(s.reads.filter((p) => p.startsWith("pulls/23/files"))).toHaveLength(1);
  expect(s.reads.filter((p) => p.startsWith("pulls/23/reviews?"))).toHaveLength(1);
  expect(s.reads.filter((p) => p.startsWith("actions/runs?"))).toHaveLength(1);
  expect(s.reads.filter((p) => p.startsWith("contents/.github/workflows/ci.yml"))).toHaveLength(1);
  const rows = w.q.db.query("SELECT data FROM batches").all() as { data: string }[];
  for (const row of rows) expect(row.data).not.toContain("verifiedScopeRepair");

  const blocked = await rejectedLoop();
  blocked.config.changes = true;
  blocked.reads.length = 0;
  await blocked.boot().launch(plainPlan);
  expect(blocked.calls).toEqual([]);
  expect(blocked.reads.filter((p) => p === "pulls/23")).toHaveLength(2);
});

test("Worker.launch rejects foreign, forged, and mutated verified scope repair state when changes are requested", async () => {
  type LaunchPlan = Parameters<Worker["launch"]>[0];
  const donor = await rejectedLoop();
  const foreignPlan: LaunchPlan | undefined = await donor.boot().plan(repo);
  expect(foreignPlan?.scopeRepair).toBeDefined();
  if (!foreignPlan?.scopeRepair) throw Error("expected scope repair plan");

  // 1. A plan verified by another Worker instance must not bypass changesRequested.
  const blockedForeign = await rejectedLoop();
  blockedForeign.config.changes = true;
  blockedForeign.reads.length = 0;
  await blockedForeign.boot().launch(foreignPlan);
  expect(blockedForeign.calls).toEqual([]);
  expect(blockedForeign.reads.filter((p) => p.startsWith("pulls/23/reviews?"))).toHaveLength(1);

  // 2. An externally forged verifiedScopeRepair payload on a plan must be ignored.
  const blockedForged = await rejectedLoop();
  blockedForged.config.changes = true;
  blockedForged.reads.length = 0;
  const forgedPlan = Object.assign(
    {
      repo,
      base_sha: base,
      items: [{ pr: 23, head_sha: source, branch, paths: ["src/style.css"], lines: 2 }],
      scopeRepair: foreignPlan.scopeRepair,
    },
    {
      verifiedScopeRepair: {
        item: { pr: 23, head_sha: source, branch, paths: ["src/style.css"], lines: 2 },
        finding: foreignPlan.scopeRepair.finding,
        alternative: false,
      },
    },
  );
  await blockedForged.boot().launch(forgedPlan);
  expect(blockedForged.calls).toEqual([]);
  expect(blockedForged.reads.filter((p) => p.startsWith("pulls/23/reviews?"))).toHaveLength(1);

  // 3. Mutating an internally verified plan (PR/commit mismatch) must force re-validation.
  const mutated = await rejectedLoop();
  const w = mutated.boot();
  const ownPlan: LaunchPlan | undefined = await w.plan(repo);
  expect(ownPlan?.scopeRepair).toBeDefined();
  if (!ownPlan?.scopeRepair) throw Error("expected own scope repair plan");
  mutated.config.changes = true;
  ownPlan.items[0].head_sha = sha("9");
  await w.launch(ownPlan);
  expect(mutated.calls).toEqual([]);
});

test("Worker.launch revalidates mutable controls when changes are requested between plan and launch on the same worker", async () => {
  type LaunchPlan = Parameters<Worker["launch"]>[0];
  const s = await rejectedLoop();
  const w = s.boot();
  const plan: LaunchPlan | undefined = await w.plan(repo);
  expect(plan?.scopeRepair).toBeDefined();
  if (!plan?.scopeRepair) throw Error("expected scope repair plan");

  s.config.changes = true;
  s.reads.length = 0;
  await w.launch(plan);
  expect(s.calls).toEqual([]);
  expect(s.reads.filter((p) => p === "pulls/23")).toHaveLength(2);
  expect(s.reads.filter((p) => p.startsWith("pulls/23/reviews?"))).toHaveLength(1);
});

test("automatic dispatch revalidates mutable controls when changes are requested after planning", async () => {
  for (const mutation of ["changes", "auto_merge", "source_ci"] as const) {
    const s = await rejectedLoop();
    const w = s.boot();
    const originalLaunch = w.launch.bind(w);
    let launched = false;
    w.launch = async (plan, failed) => {
      launched = true;
      if (mutation === "changes") s.config.changes = true;
      if (mutation === "auto_merge") s.pr.auto_merge = true;
      if (mutation === "source_ci") s.runs.push(s.run(99, "failure"));
      return originalLaunch(plan, failed);
    };
    s.reads.length = 0;
    await w.tick([repo]);
    expect(launched).toBeTrue();
    expect(s.calls).toEqual([]);
    expect(s.reads.filter((p) => p === "pulls/23")).toHaveLength(2);
    expect(s.reads.filter((p) => p.startsWith("pulls/23/reviews?"))).toHaveLength(2);
    expect(s.reads.filter((p) => p.startsWith("actions/runs?"))).toHaveLength(2);
  }
});

test("verified scope repair launch revalidates pull-object eligibility guards after planning", async () => {
  for (const mutation of ["merged", "rejection_label", "draft", "conflict_snapshot"] as const) {
    const s = await rejectedLoop();
    const w = s.boot();
    const originalLaunch = w.launch.bind(w);
    let launched = false;
    w.launch = async (plan, failed) => {
      launched = true;
      if (mutation === "merged") s.pr.merged = true;
      if (mutation === "rejection_label") s.pr.labels = [{ name: "stitch:rejected" }];
      if (mutation === "draft") s.pr.draft = true;
      if (mutation === "conflict_snapshot") {
        s.pr.mergeable = false;
        s.pr.mergeable_state = "dirty";
      }
      return originalLaunch(plan, failed);
    };
    s.reads.length = 0;
    await w.tick([repo]);
    expect(launched).toBeTrue();
    expect(s.calls).toEqual([]);
    expect(s.reads.filter((p) => p === "pulls/23")).toHaveLength(2);
  }
});

test("scope repair launch checks develop after fetching evidence and aborts if develop advances", async () => {
  const s = await rejectedLoop();
  const evidencePath = `compare/${base}...${source}?per_page=1`;
  let advanced = false;
  s.config.onRead = async (path) => {
    if (path !== evidencePath) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.config.base = sha("9");
    advanced = true;
  };
  s.reads.length = 0;
  await s.boot().tick([repo]);
  expect(advanced).toBeTrue();
  expect(s.calls).toEqual([]);
  const evidenceIndex = s.reads.lastIndexOf(evidencePath);
  const developIndex = s.reads.lastIndexOf("branches/develop");
  expect(evidenceIndex).toBeGreaterThanOrEqual(0);
  expect(developIndex).toBeGreaterThan(evidenceIndex);
});

test("direct Worker.launch re-checks PR state after reading files and aborts if auto_merge is enabled during file reads", async () => {
  const plainPlan = {
    repo,
    base_sha: base,
    items: [{ pr: 23, head_sha: source, branch, paths: ["src/style.css"], lines: 2 }],
    scopeRepair: {
      finding: { head: source, evidence: sha("0"), reason: "stale placeholder" },
      alternative: false,
    },
  };
  const s = await rejectedLoop();
  let enabledAutoMerge = false;
  s.config.onRead = (path) => {
    if (!path.startsWith("pulls/23/files")) return;
    s.pr.auto_merge = true;
    enabledAutoMerge = true;
  };
  s.reads.length = 0;
  await s.boot().launch(plainPlan);
  expect(enabledAutoMerge).toBeTrue();
  expect(s.calls).toEqual([]);
  const filesIndex = s.reads.findIndex((p) => p.startsWith("pulls/23/files"));
  const pullAfterFilesIndex = s.reads.lastIndexOf("pulls/23");
  expect(filesIndex).toBeGreaterThanOrEqual(0);
  expect(pullAfterFilesIndex).toBeGreaterThan(filesIndex);
});

test("deferred scope waits for CI and re-checks PR state after reading files and does not publish scope-repair eligibility if auto_merge is enabled during file reads", async () => {
  const s = await rejectedLoop();
  const w = s.boot();
  const integration: Batch = {
    id: "backup",
    repo,
    base_sha: base,
    head: sha("6"),
    pr: 333,
    started: Date.now(),
    session: "verified",
    reviewVerdict: "ok",
    pc: { run: 42, attempt: 1, checkIds: [2] },
    recoveryChecked: Date.now(),
    attempt: 1,
    state: "waiting",
    items: [{ pr: 332, head_sha: sha("7"), paths: ["src/demo.ts"] }],
  };
  w.save(integration, "waiting", pcWait);
  w.q.db.run("UPDATE pr_eligibility SET updated=0");
  let enabledAutoMerge = false;
  s.config.onRead = (path) => {
    if (!path.startsWith("pulls/23/files")) return;
    s.pr.auto_merge = true;
    enabledAutoMerge = true;
  };
  s.reads.length = 0;
  await w.tick([repo]);
  expect(enabledAutoMerge).toBeFalse();
  w.save(integration, "done");
  await w.tick([repo]);
  expect(enabledAutoMerge).toBeTrue();
  expect(s.calls).toEqual([]);
  const eligibility = s
    .boot()
    .eligibility()
    .get(repo + ":23:" + source);
  expect(eligibility?.status).not.toBe("eligible");
  expect(eligibility?.status === "waiting" ? eligibility.reason : undefined).not.toBe(
    "scope-repair",
  );
  const filesIndex = s.reads.findIndex((p) => p.startsWith("pulls/23/files"));
  const pullAfterFilesIndex = s.reads.lastIndexOf("pulls/23");
  expect(filesIndex).toBeGreaterThanOrEqual(0);
  expect(pullAfterFilesIndex).toBeGreaterThan(filesIndex);
});

test("createVerifiedCommit validates sha, tree, parent count, and ordered parent SHAs", async () => {
  const parents = [source, base];
  const valid = {
    sha: corrected,
    tree: { sha: tree },
    parents: parents.map((p) => ({ sha: p })),
  };
  let response: any = valid;
  const api: API = async (path, method, data) => {
    expect(path).toBe("git/commits");
    expect(method).toBe("POST");
    expect(data).toEqual({ message: "test commit", tree, parents });
    return response;
  };
  expect(await createVerifiedCommit(api, "test commit", tree, parents)).toBe(corrected);
  for (const invalid of [
    { ...valid, sha: "not-a-sha" },
    { ...valid, tree: { sha: sha("9") } },
    { ...valid, parents: [{ sha: source }] },
    { ...valid, parents: [{ sha: base }, { sha: source }] },
    { ...valid, parents: [undefined, { sha: base }] },
  ]) {
    response = invalid;
    expect(await createVerifiedCommit(api, "test commit", tree, parents)).toBeUndefined();
  }
});

test("an admitted project selection reaches the existing CI gate without another reviewer", async () => {
  for (const path of ["src/style.css", "src/server/soundtrack.ts"])
    for (const changed of [false, true]) {
      const s = sandbox(false, { fromLoop: true });
      const w = new ApprovedWorker(new Queue(), () => s.api, fetch, {});
      w.loopSelected = (r, n, sha, live) =>
        r === repo && n === 23 && sha === source && live === base;
      if (changed) s.config.mergedHead = corrected;
      await w.launch({
        repo,
        base_sha: base,
        items: [{ pr: 23, branch, head_sha: source, paths: [path], lines: 2 }],
      });
      const [b] = w.all();
      expect(b.state).toBe(changed ? "superseded" : "checking");
      expect(s.writes).toEqual([]);
      if (changed) {
        expect(b.selectionProof).toBeUndefined();
        expect(b.pr).toBeUndefined();
        expect(w.findHeld([repo])).toEqual([]);
      } else {
        expect(b.pr).toBe(23);
        expect(b.head).toBe(source);
        expect(b.review).toBeUndefined();
        expect(batchSummaries([b])[0].selected).toBeTrue();
        expect(approvedBatch(b)).toBeTrue();
        expect(approvedBatch({ ...b, base_sha: corrected })).toBeFalse();
        expect(
          approvedBatch({ ...b, items: [{ ...b.items[0], head_sha: corrected }] }),
        ).toBeFalse();
        await w.step(b);
        expect(s.writes).toContain("POST issues/23/labels");
        expect(s.pr.merged).toBeFalse();
      }
    }
});

test("a direct CI retry reserves its source even after the PR head changes", async () => {
  const s = sandbox(true);
  await s.step();
  await s.step();
  s.runs.push(s.run(11, "failure"));
  const retry = await s.step(false);
  expect(retry.state).toBe("retryQueued");
  s.pr.head.sha = sha("7");
  const worker = s.boot();
  expect(await worker.plan(repo)).toBeUndefined();
  expect(worker.findById(retry.id)).toEqual(retry);
});

test("a confirmed failed PC replacement clears the old refusal and leaves siblings eligible", async () => {
  const s = fallback(true);
  Object.assign(s.oldRun, { status: "completed", conclusion: "failure" });
  s.config.hostedJob = {
    runner_id: 33,
    labels: ["stitch-pc-12"],
    steps: [{ conclusion: "failure" }],
  };
  s.config.job = "failure";
  const retry = await s.step(false);
  expect(retry.state).toBe("retryQueued");
  expect(retry.pc).toBeUndefined();
  // A restart can also load a retry written before this fix.
  const worker = s.boot();
  worker.save(
    { ...retry, pc: { run: 11, attempt: 1, checkIds: [44] } },
    "retryQueued",
    retry.message,
  );
  worker.client = () => withSibling(s);
  worker.loopAdmission = (_r, num) => num !== 23;
  worker.controls.change(
    new URLSearchParams({ action: "save", revision: "0", limit: "6", batchSize: "1" }),
    [repo],
  );
  const launches: number[][] = [];
  worker.launch = async (plan) => {
    launches.push(plan.items.map((i) => i.pr));
  };
  await worker.tick([repo]);
  expect(launches).toEqual([[24]]);
  expect(worker.findById(retry.id)).toMatchObject({ state: "retryQueued", pr: 23 });
  expect(worker.findById(retry.id)?.pc).toBeUndefined();
});

test("a live run between CI reads restores retry priority on the dashboard", async () => {
  const s = sandbox(true);
  await s.step();
  await s.step();
  s.runs.push(s.run(11, "failure"));
  const retry = await s.step(false);
  const worker = s.boot();
  const api = withSibling(s);
  let reads = 0;
  worker.client = () => async (path, method, data) => {
    if (path.startsWith("actions/runs?") && path.includes(s.pr.head.sha) && ++reads === 2)
      return {
        total_count: 1,
        workflow_runs: [{ ...s.run(12), status: "in_progress", conclusion: null }],
      };
    return api(path, method, data);
  };
  worker.loopAdmission = (_repo, num) => num !== 23;
  const launches: number[] = [];
  worker.launch = async (plan) => {
    launches.push(...plan.items.map((item) => item.pr));
  };
  await worker.tick([repo]);
  expect(reads).toBe(2);
  expect(launches).toEqual([]);
  expect(projectRetry(worker.all(), worker)?.id).toBe(retry.id);
  await worker.tick([repo]);
  expect(launches).toEqual([24]);
  expect(projectRetry(worker.all(), worker)).toBeUndefined();
});
