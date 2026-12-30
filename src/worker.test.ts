import { expect, test } from "bun:test";
import { eligible, reviewable, writablePR } from "./candidate";
import { evaluateEligibility } from "./eligibility";
import { ApprovedWorker } from "./fixtures/approved-worker";
import { Queue, targets } from "./queue";
import { sweepFeedback } from "./stitch";
import { type Batch, resultError, status } from "./worker";

const repo = "nihongo-renshuu";
const batch = (): Batch => ({
  repo,
  id: "abc",
  base_sha: "base",
  state: "checking",
  started: Date.now(),
  head: "head",
  pr: 3,
  attempt: 1,
  items: [
    { pr: 1, head_sha: "one", paths: ["src/a.ts"] },
    { pr: 2, head_sha: "two", paths: ["src/b.ts"] },
  ],
});
const pull = (sha: string, ref = "stitch/feature") => ({
  state: "open",
  draft: false,
  base: { ref: "develop" },
  head: { sha, ref, repo: { full_name: "franprince/" + repo } },
});
const check = {
  app: { id: 15368 },
  name: "Verify",
  conclusion: "success",
  status: "completed",
};
test("a completed sibling leaves another exact queued recovery eligible for Loop", () => {
  const w = new ApprovedWorker(new Queue());
  const parent = batch();
  parent.recovery = [
    { pr: 1, sha: "one", status: "sent", next: "first", reason: "sent" },
    { pr: 2, sha: "two", status: "queued", reason: "queued" },
  ];
  w.save(parent, "recovering");
  w.save({ ...batch(), id: "first", items: [parent.items[0]] }, "done");
  expect(w.currentLoopHold(parent)).toBeFalse();
  expect(w.currentLoopHold(parent, 1)).toBeFalse();
  expect(w.currentLoopHold(parent, 2)).toBeTrue();
  expect(w.currentLoopHold({ ...parent, recovery: parent.recovery.slice(1) }, 2)).toBeFalse();
  w.save({ ...batch(), id: "second", items: [parent.items[1]] }, "awaiting");
  expect(w.currentLoopHold(parent, 2)).toBeFalse();
});

test("only develop and exact source commits", () => {
  expect(new Set(Object.values(targets))).toEqual(new Set(["develop"]));
  expect(eligible({ ...pull("one"), base: { ref: "main" } }, repo, "one")).toBeFalse();
  expect(eligible(pull("stale"), repo, "one")).toBeFalse();
});
test("writablePR enforces number, eligibility, merged mode, auto_merge and rejection labels", () => {
  const base = { ...pull("one"), number: 7, merged: false, auto_merge: null, labels: [] };
  expect(writablePR(base, repo, 7, "one")).toBeTrue();
  expect(writablePR({ ...base, number: 8 }, repo, 7, "one")).toBeFalse();
  expect(writablePR({ ...base, draft: true }, repo, 7, "one")).toBeFalse();
  expect(writablePR({ ...base, merged: true }, repo, 7, "one")).toBeFalse();
  expect(writablePR({ ...base, merged: undefined }, repo, 7, "one")).toBeFalse();
  expect(
    writablePR({ ...base, merged: undefined }, repo, 7, "one", { strictMerged: false }),
  ).toBeTrue();
  expect(
    writablePR({ ...base, merged: true }, repo, 7, "one", { strictMerged: false }),
  ).toBeFalse();
  expect(writablePR({ ...base, auto_merge: {} }, repo, 7, "one")).toBeFalse();
  expect(writablePR({ ...base, labels: [{ name: "rejected" }] }, repo, 7, "one")).toBeFalse();
});
test("reject unexpected files, parent, blocked verdict and risky paths", () => {
  const c = {
    parents: [{ sha: "base" }],
    commit: { message: "Stitch-Result: abc ok" },
    files: ["src/a.ts", "src/b.ts"].map((filename) => ({
      filename,
      patch: "+",
    })),
    stats: { total: 5 },
  };
  expect(resultError(batch(), c)).toBeUndefined();
  expect(resultError(batch(), { ...c, stats: { total: 2500 } })).toBeUndefined();
  expect(resultError(batch(), { ...c, stats: { total: 2501 } })).toContain("2500");
  expect(resultError(batch(), { ...c, parents: [{ sha: "wrong" }] })).toBeString();
  expect(resultError(batch(), { ...c, files: c.files.slice(1) })).toBeString();
  expect(
    resultError(batch(), {
      ...c,
      commit: { message: "Stitch-Result: abc blocked" },
    }),
  ).toBeString();
  for (const f of [
    "src/auth/secret.ts",
    "src/../a.ts",
    ".github/workflows/ci.yml",
    "apps/a/package.json",
  ])
    expect(reviewable(f)).toBeFalse();
});
test("no passing by omission or spoofed checks", () => {
  expect(status(repo, [])).toBe("waiting");
  expect(status(repo, [{ ...check, app: { id: 1 } }])).toBe("waiting");
  expect(status(repo, [{ ...check, conclusion: "skipped" }])).toBe("waiting");
  expect(status(repo, [check])).toBe("green");
});
test("merge exact head, confirm merge and close only unchanged sources", async () => {
  let merged = false;
  const calls: string[] = [];
  const w = new ApprovedWorker(new Queue(), () => async (path, method, data) => {
    if (method) {
      calls.push(path);
      if (method === "PUT") {
        expect(data).toEqual({ sha: "head", merge_method: "squash" });
        merged = true;
        return { merged };
      }
      return {};
    }
    if (path === "pulls/3")
      return {
        ...pull("head", "claude/stitch-abc"),
        merged,
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path === "pulls/1") return pull("one");
    if (path === "pulls/2") return pull(merged ? "changed" : "two");
    if (path.startsWith("branches")) return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path.includes("check-runs")) return { check_runs: [check], total_count: 1 };
    if (path.includes("reviews")) return [];
    throw Error(path);
  });
  const b = batch();
  await w.step(b);
  expect(b.state).toBe("closing");
  await w.step(b);
  expect(b.state).toBe("done");
  expect(calls).toEqual(["pulls/3/merge", "pulls/1"]);
});

