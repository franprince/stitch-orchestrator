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
import { evaluateEligibility } from "./eligibility";

test("native helper paths are scoped to Brave", () => {
  expect(allowed("helper/bvd/render.py", "brave-video-downloader")).toBeTrue();
  expect(
    allowed("extension/manifest.json", "brave-video-downloader"),
  ).toBeFalse();
  expect(allowed("helper/bvd/render.py", "spoty-stats")).toBeFalse();
});

test("shared eligibility evaluator covers every exclusion reason and valid threshold", () => {
  expect(
    evaluateEligibility({
      repo,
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
      repo,
      fileCount: 31,
      lines: 300,
      files: [{ path: "src/a.ts" }],
      complete: false,
      source: "preliminary",
    }),
  ).toEqual({
    status: "excluded",
    reasons: ["too-many-files"],
    files: 31,
    lines: 300,
    source: "preliminary",
  });

  expect(
    evaluateEligibility({
      repo,
      fileCount: 4,
      lines: 2501,
      files: [{ path: "src/server/api.ts" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({
    status: "excluded",
    reasons: ["too-many-lines"],
    files: 4,
    lines: 2501,
    source: "worker",
  });

  expect(
    evaluateEligibility({
      repo,
      fileCount: 2,
      lines: 1251,
      files: [{ path: "src/ui.ts" }, { path: "src/view.ts" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({
    status: "excluded",
    reasons: ["too-many-non-backend-lines"],
    files: 2,
    lines: 1251,
    source: "worker",
  });

  // Backend PRs are allowed up to 2500 lines
  expect(
    evaluateEligibility({
      repo,
      fileCount: 2,
      lines: 1400,
      files: [{ path: "src/server/api.ts" }, { path: "src/view.ts" }],
      complete: true,
      source: "worker",
    }),
  ).toEqual({ status: "eligible", source: "worker" });

  expect(
    evaluateEligibility({
      repo,
      fileCount: 2,
      lines: 80,
      files: [
        { path: "src/new.ts", renamed: true },
        { path: ".github/workflows/ci.yml" },
      ],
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
      repo,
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

  // 1. Exclusions (restricted-paths, too-many-files, too-many-lines, too-many-non-backend-lines, renamed-files) + solo-wait
  const q1 = new Queue();
  const w1 = new Worker(q1, () => async (path) => {
    if (path.startsWith("pulls?state=open")) {
      return [
        openPull(10, sha("a"), old),
        openPull(11, sha("b"), old),
        openPull(12, sha("c"), old),
        openPull(13, sha("d"), old),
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
    if (path.startsWith("pulls/10/files"))
      return [{ filename: "package.json", patch: "+" }];
    if (path === "pulls/11")
      return {
        ...openPull(11, sha("b"), old),
        state: "open",
        changed_files: 35,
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
    if (path === "pulls/13")
      return {
        ...openPull(13, sha("d"), old),
        state: "open",
        changed_files: 2,
        additions: 1300,
        deletions: 50,
      };
    if (path.startsWith("pulls/13/files"))
      return [
        { filename: "src/a.ts", patch: "+" },
        { filename: "src/b.ts", patch: "+" },
      ];
    if (path === "pulls/14")
      return {
        ...openPull(14, sha("e"), old),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 10,
      };
    if (path.startsWith("pulls/14/files"))
      return [
        { filename: "src/renamed.ts", previous_filename: "src/old.ts", patch: "+" },
      ];
    if (path === "pulls/15")
      return {
        ...openPull(15, sha("f"), recent),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 5,
      };
    if (path.startsWith("pulls/15/files"))
      return [{ filename: "src/clean.ts", patch: "+" }];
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
    files: 35,
    source: "worker",
  });
  expect(map1.get(`${repo}:12:${sha("c")}`)).toMatchObject({
    status: "excluded",
    reasons: ["too-many-lines"],
    lines: 2600,
    source: "worker",
  });
  expect(map1.get(`${repo}:13:${sha("d")}`)).toMatchObject({
    status: "excluded",
    reasons: ["too-many-non-backend-lines"],
    lines: 1350,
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
  const w2 = new Worker(q1, () => async (path) => {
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
  const w3 = new Worker(q3, () => async (path) => {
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
    if (path.startsWith("pulls/20/files"))
      return [{ filename: "src/shared.ts", patch: "+" }];
    if (path === "pulls/21")
      return {
        ...openPull(21, sha("2"), recent),
        state: "open",
        changed_files: 1,
        additions: 10,
        deletions: 0,
      };
    if (path.startsWith("pulls/21/files"))
      return [{ filename: "src/shared.ts", patch: "+" }];
    if (path === "pulls/22")
      return {
        ...openPull(22, sha("3"), recent),
        state: "open",
        changed_files: 1,
        additions: 1400,
        deletions: 0,
      };
    if (path.startsWith("pulls/22/files"))
      return [{ filename: "src/server/other.ts", patch: "+" }];
    if (path.startsWith("actions/runs?")) return { workflow_runs: [] };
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
    changed_files: i < 15 ? 50 : 1,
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
