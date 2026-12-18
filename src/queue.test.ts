import { test, expect } from "bun:test";
import { collect, Queue, type Pull } from "./queue";
import { dispatch } from "./routine";

const repo = "nihongo-renshuu";
const sha = "a".repeat(40);
const p: Pull = {
  number: 1,
  title: "test",
  created_at: "2026-12-17",
  draft: false,
  base: { ref: "develop" },
  head: { sha, ref: "stitch/a", repo: { full_name: "franprince/" + repo } },
};

test("pagination ignores forks, other targets and non-Stitch branches", async () => {
  const rows = await collect(repo, async (n) =>
    n === 1
      ? Array(100).fill({ ...p, head: { ...p.head, repo: null } })
      : [
          p,
          { ...p, base: { ref: "main" } },
          { ...p, head: { ...p.head, ref: "fix/x" } },
        ],
  );
  expect(rows).toEqual([p]);
});
test("resync, changed SHA and closed PR", () => {
  const q = new Queue();
  q.replace(repo, [p]);
  q.replace(repo, [p]);
  expect(q.list()).toHaveLength(1);
  q.replace(repo, [{ ...p, head: { ...p.head, sha: "b".repeat(40) } }]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
  q.replace(repo, []);
  expect(q.list()).toHaveLength(0);
});
test("draft is held", () => {
  const q = new Queue();
  q.replace(repo, [{ ...p, draft: true }]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
});
test("one session across repos, including after closing the active PR", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  q.replace("spoty-stats", [p]);
  const mock = (async () =>
    Response.json({ claude_code_session_id: "session_123" })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).toBe(
    "session_123",
  );
  q.replace(repo, []);
  expect(() => q.claim("spoty-stats", 1, sha)).toThrow();
  q.finish(repo, 1, sha, "done");
  q.replace(repo, [p]);
  expect(() => q.claim(repo, 1, sha)).toThrow();
  q.claim("spoty-stats", 1, sha);
});
test("ambiguous delivery blocks duplicate review", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const mock = (async () => {
    throw Error("timeout");
  }) as unknown as typeof fetch;
  await expect(
    dispatch(q, repo, 1, sha, "trig_test", "mock", mock),
  ).rejects.toThrow();
  q.replace(repo, [p]);
  expect(q.list()[0].state).toBe("unknown");
  expect(() => q.claim(repo, 1, sha)).toThrow();
});

test("accepts Claude cloud cse IDs and records the run", async () => {
  const q = new Queue();
  q.replace(repo, [p]);
  const mock = (async () =>
    Response.json({
      type: "routine_fire",
      claude_code_session_id: "cse_123",
      claude_code_session_url: "https://claude.ai/code/cse_123",
    })) as unknown as typeof fetch;
  expect(await dispatch(q, repo, 1, sha, "trig_test", "mock", mock)).toBe(
    "cse_123",
  );
  expect(q.list()[0]).toMatchObject({ state: "running", session: "cse_123" });
});