test("Stitch context only after merge, deduplicated by batch", async () => {
  const b = batch(),
    q = new Queue(),
    w = new ApprovedWorker(q);
  const calls: string[] = [];
  const mock = (async (url: string, options: any) => {
    calls.push(url);
    if (options.method === "POST") {
      expect(JSON.parse(options.body).data).toContain("develop");
      return Response.json({});
    }
    return Response.json({
      tasks: [
        {
          name: "task",
          artifacts: [
            {
              pullRequest: {
                url: "https://github.com/franprince/nihongo-renshuu/pull/1",
              },
            },
          ],
        },
      ],
    });
  }) as unknown as typeof fetch;
  w.save(b, "checking");
  await sweepFeedback(q.db, [repo], () => "test", "mock", { request: mock });
  expect(calls).toHaveLength(0);
  w.save(b, "done");
  await sweepFeedback(q.db, [repo], () => "test", "mock", { request: mock });
  await sweepFeedback(q.db, [repo], () => "test", "mock", { request: mock });
  expect(calls).toHaveLength(2);
});
test("stale source blocks a green merge before any mutation", async () => {
  const w = new ApprovedWorker(new Queue(), () => async (path, method) => {
    if (method) throw Error("unexpected mutation");
    if (path === "pulls/3") return pull("head", "claude/stitch-abc");
    if (path === "branches/develop") return { commit: { sha: "base" } };
    return pull("changed");
  });
  const b = batch();
  await w.step(b);
  expect(b.state).toBe("hold");
});
test("failed check schedules one reconstruction, second failure stops", async () => {
  const calls: { previous_pr: number }[] = [];
  let candidate = "abc";
  const w = new ApprovedWorker(
    new Queue(),
    () => async (path) => {
      if (path === "pulls/3" || path === "pulls/4")
        return pull("head", "claude/stitch-" + candidate);
      if (path.includes("/reviews?")) return [];
      if (path === "branches/develop") return { commit: { sha: "base" } };
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.startsWith("commits")) return { check_runs: [{ ...check, conclusion: "failure" }] };
      return pull(path === "pulls/1" ? "one" : "two");
    },
    (async (_url: string, opts: RequestInit) => {
      calls.push(JSON.parse(JSON.parse(String(opts.body)).text));
      return Response.json({ claude_code_session_id: "cse_retry" });
    }) as typeof fetch,
    {
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "test",
    },
  );
  const b = batch();
  w.save(b, "checking");
  w.loopAdmission = () => false;
  await w.step(b);
  expect(w.findById(b.id)?.state).toBe("retryQueued");
  expect(w.findById(b.id)?.reason).toEqual({
    code: "ci_retry_queued",
    params: { detail: "Verify" },
  });
  expect(w.supersededPRs(repo).has(3)).toBeFalse();
  expect(calls).toHaveLength(0);
  w.loopAdmission = () => true;
  // A failure to persist the replacement must roll back supersession.
  w.q.db.run(`CREATE TEMP TRIGGER fail_retry BEFORE INSERT ON batches WHEN NEW.id != 'abc'
    BEGIN SELECT RAISE(ABORT,'retry write failed'); END`);
  await expect(w.step(w.findById(b.id)!)).rejects.toThrow("retry write failed");
  expect(w.findById(b.id)?.state).toBe("retryQueued");
  expect(calls).toHaveLength(0);
  w.q.db.run("DROP TRIGGER fail_retry");
  await w.step(w.findById(b.id)!);
  expect(w.findById(b.id)?.state).toBe("superseded");
  expect(w.all()[0]).toMatchObject({ attempt: 2, previous_pr: 3, state: "awaiting" });
  expect(calls).toMatchObject([{ previous_pr: 3 }]);
  const second = w.all()[0];
  candidate = second.id;
  second.pr = 4;
  second.head = "head";
  w.save(second, "checking");
  await w.step(second);
  expect(second.state).toBe("hold");
  expect(second.reason?.code).toBe("ci_failed_twice");
  expect(calls).toHaveLength(1);
});
test("source extensions do not depend on a repository exception", () => {
  expect(reviewable("helper/bvd/render.py")).toBeTrue();
  expect(reviewable("extension/manifest.json")).toBeFalse();
});
test("external fork workflow runs cannot bypass failing batch CI or block passing batch merges", async () => {
  const spoty = "spoty-stats";
  const now = Date.now();
  const spotyPull = (sha: string, ref = "stitch/feature") => ({
    state: "open",
    draft: false,
    base: { ref: "develop" },
    head: { sha, ref, repo: { full_name: "franprince/" + spoty } },
  });
  const spotyBatch = (): Batch => ({
    repo: spoty,
    id: "abc",
    base_sha: "base",
    state: "checking",
    started: now,
    head: "head",
    pr: 7,
    attempt: 1,
    items: [{ pr: 1, head_sha: "one", paths: ["src/a.ts"] }],
  });
  const workflowPath = ".github/workflows/deployment-persistence.yml";

  // 1. Failing same-repo batch run (id: 200) + newer passing fork run (id: 201)
  //    -> Worker.step must NOT call PUT pulls/7/merge.
  const bypassWrites: string[] = [];
  const bypassWorker = new ApprovedWorker(new Queue(), () => async (path, method) => {
    if (method) bypassWrites.push(method + " " + path);
    if (path === "pulls/7")
      return {
        ...spotyPull("head", "claude/stitch-abc"),
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path === "pulls/1") return spotyPull("one");
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [
          {
            id: 200,
            created_at: new Date(now).toISOString(),
            head_sha: "head",
            head_branch: "claude/stitch-abc",
            head_repository: { full_name: "franprince/" + spoty },
            pull_requests: [
              {
                number: 7,
                base: { ref: "develop" },
                head: { ref: "claude/stitch-abc" },
              },
            ],
            event: "pull_request",
            status: "completed",
            conclusion: "failure",
            path: workflowPath,
          },
          {
            id: 201,
            created_at: new Date(now).toISOString(),
            head_sha: "head",
            head_branch: "claude/stitch-abc",
            head_repository: { full_name: "external-fork/" + spoty },
            pull_requests: [],
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            path: workflowPath,
          },
        ],
      };
    if (path.includes("/jobs?"))
      return {
        jobs: [{ name: "verify", head_sha: "head", conclusion: "success" }],
      };
    if (path.includes("reviews")) return [];
    throw Error("unexpected path: " + path);
  });
  const failing = spotyBatch();
  await bypassWorker.step(failing);
  expect(bypassWrites).toEqual([]);
  expect(failing.state).toBe("hold");

  // 2. Passing same-repo batch run (id: 202) + newer cancelled fork run (id: 203)
  //    -> Worker.step must ignore run 203 and merge PR #7.
  const mergeWrites: any[] = [];
  const mergeWorker = new ApprovedWorker(new Queue(), () => async (path, method, data) => {
    if (method) {
      mergeWrites.push([method, path, data]);
      return { merged: true };
    }
    if (path === "pulls/7")
      return {
        ...spotyPull("head", "claude/stitch-abc"),
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path === "pulls/1") return spotyPull("one");
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [
          {
            id: 202,
            created_at: new Date(now).toISOString(),
            head_sha: "head",
            head_branch: "claude/stitch-abc",
            head_repository: { full_name: "franprince/" + spoty },
            pull_requests: [
              {
                number: 7,
                base: { ref: "develop" },
                head: { ref: "claude/stitch-abc" },
              },
            ],
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            path: workflowPath,
          },
          {
            id: 203,
            created_at: new Date(now).toISOString(),
            head_sha: "head",
            head_branch: "claude/stitch-abc",
            head_repository: { full_name: "external-fork/" + spoty },
            pull_requests: [],
            event: "pull_request",
            status: "completed",
            conclusion: "cancelled",
            path: workflowPath,
          },
        ],
      };
    if (path === "actions/runs/202/jobs?per_page=100")
      return {
        jobs: [{ name: "verify", head_sha: "head", conclusion: "success" }],
      };
    if (path.includes("reviews")) return [];
    throw Error("unexpected path: " + path);
  });
  const passing = spotyBatch();
  await mergeWorker.step(passing);
  expect(mergeWrites).toEqual([["PUT", "pulls/7/merge", { sha: "head", merge_method: "squash" }]]);
  expect(passing.state).toBe("closing");
});

