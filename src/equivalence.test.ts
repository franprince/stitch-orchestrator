import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sameReset } from "./equivalence";
import type { API } from "./github";
import { Queue } from "./queue";
import { type Batch, Worker } from "./worker";

const path = "src/lib/theme/__tests__/theme-context.test.tsx";
const source = `import { afterEach, beforeEach, expect, it } from "bun:test"
function resetThemeDomState() {
  localStorage.clear()
}
beforeEach(resetThemeDomState)
afterEach(resetThemeDomState)
it("resets", () => expect(localStorage.length).toBe(0))
`;
const base = source.replaceAll("resetThemeDomState", "resetThemeTestDom");
test("only rename a local function and both Bun lifecycle references", async () => {
  expect(await sameReset(path, source, base)).toBeTrue();
  for (const change of [
    base.replace("toBe(0)", "toBe(1)"),
    base.replace("clear()", "clear(1)"),
    base.replace("beforeEach(reset", "afterEach(reset"),
    base.replace("function", "export function"),
    base.replace("bun:test", "other"),
    base.replace("resetThemeTestDom", "resetOther"),
  ])
    expect(await sameReset(path, source, change)).toBeFalse();
  for (const extra of [
    "\nresetThemeDomState()",
    "\nconst s='resetThemeDomState'",
    "\n// resetThemeDomState",
  ])
    expect(
      await sameReset(
        path,
        source + extra,
        base + extra.replaceAll("resetThemeDomState", "resetThemeTestDom"),
      ),
    ).toBeFalse();
});
test("type-only Bun hooks cannot prove a reset rename", async () => {
  for (const clause of ["import type { afterEach", "import { type afterEach"]) {
    const change = (text: string) => text.replace("import { afterEach", clause);
    expect(await sameReset(path, change(source), change(base))).toBeFalse();
  }
});

async function run(
  opts: {
    text?: string;
    move?: boolean;
    again?: boolean;
    badSession?: boolean;
    mode?: string;
    otherMissing?: boolean;
    truncated?: boolean;
    changedHead?: boolean;
  } = {},
) {
  const b: Batch = {
    repo: "nihongo-renshuu",
    id: "cbce499",
    attempt: 1,
    started: Date.now(),
    state: "awaiting",
    session: "cse_review",
    base_sha: "old",
    items: [
      {
        pr: 243,
        head_sha: "source",
        paths: ["src/main.ts", path, ...(opts.otherMissing ? ["src/other.ts"] : [])],
      },
    ],
    recoveredFrom: opts.again ? "prior" : undefined,
  };
  const blob = (s: string) => {
    const size = Buffer.byteLength(s);
    return {
      size,
      sha: createHash("sha1")
        .update("blob " + size + "\0" + s)
        .digest("hex"),
      content: Buffer.from(s).toString("base64"),
      encoding: "base64",
    };
  };
  const a = blob(source),
    z = blob(opts.text ?? base);
  const writes: string[] = [];
  const api: API = async (p, m, body) => {
    if (m) {
      writes.push(p);
      expect(p).toBe("pulls");
      expect(JSON.stringify(body)).toContain("Test equivalente");
      return { number: 300 };
    }
    if (p.startsWith("git/matching"))
      return [{ ref: "refs/heads/claude/stitch-cbce499", object: { sha: "result" } }];
    if (p.startsWith("actions/runs?")) return { workflow_runs: [] };
    if (p === "commits/result")
      return {
        sha: "result",
        commit: {
          message:
            "Stitch-Result: cbce499 ok\nClaude-Session: https://claude.ai/code/session_" +
            (opts.badSession ? "other" : "review"),
        },
        parents: [{ sha: "old" }],
        files: [{ filename: "src/main.ts", patch: "+" }],
        stats: { total: 5 },
      };
    const f = p.includes("source") ? a : z;
    if (p.startsWith("git/trees/"))
      return {
        truncated: opts.truncated,
        tree: [
          {
            path,
            mode: opts.mode ?? "100644",
            type: "blob",
            sha: f.sha,
            size: f.size,
          },
        ],
      };
    if (p.startsWith("git/blobs/")) return p.endsWith(a.sha) ? a : z;
    if (p.startsWith("contents/.github/workflows/")) return blob("on: pull_request");
    if (p.startsWith("contents/")) return { type: "file", sha: f.sha };
    if (p === "branches/develop") return { commit: { sha: opts.move ? "new" : "old" } };
    if (p === "pulls/243")
      return {
        state: "open",
        base: { ref: "develop" },
        head: {
          ref: "stitch/a",
          sha: opts.changedHead ? "edited" : "source",
          repo: { full_name: "franprince/nihongo-renshuu" },
        },
      };
    if (p.startsWith("pulls?")) return [];
    throw Error(p);
  };
  const w = new Worker(new Queue(), () => api);
  await w.step(b);
  return { b: w.all()[0], writes };
}
test("cbce499 proceeds to CI with proof without dispatching another review", async () => {
  for (const [text, kind] of [
    [source, "identical"],
    [base, "reset-rename"],
  ]) {
    const { b, writes } = await run({ text });
    expect(b).toMatchObject({
      state: "checking",
      pr: 300,
      proof: { path, kind },
    });
    expect(writes).toEqual(["pulls"]);
  }
});
test("never open integration PR on an unverified omission or stale result", async () => {
  for (const opt of [
    { text: base + "// extra" },
    { mode: "120000" },
    { badSession: true },
    { otherMissing: true },
    { truncated: true },
    { changedHead: true },
    { move: true, again: true },
    { move: true, changedHead: true },
  ]) {
    const { b, writes } = await run(opt);
    expect(b.state).toBe("hold");
    expect(writes).toEqual([]);
  }
  const { b, writes } = await run({ move: true });
  expect(b.state).toBe("requeued");
  expect(writes).toEqual([]);
});
