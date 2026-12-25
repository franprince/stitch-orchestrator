import { expect, test } from "bun:test";
import { claimCodex, codexPullClient } from "./codex-queue";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import { LoopEffects } from "./loop-effects";
import { prepareReview } from "./primary-review";
import { Queue } from "./queue";
import { fromGitHub } from "./review-patch";

const base = "b".repeat(40);
const head = "a".repeat(40);

function makeStubClient(): {
  calls: string[];
  client: (repo: string, pr: number, sha: string) => API;
} {
  const calls: string[] = [];
  const client = (repo: string, pr: number, sha: string): API => {
    calls.push(`${repo}#${pr}@${sha}`);
    return async () => ({});
  };
  return { calls, client };
}

test("codexPullClient allows ownRepo, enabled repos (including rename aliases), and imported Loop apps", () => {
  const { db } = new Queue();
  db.run("CREATE TABLE loop_imports(repo TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE)");
  db.run("INSERT INTO loop_imports(repo, workspace) VALUES(?, ?)", ["bookmark-save", "ws-bm"]);
  db.run("INSERT INTO loop_imports(repo, workspace) VALUES(?, ?)", ["fresh-loop-app", "ws-fresh"]);

  const { calls, client } = makeStubClient();
  const pull = codexPullClient(db, ["nihongo-renshuu", "video-downloader-plugin"], client);

  pull(ownRepo, 1, head);
  pull("nihongo-renshuu", 2, head);
  pull("brave-video-downloader", 3, head);
  pull("bookmark-save", 4, head);
  pull("fresh-loop-app", 5, head);

  expect(calls).toEqual([
    `${ownRepo}#1@${head}`,
    `nihongo-renshuu#2@${head}`,
    `brave-video-downloader#3@${head}`,
    `bookmark-save#4@${head}`,
    `fresh-loop-app#5@${head}`,
  ]);
  expect(() => pull("unlisted-repo", 6, head)).toThrow("Unsupported project");
});

test("codexPullClient works when loop_imports table does not yet exist", () => {
  const { db } = new Queue();
  const { calls, client } = makeStubClient();
  const pull = codexPullClient(db, ["spoty-stats"], client);

  pull(ownRepo, 10, head);
  pull("spoty-stats", 11, head);

  expect(calls).toEqual([`${ownRepo}#10@${head}`, `spoty-stats#11@${head}`]);
  expect(() => pull("fresh-loop-app", 12, head)).toThrow("Unsupported project");
});

test("claimCodex claims a queued review for a dynamically imported Loop app via codexPullClient", async () => {
  const repo = "fresh-loop-app";
  const { db } = new Queue();
  new LoopEffects(db);
  db.run("CREATE TABLE loop_imports(repo TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE)");
  db.run("INSERT INTO loop_imports(repo, workspace) VALUES(?, ?)", [repo, "ws-fresh"]);
  db.run("CREATE TABLE review_controls(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)");
  db.run("INSERT INTO review_controls VALUES(1, ?)", [
    JSON.stringify({ limit: 6, caps: {}, paused: false, revision: 0 }),
  ]);
  db.run("CREATE TABLE pauses(scope TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER)");

  const files = [
    {
      filename: "src/calc.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-return x;\n+return x+1;",
    },
  ];
  const pr = {
    number: 42,
    state: "open",
    draft: false,
    merged: false,
    labels: [],
    changed_files: 1,
    additions: 1,
    deletions: 1,
    head: { sha: head, ref: "stitch/calc", repo: { full_name: `franprince/${repo}` } },
    base: { sha: base, ref: "develop" },
    mergeable: true,
    mergeable_state: "clean",
  };
  const api: API = async (path) => {
    if (path === "pulls/42") return pr;
    if (path === "branches/develop") return { commit: { sha: base } };
    if (path === "pulls/42/files?per_page=100") return files;
    if (path.startsWith("compare/"))
      return { base_commit: { sha: base }, merge_base_commit: { sha: base }, files };
    return [];
  };

  const { sha256 } = prepareReview(
    await fromGitHub(api, repo, base, {
      pr: 42,
      head_sha: head,
      paths: ["src/calc.ts"],
      lines: 2,
    }),
  );
  const offer = {
    provider: "codex",
    purpose: "review",
    pr: 42,
    sha: head,
    base,
    patch: sha256,
    proof: { patch: sha256, hold: "hold" },
    context: { title: "Fix calc", goals: ["Quality"], inactive: false, blocked: false },
    autonomous: true,
  };
  db.run("INSERT INTO loop_effects VALUES(?, ?, 'routine-review', ?, ?, 1, 'retry', ?)", [
    "a".repeat(64),
    repo,
    `${repo}/42`,
    Date.now(),
    JSON.stringify(offer),
  ]);

  const env = {
    FRESH_LOOP_APP_LOOP_REVIEW_ROUTINE_ID: "trig_fresh",
    FRESH_LOOP_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok_fresh",
  };
  const job = await claimCodex(
    db,
    env,
    codexPullClient(db, [], () => api),
  );
  expect(job).not.toBeNull();
  expect(job?.id).toBe("a".repeat(64));
  expect(job?.purpose).toBe("review");
  expect(job?.change).toMatchObject({ repo, pr: 42, head_sha: head, base_sha: base });
});