function workerWithReviews(
  reviewsForPage: (page: number) => any,
  env: Record<string, string | undefined> = {},
) {
  let merged = false;
  const reviewPaths: string[] = [];
  const w = new ApprovedWorker(
    new Queue(),
    () => async (path, method) => {
      if (method === "PUT") {
        merged = true;
        return { merged: true };
      }
      if (method) return {};
      if (path === "pulls/3")
        return {
          ...pull("head", "claude/stitch-abc"),
          merged,
          mergeable: true,
          mergeable_state: "clean",
        };
      if (path === "pulls/1") return pull("one");
      if (path === "pulls/2") return pull("two");
      if (path.startsWith("branches")) return { commit: { sha: "base" } };
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.includes("check-runs")) return { check_runs: [check], total_count: 1 };
      if (path.startsWith("pulls/3/reviews?")) {
        reviewPaths.push(path);
        const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
        return reviewsForPage(page);
      }
      throw Error(path);
    },
    fetch,
    env,
  );
  return { w, reviewPaths, isMerged: () => merged };
}

test("ignore untrusted NONE change-request reviews in Worker.step", async () => {
  const { w, isMerged } = workerWithReviews(() => [
    {
      id: 1001,
      state: "CHANGES_REQUESTED",
      author_association: "NONE",
      user: { id: 999999, login: "external-user" },
    },
  ]);
  const b = batch();
  await w.step(b);
  expect(b.state).toBe("closing");
  expect(isMerged()).toBeTrue();
});

test("halt Worker.step on active CHANGES_REQUESTED from authorized maintainers or configured owner", async () => {
  for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    const { w, isMerged } = workerWithReviews(() => [
      {
        id: 2001,
        state: "CHANGES_REQUESTED",
        author_association: association,
        user: { id: 42, login: "maintainer" },
      },
    ]);
    const b = batch();
    await w.step(b);
    expect(b.state).toBe("hold");
    expect(b.message).toBe("Review required");
    expect(isMerged()).toBeFalse();
  }

  const { w, isMerged } = workerWithReviews(
    () => [
      {
        id: 2002,
        state: "CHANGES_REQUESTED",
        author_association: "NONE",
        user: { id: 777, login: "configured-owner" },
      },
    ],
    { DASHBOARD_OWNER_ID: "777" },
  );
  const b = batch();
  await w.step(b);
  expect(b.state).toBe("hold");
  expect(b.message).toBe("Review required");
  expect(isMerged()).toBeFalse();
});

