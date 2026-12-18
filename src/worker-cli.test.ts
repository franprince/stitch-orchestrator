import { test, expect } from "bun:test";
import { Worker } from "./worker";
import { Queue, fullName } from "./queue";
import { batchSummaries } from "./metrics";
import { resolveBatch } from "./auto-recovery";
import type { API } from "./github";
import type { ReviewCall } from "./primary-review";

const repo = "nihongo-renshuu";
const base_sha = "b".repeat(40);
const items = ["app/style.css", "src/game.ts"].map((path, i) => ({
  pr: 10 + i,
  head_sha: String(i + 1).repeat(40),
  paths: [path],
  lines: 2,
}));

function setup(votes: string[], count = 1) {
  const calls: string[] = [];
  const routines: any[] = [];
  const writes: string[] = [];
  const plan = { repo, base_sha, items: items.slice(0, count) };
  const changes = { base: base_sha, head: false, paused: false };
  const api: API = async (p, m) => {
    if (m && m !== "GET") {
      writes.push(p);
      throw Error("unexpected write");
    }
    if (p === "branches/develop") return { commit: { sha: changes.base } };
    if (p.startsWith("pulls?")) return [await api("pulls/10")];
    const i = items.find(
      (i) => p.includes(i.head_sha) || p.startsWith("pulls/" + i.pr),
    )!;
    if (p.includes("/reviews?")) return [];
    const files = [
      {
        filename: i.paths[0],
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+new",
        additions: 1,
        deletions: 1,
      },
    ];
    if (p.startsWith("compare/"))
      return {
        base_commit: { sha: base_sha },
        merge_base_commit: { sha: base_sha },
        files,
      };
    if (p.includes("/files?")) return files;
    if (p === "pulls/" + i.pr)
      return {
        number: i.pr,
        title: "Update styles",
        created_at: "2026-12-18T00:00:00Z",
        base: { ref: "develop" },
        head: {
          sha: changes.head ? "f".repeat(40) : i.head_sha,
          ref: "stitch/test",
          repo: { full_name: fullName(repo) },
        },
        state: "open",
        draft: false,
        additions: 1,
        deletions: 1,
        changed_files: 1,
      };
    throw Error("Unexpected API request");
  };
  const request = (async (_url: string, o: RequestInit) => {
    routines.push(JSON.parse(JSON.parse(String(o.body)).text));
    return Response.json({ claude_code_session_id: "cse_valid" });
  }) as unknown as typeof fetch;
  const cli: ReviewCall = async (model, input) => {
    calls.push(model);
    const verdict = votes.shift();
    if (verdict === "failure") throw Error("private CLI output");
    if (changes.paused)
      worker.controls.change(new URLSearchParams("revision=0&action=pause"), [
        repo,
      ]);
    return {
      model,
      durationMs: 1,
      review: JSON.stringify({
        verdict,
        reason: "private CLI output",
        path: input.includes("app/style.css") ? "app/style.css" : "src/game.ts",
      }),
    };
  };
  const worker = new Worker(
    new Queue(),
    () => api,
    request,
    {
      NIHONGO_RENSHUU_REVIEW_MODE: "codex",
      NIHONGO_RENSHUU_ROUTINE_ID: "trig_test",
      NIHONGO_RENSHUU_ROUTINE_TOKEN: "fake",
    },
    cli,
  );
  return { worker, calls, writes, routines, plan, changes, api };
}

test("a dashboard request uses the same CLI gate and cannot bypass Opus", async () => {
  const { worker, calls, routines, writes, plan } = setup(["block", "confirm"]);
  const request = { repo, num: 10, sha: plan.items[0].head_sha };
  expect(worker.requests.enqueue(request)).toBeTrue();
  await worker.tick([repo]);
  expect(calls).toEqual(["haiku", "opus"]);
  expect(routines).toEqual([]);
  expect(writes).toEqual([]);
  expect(worker.requests.pending(repo)).toEqual([]);
  expect(worker.all()[0]).toMatchObject({
    manual: true,
    state: "hold",
    reviewVerdict: "blocked",
  });
});
test("a confirmed blocker stops integration and lets only an approved sibling recover", async () => {
  const { worker, calls, writes, routines, plan, api } = setup(
    ["ok", "block", "confirm"],
    2,
  );
  await worker.launch(plan);
  expect(calls).toEqual(["haiku", "codex", "opus"]);
  expect(writes).toEqual([]);
  expect(routines).toEqual([]);
  const [b] = worker.all();
  expect(b.state).toBe("hold");
  expect(b.reviewVerdict).toBe("blocked");
  expect(b.session).toBeUndefined();
  const [view] = batchSummaries([b]);
  expect(view.items[0].primary).toMatchObject({
    model: "haiku",
    verdict: "ok",
  });
  expect(view.items[1].primary).toMatchObject({
    model: "codex",
    verdict: "blocked",
    validation: "confirm",
  });
  expect(JSON.stringify(view)).not.toContain("private CLI output");
  expect(JSON.stringify(view)).not.toContain("src/game.ts");
  expect((await resolveBatch(api, b, [b])).map((r) => r.status)).toEqual([
    "queued",
    "waiting",
  ]);
});
test("a dismissal hands off only the pinned approved inputs for integration", async () => {
  const { worker, calls, routines, plan } = setup(
    ["block", "dismiss", "ok"],
    2,
  );
  await worker.launch(plan);
  expect(calls).toEqual(["haiku", "opus", "codex"]);
  expect(routines).toHaveLength(1);
  expect(routines[0].primary_review[0]).toEqual({
    pr: 10,
    reviewer: "haiku",
    validated_by_opus: true,
    verdict: "ok",
  });
  expect(JSON.stringify(routines)).not.toContain("private CLI output");
  expect(worker.all()[0]).toMatchObject({
    state: "awaiting",
    session: "cse_valid",
  });
  expect(worker.all()[0].head).toBeUndefined();
});
test("stale base or PR, pauses, uncertainty and malformed CLI responses never call the routine", async () => {
  for (const votes of [
    ["ok"],
    ["ok"],
    ["ok"],
    ["block", "uncertain"],
    ["block", "failure"],
    ["failure"],
    ["block", "ok"],
    ["uncertain"],
  ].entries()) {
    const [index, answers] = votes;
    const { worker, calls, plan, routines, changes, writes } = setup(answers);
    if (index === 0) changes.base = "c".repeat(40);
    if (index === 1) changes.head = true;
    if (index === 2) changes.paused = true;
    await worker.launch(plan);
    const [b] = worker.all();
    expect(b.state).toBe("hold");
    expect(b.reviewVerdict).toBeUndefined();
    expect(writes).toEqual([]);
    expect(routines).toEqual([]);
    expect(b.message).not.toContain("private CLI output");
    if (index === 7) expect(calls).toEqual(["haiku"]);
  }
});
