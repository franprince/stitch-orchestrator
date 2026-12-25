import { expect, test } from "bun:test";
import { claimCodex } from "./codex-queue";
import { projects } from "./dependency-review";
import type { API } from "./github";
import { ownRepo } from "./loop-api";
import { LoopApps } from "./loop-apps";
import { LoopEffects } from "./loop-effects";
import { prepareReview } from "./primary-review";
import { Queue } from "./queue";
import { fromGitHub } from "./review-patch";

const base = "b".repeat(40);
const head = "a".repeat(40);

test("Codex projects include the worker, enabled aliases and live imports even on first setup", () => {
  const { db } = new Queue();
  const enabled = ["nihongo-renshuu", "video-downloader-plugin"];
  expect(projects(db, enabled)).toEqual(
    new Set([ownRepo, "nihongo-renshuu", "brave-video-downloader"]),
  );
  new LoopApps(
    db,
    enabled,
    () => "",
    () => false,
    "",
  );
  db.run("INSERT INTO loop_imports VALUES('bookmark-save','ws-bm')");
  expect(projects(db, enabled).has("bookmark-save")).toBeTrue();
});

test("Codex rechecks imported apps before handing off a queued review", async () => {
  const repo = "fresh-loop-app";
  const { db } = new Queue();
  new LoopEffects(db);
  new LoopApps(
    db,
    [],
    () => "",
    () => false,
    "",
  );
  db.run("INSERT INTO loop_imports VALUES(?, ?)", [repo, "ws-fresh"]);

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
  const removed = await claimCodex(db, env, () => async (path) => {
    if (path === "branches/develop") db.run("DELETE FROM loop_imports WHERE repo=?", [repo]);
    return api(path);
  });
  expect(removed).toBeNull();
  expect(db.query("SELECT state FROM loop_effects").get()).toEqual({ state: "retry" });
  let reads = 0;
  expect(
    await claimCodex(db, env, () => {
      reads++;
      return api;
    }),
  ).toBeNull();
  expect(reads).toBe(0);
  db.run("INSERT INTO loop_imports VALUES(?, ?)", [repo, "ws-fresh"]);
  const job = await claimCodex(db, env, () => api);
  expect(job).not.toBeNull();
  expect(job?.id).toBe("a".repeat(64));
  expect(job?.purpose).toBe("review");
  expect(job?.change).toMatchObject({ repo, pr: 42, head_sha: head, base_sha: base });
});