test("subsequent approval or dismissal supersedes earlier CHANGES_REQUESTED, while comments do not", async () => {
  const approved = workerWithReviews(() => [
    {
      id: 1,
      state: "CHANGES_REQUESTED",
      author_association: "OWNER",
      submitted_at: "2026-12-17T01:00:00Z",
      user: { id: 10, login: "owner" },
    },
    {
      id: 2,
      state: "APPROVED",
      author_association: "OWNER",
      submitted_at: "2026-12-17T02:00:00Z",
      user: { id: 10, login: "owner" },
    },
  ]);
  const b1 = batch();
  await approved.w.step(b1);
  expect(b1.state).toBe("closing");
  expect(approved.isMerged()).toBeTrue();

  const dismissed = workerWithReviews(() => [
    {
      id: 1,
      state: "CHANGES_REQUESTED",
      author_association: "COLLABORATOR",
      user: { id: 11, login: "collab" },
    },
    {
      id: 2,
      state: "DISMISSED",
      author_association: "COLLABORATOR",
      user: { id: 11, login: "collab" },
    },
  ]);
  const b2 = batch();
  await dismissed.w.step(b2);
  expect(b2.state).toBe("closing");
  expect(dismissed.isMerged()).toBeTrue();

  const commentedOnly = workerWithReviews(() => [
    {
      id: 1,
      state: "CHANGES_REQUESTED",
      author_association: "OWNER",
      user: { id: 10, login: "owner" },
    },
    {
      id: 2,
      state: "COMMENTED",
      author_association: "OWNER",
      user: { id: 10, login: "owner" },
    },
  ]);
  const b3 = batch();
  await commentedOnly.w.step(b3);
  expect(b3.state).toBe("hold");
  expect(commentedOnly.isMerged()).toBeFalse();
});

test("paginate reviews past 100 external entries and fail closed on cap overflow or malformed payloads", async () => {
  const pageOfUntrusted = (offset: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: offset + i + 1,
      state: "CHANGES_REQUESTED",
      author_association: "NONE",
      user: { id: 5000 + offset + i, login: "ext" },
    }));

  // 125 external reviews across 2 pages should merge cleanly.
  const paginatedPass = workerWithReviews((page) =>
    page === 1 ? pageOfUntrusted(0, 100) : pageOfUntrusted(100, 25),
  );
  const b1 = batch();
  await paginatedPass.w.step(b1);
  expect(b1.state).toBe("closing");
  expect(paginatedPass.isMerged()).toBeTrue();
  expect(paginatedPass.reviewPaths).toEqual([
    "pulls/3/reviews?per_page=100&page=1",
    "pulls/3/reviews?per_page=100&page=2",
  ]);

  // Authorized CHANGES_REQUESTED on page 2 must still block.
  const paginatedBlock = workerWithReviews((page) =>
    page === 1
      ? pageOfUntrusted(0, 100)
      : [
          ...pageOfUntrusted(100, 5),
          {
            id: 999,
            state: "CHANGES_REQUESTED",
            author_association: "COLLABORATOR",
            user: { id: 55, login: "collab" },
          },
        ],
  );
  const b2 = batch();
  await paginatedBlock.w.step(b2);
  expect(b2.state).toBe("hold");
  expect(paginatedBlock.isMerged()).toBeFalse();

  // Exceeding the 10-page pagination bound fails closed.
  const overflow = workerWithReviews((page) => pageOfUntrusted((page - 1) * 100, 100));
  const b3 = batch();
  await overflow.w.step(b3);
  expect(b3.state).toBe("hold");
  expect(overflow.isMerged()).toBeFalse();
  expect(overflow.reviewPaths).toHaveLength(10);

  // Malformed review payload fails closed.
  const malformed = workerWithReviews(() => [{ state: "APPROVED" }]);
  const b4 = batch();
  await malformed.w.step(b4);
  expect(b4.state).toBe("hold");
  expect(malformed.isMerged()).toBeFalse();

  // GitHub API error aborts without merging (fail closed).
  const apiErr = workerWithReviews(() => {
    throw Error("GET pulls/3/reviews HTTP 500");
  });
  const b5 = batch();
  await expect(apiErr.w.step(b5)).rejects.toThrow("HTTP 500");
  expect(apiErr.isMerged()).toBeFalse();
});

