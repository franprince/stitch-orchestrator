import { expect, test } from "bun:test";
import { Queue, targets } from "./queue";
import { allowed, eligible } from "./candidate";
import { Worker, status, resultError, type Batch } from "./worker";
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
test("only develop and exact source commits", () => {
  expect(new Set(Object.values(targets))).toEqual(new Set(["develop"]));
  expect(
    eligible({ ...pull("one"), base: { ref: "main" } }, repo, "one"),
  ).toBeFalse();
  expect(eligible(pull("stale"), repo, "one")).toBeFalse();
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
  expect(
    resultError(batch(), { ...c, parents: [{ sha: "wrong" }] }),
  ).toBeString();
  expect(resultError(batch(), { ...c, files: c.files.slice(1) })).toBeString();
  expect(
    resultError(batch(), {
      ...c,
      commit: { message: "Stitch-Result: abc blocked" },
    }),
  ).toBeString();
  for (const f of [
    "src/auth/login.ts",
    "app/api/foo.ts",
    "src/../a.ts",
    ".github/workflows/ci.yml",
    "apps/a/package.json",
  ])
    expect(allowed(f)).toBeFalse();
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
  const w = new Worker(new Queue(), () => async (path, method, data) => {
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
    if (path.includes("check-runs"))
      return { check_runs: [check], total_count: 1 };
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

import { feedback } from "./stitch";
test("Stitch context only after merge, deduplicated by batch", async () => {
  const b = batch(),
    q = new Queue();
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
  await feedback(q.db, b, "test", "mock", mock);
  expect(calls).toHaveLength(0);
  b.state = "done";
  await feedback(q.db, b, "test", "mock", mock);
  await feedback(q.db, b, "test", "mock", mock);
  expect(calls).toHaveLength(2);
});
test("stale source blocks a green merge before any mutation", async () => {
  const w = new Worker(new Queue(), () => async (path, method) => {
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
  const w = new Worker(
    new Queue(),
    () => async (path) => {
      if (path === "pulls/3") return pull("head", "claude/stitch-abc");
      if (path.startsWith("pulls/3/reviews?")) return [];
      if (path === "branches/develop") return { commit: { sha: "base" } };
      if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
      if (path.startsWith("commits"))
        return { check_runs: [{ ...check, conclusion: "failure" }] };
      return pull(path === "pulls/1" ? "one" : "two");
    },
    fetch,
    {
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "test",
    },
  );
  let retries = 0;
  w.launch = async (plan, prev) => {
    expect(prev).toBe(3);
    retries++;
  };
  const b = batch();
  await w.step(b);
  expect(b.state).toBe("superseded");
  const second = batch();
  second.attempt = 2;
  await w.step(second);
  expect(second.state).toBe("hold");
  expect(retries).toBe(1);
});
test("native helper paths are scoped to Brave", () => {
  expect(allowed("helper/bvd/render.py", "brave-video-downloader")).toBeTrue();
  expect(
    allowed("extension/manifest.json", "brave-video-downloader"),
  ).toBeFalse();
  expect(allowed("helper/bvd/render.py", "spoty-stats")).toBeFalse();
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
  const bypassWorker = new Worker(new Queue(), () => async (path, method) => {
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
  const mergeWorker = new Worker(
    new Queue(),
    () => async (path, method, data) => {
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
    },
  );
  const passing = spotyBatch();
  await mergeWorker.step(passing);
  expect(mergeWrites).toEqual([
    ["PUT", "pulls/7/merge", { sha: "head", merge_method: "squash" }],
  ]);
  expect(passing.state).toBe("closing");
});


function workerWithReviews(
  reviewsForPage: (page: number) => any,
  env: Record<string, string | undefined> = {},
) {
  let merged = false;
  const reviewPaths: string[] = [];
  const w = new Worker(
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
      if (path.includes("check-runs"))
        return { check_runs: [check], total_count: 1 };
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
  const overflow = workerWithReviews((page) =>
    pageOfUntrusted((page - 1) * 100, 100),
  );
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
  const w = new Worker(new Queue(), () => async (path) => {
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
  const w = new Worker(new Queue(), () => async (path) => {
    fetched.push(path);
    if (path.startsWith("pulls?")) return list;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    const n = Number(path.split("/")[1]);
    return path.includes("/files?")
      ? [{ filename: `src/f${n}.ts`, patch: "+" }]
      : list[n - 1];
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
  const w = new Worker(new Queue(), () => async (path) => {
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
  const w = new Worker(new Queue(), () => async (path) => {
    if (path.startsWith("pulls?")) return list;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
    const n = Number(path.split("/")[1]);
    if (n === failPr) throw Error("transient failure on #" + n);
    return path.includes("/files?")
      ? [{ filename: `src/f${n}.ts`, patch: "+" }]
      : list[n - 1];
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
