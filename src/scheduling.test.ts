import { test, expect } from "bun:test";
import { quota } from "./quota";
import { Worker, allowed, type Batch } from "./worker";
import { Queue, fullName } from "./queue";
import { classifyReview, inspectionOnly } from "./review-model";

const repos = [
  "nihongo-renshuu",
  "spoty-stats",
  "asaichi-coffee",
  "brave-video-downloader",
];
const now = Date.now(),
  day = 86400000;
test("one first turn per project, two flex slots, then a rolling wait", () => {
  const history: { started: number; repo: string }[] = [];
  for (let n = 0; n < 6; n++) {
    const { order } = quota(history, repos, now);
    expect(order[0]).toBe(repos[n % 4]);
    history.push({ repo: order[0], started: now - 60 + n });
  }
  expect(quota(history, repos, now)).toMatchObject({
    remaining: 0,
    order: [],
    nextAt: now - 60 + day,
  });
  const next = quota(history, repos, now - 60 + day);
  expect(next.remaining).toBe(1);
  expect(next.order[0]).toBe(repos[2]);
  expect(
    quota(
      history.slice(0, 3).map((b) => ({ ...b, repo: repos[0] })),
      repos,
      now,
    ).order,
  ).toEqual(repos.slice(1));
  expect(quota(history, repos.slice(1), now).remaining).toBe(0);
});
test("a failed integration waits for its turn and does not spend a seventh session", async () => {
  const worker = new Worker(
    new Queue(),
    () => async (path) => {
      if (path === "branches/develop") return { commit: { sha: "base" } };
      if (path.startsWith("commits/"))
        return {
          check_runs: [
            {
              app: { id: 15368 },
              name: "Verify",
              status: "completed",
              conclusion: "failure",
            },
          ],
        };
      if (path === "pulls/12")
        return {
          state: "open",
          base: { ref: "develop" },
          head: {
            sha: "head",
            ref: "claude/stitch-id",
            repo: { full_name: fullName(repos[0]) },
          },
        };
      throw Error(path);
    },
    fetch,
    {
      NIHONGO_RENSHUU_OPUS_ROUTINE_ID: "trig_x",
      NIHONGO_RENSHUU_OPUS_ROUTINE_TOKEN: "mock",
    },
  );
  const b: Batch = {
    id: "id",
    repo: repos[0],
    state: "checking",
    items: [],
    started: now,
    pr: 12,
    attempt: 1,
    head: "head",
    base_sha: "base",
  };
  for (let n = 0; n < 5; n++)
    worker.save({ ...b, id: String(n), started: now - 1000 }, "done");
  worker.save(b, "checking");
  let launches = 0;
  worker.launch = async () => {
    launches++;
  };
  await worker.tick(repos);
  await worker.tick(repos);
  expect(worker.all()[0].state).toBe("retryQueued");
  expect(launches).toBe(0);
  for (const item of worker.all().slice(1))
    worker.save({ ...item, started: now - day - 1000 }, "done");
  worker.plan = async () => undefined;
  await worker.tick(repos);
  expect(launches).toBe(1);
});
test("ordinary backend goes to Opus even on tiny patches, protected files stay out", () => {
  for (const path of [
    "src/server/insights.ts",
    "tests/server/insights.test.ts",
    "app/api/report.ts",
    "backend/metrics.ts",
  ]) {
    expect(allowed(path, repos[1])).toBeTrue();
    expect(classifyReview([{ paths: [path], lines: 12 }], 1)).toMatchObject({
      model: "opus",
      reasons: ["backend"],
    });
  }
  for (const path of [
    "src/server/auth.ts",
    "src/server/billing.ts",
    "src/server/database.ts",
    "src/server/migrations/a.ts",
    "src/server/importer/backup.ts",
    "src/server/secrets.ts",
  ])
    expect(allowed(path, repos[1])).toBeFalse();
  expect(
    inspectionOnly({ paths: ["src/server/foo.ts"], lines: 1251 }),
  ).toBeTrue();
});
test("isolate data PRs, validate their result and stop before any GitHub mutation", async () => {
  const repo = repos[1],
    sha = "a".repeat(40);
  const paths = [
    "src/server/database.ts",
    "src/server/importer/backup.ts",
    "tests/server/archive.test.ts",
  ];
  const pull = {
    state: "open",
    number: 260,
    created_at: "2026-01-01",
    draft: false,
    title: "Archive",
    changed_files: 3,
    additions: 1300,
    deletions: 260,
    base: { ref: "develop" },
    head: { ref: "stitch/change", sha, repo: { full_name: fullName(repo) } },
  };
  const files = paths.map((filename) => ({ filename, patch: "+" }));
  const w = new Worker(new Queue(), () => async (path, method) => {
    if (method) throw Error("unexpected write");
    if (path.startsWith("pulls?")) return [pull, { ...pull, number: 263 }];
    if (path === "pulls/260") return pull;
    if (path.includes("/files?")) return files;
    if (path === "branches/develop") return { commit: { sha: "base" } };
    if (path.startsWith("git/"))
      return [
        { ref: "refs/heads/claude/stitch-id", object: { sha: "reviewed" } },
      ];
    if (path === "commits/reviewed")
      return {
        sha: "reviewed",
        commit: {
          message:
            "Stitch-Result: id ok\nClaude-Session: https://claude.ai/code/session_123",
        },
        parents: [{ sha: "base" }],
        stats: { total: 1560 },
        files,
      };
    throw Error(path);
  });
  const plan = (await w.plan(repo))!;
  expect(plan.items.map((i) => i.pr)).toEqual([260]);
  const b: Batch = {
    ...plan,
    state: "awaiting",
    started: now,
    attempt: 1,
    id: "id",
    session: "cse_123",
    review: classifyReview(plan.items, 1),
  };
  await w.step(b);
  expect(b.state).toBe("hold");
  expect(b.head).toBe("reviewed");
  expect(b.message).toContain("Opus");
  expect(b.pr).toBeUndefined();
});
test("large backlogs paginate and advance past an ineligible window", async () => {
  const repo = repos[1];
  const list = Array.from({ length: 102 }, (_, i) => ({
    number: i + 1,
    state: "open",
    title: "test",
    created_at: "2026-01-01",
    draft: false,
    changed_files: i < 15 ? 50 : 1,
    additions: 10,
    deletions: 0,
    base: { ref: "develop" },
    head: {
      ref: "stitch/" + i,
      sha: "a".repeat(40),
      repo: { full_name: fullName(repo) },
    },
  }));
  const w = new Worker(new Queue(), () => async (path) => {
    if (path.startsWith("pulls?"))
      return path.endsWith("page=1") ? list.slice(0, 100) : list.slice(100);
    if (path === "branches/develop") return { commit: { sha: "base" } };
    const n = Number(path.split("/")[1]);
    return path.includes("files?")
      ? [{ filename: "src/" + n + ".ts", patch: "+" }]
      : list[n - 1];
  });
  expect(await w.plan(repo)).toBeUndefined();
  expect((await w.plan(repo))?.items.map((i) => i.pr)).toEqual([16, 17]);
  list[101].head.ref = "claude/stitch-active";
  expect(await w.plan(repo)).toBeUndefined();
});