test("shared eligibility evaluator covers every exclusion reason and valid threshold", () => {
  expect(
    evaluateEligibility({
      fileCount: 2,
      lines: 120,
      files: [{ path: "src/a.ts" }, { path: "package.json" }],
      complete: true,
      source: "preliminary",
    }),
  ).toEqual({
    status: "excluded",
    reasons: ["restricted-paths"],
    files: 2,
    lines: 120,
    restricted: 1,
    source: "preliminary",
  });

  expect(
    evaluateEligibility({
      fileCount: 300,
      lines: 300,
      files: [{ path: "src/a.ts" }],
      complete: false,
      source: "preliminary",
    }),
  ).toEqual({
    status: "excluded",
    reasons: ["too-many-files"],
    files: 300,
    lines: 300,
    source: "preliminary",
  });

  expect(
    evaluateEligibility({
      fileCount: 4,
      lines: 2501,
      files: [{ path: "src/server/api.ts" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({
    status: "waiting",
    reason: "incomplete-files",
    source: "worker",
  });

  // Eligibility is independent of the budget for combining PRs.
  expect(
    evaluateEligibility({
      fileCount: 2,
      lines: 2534,
      files: [{ path: "src/ui.ts" }, { path: "src/view.ts" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({ status: "eligible", source: "worker" });

  // Backend inspection is decided separately from eligibility.
  expect(
    evaluateEligibility({
      fileCount: 2,
      lines: 5000,
      files: [{ path: "src/server/api.ts" }, { path: "src/view.ts" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({ status: "eligible", source: "worker" });

  expect(
    evaluateEligibility({
      fileCount: 2,
      lines: 80,
      files: [{ path: "src/new.ts", renamed: true }, { path: ".github/workflows/ci.yml" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({
    status: "excluded",
    reasons: ["restricted-paths", "renamed-files"],
    files: 2,
    lines: 80,
    restricted: 1,
    renamed: 1,
    source: "worker",
  });

  expect(
    evaluateEligibility({
      fileCount: 2,
      lines: 50,
      files: [{ path: "src/a.ts" }],
      complete: false,
      source: "preliminary",
    }),
  ).toEqual({
    status: "waiting",
    reason: "incomplete-files",
    source: "preliminary",
  });
});

test("Worker.plan persists exclusions and temporary wait states per SHA", async () => {
  const sha = (ch: string) => ch.repeat(40);
  const recent = new Date(Date.now() - 10 * 60000).toISOString();
  const old = new Date(Date.now() - 2 * 3600000).toISOString();
  const openPull = (number: number, s: string, created_at: string) => ({
    number,
    title: "PR " + number,
    draft: false,
    created_at,
    base: { ref: "develop" },
    head: {
      sha: s,
      ref: "stitch/pr-" + number,
      repo: { full_name: "franprince/" + repo },
    },
  });

  // 1. Exclusions, incomplete file data and solo-wait
  const q1 = new Queue();
  const w1 = new ApprovedWorker(q1, () => async (path) => {
    if (path.startsWith("pulls?state=open")) {
      return [
        openPull(10, sha("a"), old),
        openPull(11, sha("b"), old),
        openPull(12, sha("c"), old),
        openPull(14, sha("e"), old),
        openPull(15, sha("f"), recent),
      ];
    }
    if (path === "pulls/10")
      return {
        ...openPull(10, sha("a"), old),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 2,
      };
    if (path.startsWith("pulls/10/files")) return [{ filename: "package.json", patch: "+" }];
    if (path === "pulls/11")
      return {
        ...openPull(11, sha("b"), old),
        state: "open",
        changed_files: 305,
        additions: 100,
        deletions: 20,
      };
    if (path === "pulls/12")
      return {
        ...openPull(12, sha("c"), old),
        state: "open",
        changed_files: 2,
        additions: 2000,
        deletions: 600,
      };
    if (path.startsWith("pulls/12/files")) return [{ filename: "src/only-one.ts", patch: "+" }];
    if (path === "pulls/14")
      return {
        ...openPull(14, sha("e"), old),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 10,
      };
    if (path.startsWith("pulls/14/files"))
      return [{ filename: "src/renamed.ts", previous_filename: "src/old.ts", patch: "+" }];
    if (path === "pulls/15")
      return {
        ...openPull(15, sha("f"), recent),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 5,
      };
    if (path.startsWith("pulls/15/files")) return [{ filename: "src/clean.ts", patch: "+" }];
    if (path === "branches/develop") return { commit: { sha: sha("a") } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    throw Error(path);
  });

  expect(await w1.plan(repo)).toBeUndefined();
  const map1 = w1.eligibility();
  expect(map1.get(`${repo}:10:${sha("a")}`)).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
    source: "worker",
  });
  expect(map1.get(`${repo}:11:${sha("b")}`)).toMatchObject({
    status: "excluded",
    reasons: ["too-many-files"],
    files: 305,
    source: "worker",
  });
  expect(map1.get(`${repo}:12:${sha("c")}`)).toMatchObject({
    status: "waiting",
    reason: "incomplete-files",
    source: "worker",
  });
  expect(map1.get(`${repo}:14:${sha("e")}`)).toMatchObject({
    status: "excluded",
    reasons: ["renamed-files"],
    source: "worker",
  });
  expect(map1.get(`${repo}:15:${sha("f")}`)).toMatchObject({
    status: "waiting",
    reason: "solo-wait",
    source: "worker",
  });

  // 2. Active integration PR records integrating wait without overwriting prior exclusion
  const w2 = new ApprovedWorker(q1, () => async (path) => {
    if (path.startsWith("pulls?state=open")) {
      return [
        openPull(10, sha("a"), old),
        openPull(15, sha("f"), recent),
        {
          number: 99,
          title: "Integration",
          draft: false,
          created_at: recent,
          base: { ref: "develop" },
          head: {
            sha: sha("9"),
            ref: "claude/stitch-abc",
            repo: { full_name: "franprince/" + repo },
          },
        },
      ];
    }
    throw Error(path);
  });
  expect(await w2.plan(repo)).toBeUndefined();
  const map2 = w2.eligibility();
  expect(map2.get(`${repo}:10:${sha("a")}`)).toMatchObject({
    status: "excluded",
    reasons: ["restricted-paths"],
  });
  expect(map2.get(`${repo}:15:${sha("f")}`)).toMatchObject({
    status: "waiting",
    reason: "integrating",
    source: "worker",
  });

  // 3. File overlap and batch capacity wait states
  const q3 = new Queue();
  const w3 = new ApprovedWorker(q3, () => async (path) => {
    if (path.startsWith("pulls?state=open")) {
      return [
        openPull(20, sha("1"), recent),
        openPull(21, sha("2"), recent),
        openPull(22, sha("3"), recent),
      ];
    }
    if (path === "pulls/20")
      return {
        ...openPull(20, sha("1"), recent),
        state: "open",
        changed_files: 1,
        additions: 1200,
        deletions: 0,
      };
    if (path.startsWith("pulls/20/files")) return [{ filename: "src/shared.ts", patch: "+" }];
    if (path === "pulls/21")
      return {
        ...openPull(21, sha("2"), recent),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 0,
      };
    if (path.startsWith("pulls/21/files")) return [{ filename: "src/shared.ts", patch: "+" }];
    if (path === "pulls/22")
      return {
        ...openPull(22, sha("3"), recent),
        state: "open",
        changed_files: 1,
        additions: 1400,
        deletions: 0,
      };
    if (path.startsWith("pulls/22/files")) return [{ filename: "src/server/other.ts", patch: "+" }];
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path === "branches/develop") return { commit: { sha: sha("a") } };
    throw Error(path);
  });
  expect(await w3.plan(repo)).toBeUndefined();
  const map3 = w3.eligibility();
  expect(map3.get(`${repo}:21:${sha("2")}`)).toMatchObject({
    status: "waiting",
    reason: "file-overlap",
    source: "worker",
  });
  expect(map3.get(`${repo}:22:${sha("3")}`)).toMatchObject({
    status: "waiting",
    reason: "batch-capacity",
    source: "worker",
  });
});

test("blocked and validation-error holds persist b.head for inspected commit link", async () => {
  const sha = "f".repeat(40);
  for (const outcome of ["blocked", "malformed"]) {
    const w = new ApprovedWorker(new Queue(), () => async (path) => {
      if (path.startsWith("git/matching-refs/"))
        return [{ ref: "refs/heads/claude/stitch-abc", object: { sha } }];
      if (path === "commits/" + sha)
        return {
          sha,
          parents: [{ sha: "base" }],
          commit: {
            message:
              "Stitch-Result: abc " +
              outcome +
              "\nClaude-Session: https://claude.ai/code/session_1",
          },
          files: [{ filename: "src/a.ts", patch: "+" }],
          stats: { total: 5 },
        };
      throw Error(path);
    });
    const b: Batch = {
      ...batch(),
      state: "awaiting",
      pr: undefined,
      head: undefined,
      session: "cse_1",
    };
    await w.step(b);
    expect(b.state).toBe("hold");
    expect(b.head).toBe(sha);
    expect(b.reviewVerdict).toBe(outcome === "blocked" ? "blocked" : "unknown");
  }
});
test("non-nihongo CI failures store specific job detail and Actions run URL", async () => {
  const start = Date.now();
  const w = new ApprovedWorker(new Queue(), () => async (path) => {
    if (path === "pulls/3")
      return {
        state: "open",
        draft: false,
        base: { ref: "develop" },
        head: {
          sha: "head",
          ref: "claude/stitch-abc",
          repo: { full_name: "franprince/asaichi-coffee" },
        },
      };
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path === "pulls/1")
      return {
        state: "open",
        draft: false,
        base: { ref: "develop" },
        head: {
          sha: "one",
          ref: "stitch/feature",
          repo: { full_name: "franprince/asaichi-coffee" },
        },
      };
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: [
          {
            id: 555,
            head_repository: { full_name: "franprince/asaichi-coffee" },
            pull_requests: [
              { number: 3, base: { ref: "develop" }, head: { ref: "claude/stitch-abc" } },
            ],
            event: "pull_request",
            head_sha: "head",
            head_branch: "claude/stitch-abc",
            path: ".github/workflows/checks.yml",
            created_at: new Date(start).toISOString(),
            status: "completed",
            conclusion: "failure",
          },
        ],
      };
    if (path === "actions/runs/555/jobs?per_page=100")
      return {
        jobs: [{ name: "Integration tests", conclusion: "failure" }],
      };
    throw Error(path);
  });
  const b: Batch = {
    ...batch(),
    repo: "asaichi-coffee",
    started: start,
    attempt: 2,
    items: [{ pr: 1, head_sha: "one", paths: ["src/a.ts"] }],
  };
  await w.step(b);
  expect(b.state).toBe("hold");
  expect(b.ciUrl).toBe("https://github.com/franprince/asaichi-coffee/actions/runs/555");
  expect(b.message).toContain("CI failed twice");
  expect(b.message).toContain("checks.yml");
  expect(b.message).toContain("Integration tests");
});
test("plan caps concurrent API calls at 5, preserves deterministic order and file conflict exclusions", async () => {
  let inFlight = 0,
    maxInFlight = 0;
  const fetched: string[] = [];
  const list = Array.from({ length: 15 }, (_, i) => ({
    number: i + 1,
    state: "open",
    title: "PR " + (i + 1),
    created_at: "2026-01-01T00:00:00Z",
    draft: false,
    changed_files: 1,
    additions: 10,
    deletions: 0,
    base: { ref: "develop" },
    head: {
      ref: "stitch/" + (i + 1),
      sha: (i + 1).toString(16).padStart(40, "0"),
      repo: { full_name: "franprince/" + repo },
    },
  }));
  // PR 2 conflicts with PR 1 on src/shared.ts; PR 4 conflicts with PR 3;
  // PR 6..8 are valid so chunk 2 completes the 5-PR batch and chunk 3 is skipped.
  const filesByPr = (n: number) => {
    if (n === 1 || n === 2) return [{ filename: "src/shared.ts", patch: "+" }];
    if (n === 3 || n === 4) return [{ filename: "src/other.ts", patch: "+" }];
    return [{ filename: `src/f${n}.ts`, patch: "+" }];
  };
  const w = new ApprovedWorker(new Queue(), () => async (path) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    fetched.push(path);
    // Reverse delay within each chunk so higher-numbered PRs finish first,
    // verifying that selection still follows original queue order.
    const n = Number(path.split("/")[1]) || 0;
    await Bun.sleep(Math.max(1, 10 - (n % 5) * 2));
    inFlight--;
    if (path.startsWith("pulls?")) return list;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (path.includes("/files?")) return filesByPr(n);
    return list[n - 1];
  });
  const plan = await w.plan(repo);
  expect(maxInFlight).toBe(5);
  expect(plan?.items.map((i) => i.pr)).toEqual([1, 3, 5, 6, 7]);
  // Chunk 3 (PRs 11..15) must never be fetched once chunk 2 fills batchSize=5.
  expect(fetched.some((p) => /^pulls\/1[1-5]/.test(p))).toBeFalse();
});
test("plan rotates offset across ineligible windows and skips /files when metadata fails", async () => {
  const fetched: string[] = [];
  const list = Array.from({ length: 20 }, (_, i) => ({
    number: i + 1,
    state: "open",
    title: "PR " + (i + 1),
    created_at: "2026-01-01T00:00:00Z",
    draft: false,
    changed_files: i < 15 ? 300 : 1,
    additions: 10,
    deletions: 0,
    base: { ref: "develop" },
    head: {
      ref: "stitch/" + (i + 1),
      sha: (i + 1).toString(16).padStart(40, "0"),
      repo: { full_name: "franprince/" + repo },
    },
  }));
  const w = new ApprovedWorker(new Queue(), () => async (path) => {
    fetched.push(path);
    if (path.startsWith("pulls?")) return list;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    const n = Number(path.split("/")[1]);
    return path.includes("/files?") ? [{ filename: `src/f${n}.ts`, patch: "+" }] : list[n - 1];
  });
  expect(await w.plan(repo)).toBeUndefined();
  expect(fetched.some((p) => p.includes("/files?"))).toBeFalse();
  const second = await w.plan(repo);
  expect(second?.items.map((i) => i.pr)).toEqual([16, 17, 18, 19, 20]);
});
test("plan aborts between chunks when ReviewControls pauses the repository", async () => {
  const fetched: string[] = [];
  const list = Array.from({ length: 10 }, (_, i) => ({
    number: i + 1,
    state: "open",
    title: "PR " + (i + 1),
    created_at: "2026-01-01T00:00:00Z",
    draft: false,
    changed_files: 50,
    additions: 10,
    deletions: 0,
    base: { ref: "develop" },
    head: {
      ref: "stitch/" + (i + 1),
      sha: (i + 1).toString(16).padStart(40, "0"),
      repo: { full_name: "franprince/" + repo },
    },
  }));
  const w = new ApprovedWorker(new Queue(), () => async (path) => {
    fetched.push(path);
    if (path.startsWith("pulls?")) return list;
    const n = Number(path.split("/")[1]);
    if (n === 5) {
      w.controls.change(
        new URLSearchParams({
          action: "stop",
          scope: repo,
          revision: String(w.controls.read().revision),
        }),
        [repo],
      );
    }
    return list[n - 1];
  });
  await expect(w.plan(repo)).rejects.toThrow("pausa");
  expect(fetched.some((p) => /^pulls\/([6-9]|10)/.test(p))).toBeFalse();
});
test("plan ignores chunk rejections after batch completion but propagates earlier failures", async () => {
  const makeList = () =>
    Array.from({ length: 5 }, (_, i) => ({
      number: i + 1,
      state: "open",
      title: "PR " + (i + 1),
      created_at: "2026-01-01T00:00:00Z",
      draft: false,
      changed_files: 1,
      additions: 10,
      deletions: 0,
      base: { ref: "develop" },
      head: {
        ref: "stitch/" + (i + 1),
        sha: (i + 1).toString(16).padStart(40, "0"),
        repo: { full_name: "franprince/" + repo },
      },
    }));
  const list = makeList();
  let failPr = 4;
  const w = new ApprovedWorker(new Queue(), () => async (path) => {
    if (path.startsWith("pulls?")) return list;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    const n = Number(path.split("/")[1]);
    if (n === failPr) throw Error("transient failure on #" + n);
    return path.includes("/files?") ? [{ filename: `src/f${n}.ts`, patch: "+" }] : list[n - 1];
  });
  // Configure batchSize=2 so PRs 1 & 2 complete the batch before PR 4's rejection.
  w.controls.change(
    new URLSearchParams({
      action: "save",
      revision: String(w.controls.read().revision),
      limit: "6",
      batchSize: "2",
    }),
    [repo],
  );
  const ok = await w.plan(repo);
  expect(ok?.items.map((i) => i.pr)).toEqual([1, 2]);
  // Failure on PR 2 (before batch completion) must propagate.
  failPr = 2;
  await expect(w.plan(repo)).rejects.toThrow("transient failure on #2");
});
test("repo-filtered batch queries return empty arrays on empty input", () => {
  const q = new Queue();
  const w = new ApprovedWorker(q, () => async () => {
    throw Error("unexpected API call");
  });
  w.save({ ...batch(), id: "done-1", state: "done", pr: 10 }, "done");
  w.save({ ...batch(), id: "hold-1", state: "hold" }, "hold");
  w.save({ ...batch(), id: "wait-1", state: "waiting" }, "waiting");

  expect(w.listForRepos([])).toEqual([]);
  expect(w.findHeld([])).toEqual([]);
  expect(w.findWaiting([])).toEqual([]);
});
test("repo-filtered batch queries filter by state, deduplicate repos, and preserve rowid DESC order", () => {
  const q = new Queue();
  const w = new ApprovedWorker(q, () => async () => {
    throw Error("unexpected API call");
  });
  w.save({ ...batch(), id: "nr-done-1", repo: "nihongo-renshuu", pr: 11 }, "done");
  w.save({ ...batch(), id: "nr-done-no-pr", repo: "nihongo-renshuu", pr: undefined }, "done");
  w.save({ ...batch(), id: "nr-hold", repo: "nihongo-renshuu", pr: 12 }, "hold");
  w.save({ ...batch(), id: "nr-wait", repo: "nihongo-renshuu", pr: 13 }, "waiting");
  w.save({ ...batch(), id: "nr-done-2", repo: "nihongo-renshuu", pr: 14 }, "done");
  w.save({ ...batch(), id: "ss-done", repo: "spoty-stats", pr: 15 }, "done");
  w.save({ ...batch(), id: "ss-wait", repo: "spoty-stats", pr: 16 }, "waiting");

  expect(w.listForRepos(["nihongo-renshuu", "nihongo-renshuu"]).map((b) => b.id)).toEqual([
    "nr-done-2",
    "nr-wait",
    "nr-hold",
    "nr-done-no-pr",
    "nr-done-1",
  ]);
  expect(w.findHeld(["nihongo-renshuu"]).map((b) => b.id)).toEqual(["nr-wait", "nr-hold"]);
  expect(w.findWaiting(["nihongo-renshuu", "spoty-stats"]).map((b) => b.id)).toEqual([
    "ss-wait",
    "nr-wait",
  ]);
});

test("Worker.dispatch enforces batchSize on ordinary plans and timeoutRetry, while allowing proof-backed retries", async () => {
  const baseSha = "b".repeat(40);
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const proofSource = "c".repeat(40);
  const proofBase = "d".repeat(40);
  const dispatchKey = "dispatch" as const;

  const makePull = (num: number, headSha: string) => ({
    number: num,
    title: `PR #${num}`,
    body: "",
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    auto_merge: null,
    labels: [],
    created_at: `2026-01-01T00:00:0${num}Z`,
    changed_files: 2,
    additions: 10,
    deletions: 0,
    base: { ref: "develop", sha: baseSha, repo: { full_name: "franprince/" + repo } },
    head: { ref: `stitch/pr-${num}`, sha: headSha, repo: { full_name: "franprince/" + repo } },
  });

  const makeWorker = (
    api: (path: string) => Promise<unknown>,
    launched: { items: { pr: number }[]; recoveredFrom?: string }[],
  ) => {
    class DispatchWorker extends ApprovedWorker {
      override async launch(plan: Parameters<ApprovedWorker["launch"]>[0]) {
        launched.push({ items: plan.items, recoveredFrom: plan.recoveredFrom });
        return null as unknown as Awaited<ReturnType<ApprovedWorker["launch"]>>;
      }
    }
    const w = new DispatchWorker(new Queue(":memory:"), () => api);
    w.controls.change(
      new URLSearchParams({
        action: "save",
        revision: String(w.controls.read().revision),
        limit: "6",
        batchSize: "2",
      }),
      [repo],
    );
    return w;
  };

  // 1. Ordinary plan shrinks batchSize mid-preflight -> blocked before launch
  {
    const launched: { items: { pr: number }[]; recoveredFrom?: string }[] = [];
    const pulls = [makePull(1, sha1), makePull(2, sha2)];
    let w!: ReturnType<typeof makeWorker>;
    let shrunk = false;
    w = makeWorker(async (path) => {
      if (path.startsWith("pulls?state=open")) return pulls;
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.includes("/reviews?")) return [];
      if (path === "pulls/1") return pulls[0];
      if (path === "pulls/2") {
        if (!shrunk) {
          shrunk = true;
          w.controls.change(
            new URLSearchParams({
              action: "save",
              revision: String(w.controls.read().revision),
              limit: "6",
              batchSize: "1",
            }),
            [repo],
          );
        }
        return pulls[1];
      }
      if (path.startsWith("pulls/1/files?")) return [{ filename: "src/a.ts", patch: "+" }];
      if (path.startsWith("pulls/2/files?")) return [{ filename: "src/b.ts", patch: "+" }];
      throw Error(`Unexpected path: ${path}`);
    }, launched);

    await w[dispatchKey](repo, [repo]);
    expect(launched).toHaveLength(0);
  }

  // 2. timeoutRetry with 2 items is blocked when batchSize is 1
  {
    const launched: { items: { pr: number }[]; recoveredFrom?: string }[] = [];
    const pulls = [makePull(1, sha1), makePull(2, sha2)];
    const w = makeWorker(async (path) => {
      if (path.startsWith("pulls?state=open")) return pulls;
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      if (path.startsWith("git/matching-refs/")) return [];
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.includes("/reviews?")) return [];
      if (path === "pulls/1") return pulls[0];
      if (path === "pulls/2") return pulls[1];
      if (path.startsWith("pulls/1/files?")) return [{ filename: "src/a.ts", patch: "+" }];
      if (path.startsWith("pulls/2/files?")) return [{ filename: "src/b.ts", patch: "+" }];
      throw Error(`Unexpected path: ${path}`);
    }, launched);
    w.controls.change(
      new URLSearchParams({
        action: "save",
        revision: String(w.controls.read().revision),
        limit: "6",
        batchSize: "1",
      }),
      [repo],
    );
    w.save(
      {
        ...batch(),
        id: "timeout-retry-2",
        base_sha: baseSha,
        state: "requeued",
        pr: undefined,
        head: undefined,
        timeoutRetry: true,
        items: [
          { pr: 1, head_sha: sha1, paths: ["src/a.ts"] },
          { pr: 2, head_sha: sha2, paths: ["src/b.ts"] },
        ],
      },
      "requeued",
    );

    await w[dispatchKey](repo, [repo]);
    expect(launched).toHaveLength(0);
  }

  // 3. Proof-backed non-timeout retry with 2 items still launches when batchSize is 1
  {
    const launched: { items: { pr: number }[]; recoveredFrom?: string }[] = [];
    const pulls = [makePull(1, sha1), makePull(2, sha2)];
    const w = makeWorker(async (path) => {
      if (path.startsWith("pulls?state=open")) return pulls;
      if (path === "branches/develop") return { commit: { sha: baseSha } };
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.includes("/reviews?")) return [];
      if (path === "pulls/1") return pulls[0];
      if (path === "pulls/2") return pulls[1];
      if (path === `contents/src/a.test.ts?ref=${sha1}`) return { type: "file", sha: proofSource };
      if (path === `contents/src/a.test.ts?ref=${baseSha}`) return { type: "file", sha: proofBase };
      throw Error(`Unexpected path: ${path}`);
    }, launched);
    w.controls.change(
      new URLSearchParams({
        action: "save",
        revision: String(w.controls.read().revision),
        limit: "6",
        batchSize: "1",
      }),
      [repo],
    );
    w.save(
      {
        ...batch(),
        id: "proof-retry-2",
        base_sha: baseSha,
        state: "requeued",
        pr: undefined,
        head: undefined,
        proof: { path: "src/a.test.ts", source: proofSource, base: proofBase },
        items: [
          { pr: 1, head_sha: sha1, paths: ["src/a.ts", "src/a.test.ts"] },
          { pr: 2, head_sha: sha2, paths: ["src/b.ts"] },
        ],
      },
      "requeued",
    );

    await w[dispatchKey](repo, [repo]);
    expect(launched).toHaveLength(1);
    expect(launched[0]?.recoveredFrom).toBe("proof-retry-2");
    expect(launched[0]?.items.map((i) => i.pr)).toEqual([1, 2]);
  }
});
