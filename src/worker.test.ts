import { expect, test } from "bun:test";
import { Queue, targets } from "./queue";
import {
  Worker,
  eligible,
  status,
  resultError,
  allowed,
  type Batch,
} from "./worker";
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
  expect(
    resultError(batch(), { ...c, files: c.files.slice(1) }),
  ).toBeString();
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
test("blocked and validation-error holds persist b.head for inspected commit link", async () => {
  const sha = "f".repeat(40);
  for (const outcome of ["blocked", "malformed"]) {
    const w = new Worker(new Queue(), () => async (path) => {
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
  const w = new Worker(new Queue(), () => async (path) => {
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
  expect(b.ciUrl).toBe(
    "https://github.com/franprince/asaichi-coffee/actions/runs/555",
  );
  expect(b.message).toContain("CI failed twice");
  expect(b.message).toContain("checks.yml");
  expect(b.message).toContain("Integration tests");
});
