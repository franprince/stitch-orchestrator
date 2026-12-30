import { expect, test } from "bun:test";
import { batchSummaries, classify, Metrics, summarize } from "./metrics";
import { Queue } from "./queue";
import { classifyReview } from "./review/review-model";
import { blockedReview, classifyPR, reviewVerdict } from "./review/review-report";
import { type Batch, Worker } from "./worker";

const item = { pr: 42, head_sha: "src", paths: ["src/button.ts"], lines: 214 };
const batch: Batch = {
  id: "demo",
  repo: "nihongo-renshuu",
  base_sha: "base",
  items: [item],
  attempt: 1,
  started: Date.now(),
  state: "awaiting",
  session: "cse_abc",
};
const pr = {
  number: item.pr,
  headRefOid: "src",
  state: "OPEN",
  labels: { nodes: [] },
  commits: { totalCount: 1 },
  reviews: { totalCount: 0 },
  additions: 200,
  deletions: 14,
  mergeable: "MERGEABLE",
  files: {
    totalCount: 1,
    nodes: [{ path: "src/button.ts", changeType: "MODIFIED" }],
  },
};
test("standard PRs can share an Opus batch without inheriting each other's criteria", () => {
  const items = [item, { ...item, pr: 43, paths: ["src/tooltip.ts"] }];
  const [report] = batchSummaries([{ ...batch, items, review: classifyReview(items, 1) }]);
  expect(report.review?.model).toBe("opus");
  expect(report.items.map((i) => i.classification?.level)).toEqual(["standard", "standard"]);
  expect(report.verdict).toBe("pending");
  expect(classifyPR({ ...item, lines: 400 })).toMatchObject({
    level: "complex",
    reasons: ["large-diff"],
  });
  expect(JSON.stringify(report)).not.toContain("src/button.ts");
  expect(JSON.stringify(report)).not.toContain(batch.session!);
});
test("a backend PR and its standard partner keep distinct classes on retry", () => {
  const items = [item, { ...item, pr: 48, lines: 18, paths: ["src/server/routes.ts"] }];
  const [report] = batchSummaries([
    { ...batch, items, attempt: 2, review: classifyReview(items, 2) },
  ]);
  expect(report.review?.reasons).toEqual(["backend", "ci-retry"]);
  expect(report.items[0].classification?.level).toBe("standard");
  expect(report.items[1].classification?.level).toBe("backend");
  expect(report.items[1].classification?.reasons).toEqual(["backend"]);
});
test("unbatched classification uses complete GitHub metadata and stays preliminary", () => {
  const row = summarize({ ...pr, reviewDecision: "APPROVED" }, batch.repo);
  expect(row.preliminary?.level).toBe("standard");
  expect(row.reviewDecision).toBe("APPROVED");
  expect(JSON.stringify(row)).not.toContain("src/button.ts");
  expect(
    summarize({ ...pr, files: { ...pr.files, totalCount: 33 } }, batch.repo).preliminary,
  ).toBeUndefined();
  expect(summarize({ ...pr, mergeable: "CONFLICTING" }, batch.repo).preliminary?.level).toBe(
    "complex",
  );
  expect(classify([row], [batch])[0].preliminary).toBeUndefined();
});
test("GitHub sync records the worker's scope decision without retaining file names", () => {
  const scope = (path: string, lines = 1, changeType = "MODIFIED") => {
    const row = summarize(
      {
        ...pr,
        additions: lines,
        deletions: 0,
        files: { totalCount: 1, nodes: [{ path, changeType }] },
      },
      batch.repo,
    );
    expect(JSON.stringify(row)).not.toContain(path);
    return row.scope;
  };
  expect(scope("src/components/game/session-summary-card.tsx")?.status).toBe("ok");
  expect(scope("src/server/auth/validate.ts")?.status).toBe("ok");
  expect(scope("scripts/check-fonts.ts")?.status).toBe("ok");
  expect(scope(".github/workflows/check.yml")?.status).toBe("sensitive");
  expect(scope("src/ui.ts", 10, "RENAMED")?.reason).toContain("renombrado");
  expect(scope("src/ui.ts", 1350)?.status).toBe("ok");
  expect(scope("src/server/db.ts", 1350)?.status).toBe("inspection");
  expect(scope("src/server/importer/backup.ts")?.status).toBe("ok");
  expect(scope("src/server/db.ts", 2534)?.status).toBe("inspection");
  expect(scope("src/ui.ts", 2534)?.status).toBe("ok");
  expect(scope("scripts/check.ts", 2534)?.status).toBe("ok");
  expect(
    summarize({ ...pr, files: { totalCount: 300, nodes: [] } }, batch.repo).scope?.reason,
  ).toMatch(/300.*299/);
  expect(
    summarize({ ...pr, files: { totalCount: 2, nodes: [] } }, batch.repo).scope?.reason,
  ).toContain("incompleto");
});
test("a current conflict is independent of file metadata, batch classification and verdict", () => {
  const conflict = { ...pr, files: undefined, mergeable: "CONFLICTING" };
  const row = summarize(conflict, batch.repo);
  expect(row.conflict).toBeTrue();
  expect(classify([row], [batch])[0]).toMatchObject({
    conflict: true,
    reviewed: false,
    rejected: false,
    integrated: false,
  });
  expect(classify([row], [{ ...batch, state: "done" }])[0].conflict).toBeFalse();
  expect(summarize({ ...conflict, state: "CLOSED" }, batch.repo).conflict).toBeFalse();
  const unknown = summarize({ ...pr, mergeable: "UNKNOWN" }, batch.repo);
  const old = { ...batch, items: [{ ...item, conflict: true }] };
  expect(classify([unknown], [old])[0].conflict).toBeFalse();
});
test("older open PRs gain and lose conflicts when only the base moves", async () => {
  const metrics = new Metrics(new Queue().db);
  const source = { ...pr, headRefName: "stitch/demo", updatedAt: "2020-01-01" };
  const page = (nodes: unknown[], hasNextPage = false) =>
    Response.json({
      data: {
        repository: {
          pullRequests: {
            nodes,
            pageInfo: { hasNextPage, endCursor: "older" },
          },
        },
      },
    });
  await metrics.sync(batch.repo, (async () => page([source])) as unknown as typeof fetch);
  for (const mergeable of ["CONFLICTING", "MERGEABLE"]) {
    const queries: any[] = [];
    const request = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      queries.push(body);
      if (queries.length === 1)
        return page([{ ...source, number: 50, headRefName: "other" }], true);
      return page([{ ...source, mergeable }]);
    };
    await metrics.sync(batch.repo, request as unknown as typeof fetch);
    expect(queries[1].query).toContain("states:[OPEN]");
    expect(queries[1].variables.after).toBeNull();
    expect(metrics.rows()[0].conflict).toBe(mergeable === "CONFLICTING");
  }
});
test("history never equates a hold to a verdict or infers a missing model", () => {
  const old = {
    ...batch,
    state: "hold",
    items: [{ ...item, lines: undefined }],
  };
  const [report] = batchSummaries([old]);
  expect(report.items[0].classification).toBeUndefined();
  expect(report.review).toBeUndefined();
  expect(report.verdict).toBe("unknown");
  expect(reviewVerdict({ ...old, message: blockedReview })).toBe("blocked");
  expect(reviewVerdict({ ...old, head: "accepted", message: "CI timeout" })).toBe("ok");
});
async function review(outcome: string, session = "abc") {
  const worker = new Worker(new Queue(), () => async (path) => {
    if (path.startsWith("git/matching-refs/"))
      return [{ ref: "refs/heads/claude/stitch-demo", object: { sha: "result" } }];
    if (path === "commits/result")
      return {
        sha: "result",
        commit: {
          message:
            "Stitch-Result: demo " +
            outcome +
            "\nClaude-Session: https://claude.ai/code/session_" +
            session,
        },
        parents: [{ sha: "base" }],
        files: [{ filename: "src/button.ts", patch: "+" }],
        stats: { total: 10 },
      };
    if (path === "branches/develop") return { commit: { sha: "new" } };
    throw Error(path);
  });
  await worker.step({ ...batch });
  return worker.all()[0];
}
test("only a verified blocked result counts as a review on this revision", async () => {
  const blocked = await review("blocked");
  expect(blocked).toMatchObject({ state: "hold", reviewVerdict: "blocked" });
  const row = summarize(pr, batch.repo);
  expect(classify([row], [blocked])[0]).toMatchObject({
    reviewed: true,
    githubReviewed: false,
    rejected: false,
  });
  expect(classify([{ ...row, sha: "new" }], [blocked])[0].reviewed).toBeFalse();
  expect(reviewVerdict(await review("blocked", "other"))).toBe("unknown");
  expect(reviewVerdict(await review("malformed"))).toBe("unknown");
});
test("a later stale input holds integration without discarding a validated verdict", async () => {
  const held = await review("ok");
  expect(held).toMatchObject({
    state: "hold",
    message: "Inputs changed",
    reviewVerdict: "ok",
  });
  const newer = {
    ...batch,
    id: "retry",
    attempt: 2,
    review: classifyReview(batch.items, 2),
  };
  const [row] = classify([summarize(pr, batch.repo)], [newer, held]);
  expect(row.batchId).toBe("retry");
  expect(row.reviewed).toBeFalse();
  expect(batchSummaries([newer, held]).map((b) => b.verdict)).toEqual(["pending", "ok"]);
});
