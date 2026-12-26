import { expect, test } from "bun:test";
import { claimCodex } from "./codex-queue";
import { projects } from "./dependency-review";
import type { API } from "./github";
import { githubFeedback } from "./github-review";
import { ownRepo } from "./loop-api";
import { LoopApps } from "./loop-apps";
import { LoopEffects } from "./loop-effects";
import { prepareReview } from "./primary-review";
import { Queue } from "./queue";
import { ReviewControls } from "./quota";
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

test("EXPLAIN QUERY PLAN for claimCodex uses idx_loop_effects_codex_retry without a temp B-tree", () => {
  const { db } = new Queue();
  new LoopEffects(db);
  const plan = db
    .query<{ detail: string }, [number]>(`
      EXPLAIN QUERY PLAN
      SELECT id,repo,subject,kind,created,result FROM loop_effects e
      WHERE kind IN ('routine-review','routine-scope','routine-selection','routine-opinion','review') AND state='retry' AND created>?
        AND json_extract(result,'$.provider')='codex'
        AND rowid=(SELECT rowid FROM loop_effects
          WHERE repo=e.repo AND kind=e.kind AND subject=e.subject
          ORDER BY created DESC,rowid DESC LIMIT 1)
      ORDER BY created,rowid LIMIT 12`)
    .all(Date.now() - 300_000)
    .map((r) => r.detail)
    .join(" | ");
  expect(plan).toContain("SEARCH e USING INDEX idx_loop_effects_codex_retry");
  expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

test("claimCodex caches branches/develop per repo, skips inspectSource on stale bases, fetches pulls/{pr} once, and snapshots readiness", async () => {
  const repo = "cached-app";
  const staleBase = "c".repeat(40);
  const { db } = new Queue();
  new LoopEffects(db);
  new LoopApps(
    db,
    [repo],
    () => "",
    () => false,
    "",
  );
  new ReviewControls(db);

  const files = [
    {
      filename: "src/calc.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-return x;\n+return x+1;",
    },
  ];
  const makePr = (num: number) => ({
    number: num,
    state: "open",
    draft: false,
    merged: false,
    labels: [],
    changed_files: 1,
    additions: 1,
    deletions: 1,
    head: { sha: head, ref: `stitch/pr-${num}`, repo: { full_name: `franprince/${repo}` } },
    base: { sha: base, ref: "develop" },
    mergeable: true,
    mergeable_state: "clean",
  });
  const baseApi =
    (num: number): API =>
    async (path) => {
      if (path === `pulls/${num}`) return makePr(num);
      if (path === "branches/develop") return { commit: { sha: base } };
      if (path === `pulls/${num}/files?per_page=100`) return files;
      if (path.startsWith("compare/"))
        return { base_commit: { sha: base }, merge_base_commit: { sha: base }, files };
      return [];
    };

  const validPr = 111;
  const { sha256: validPatch } = prepareReview(
    await fromGitHub(baseApi(validPr), repo, base, {
      pr: validPr,
      head_sha: head,
      paths: ["src/calc.ts"],
      lines: 2,
    }),
  );

  const now = Date.now();
  // Queue 11 stale-base offers followed by 1 valid offer for the same repository.
  for (let i = 0; i < 12; i++) {
    const prNum = 100 + i;
    const isValid = prNum === validPr;
    const offerBase = isValid ? base : staleBase;
    const offer = {
      provider: "codex",
      purpose: "review",
      pr: prNum,
      sha: head,
      base: offerBase,
      patch: validPatch,
      proof: { patch: validPatch, hold: "hold" },
      context: { title: `Fix ${prNum}`, goals: ["Quality"], inactive: false, blocked: false },
    };
    db.run("INSERT INTO loop_effects VALUES(?, ?, 'routine-review', ?, ?, 1, 'retry', ?)", [
      String(i).padStart(64, "0"),
      repo,
      `${repo}/${prNum}`,
      now - (12 - i) * 100,
      JSON.stringify(offer),
    ]);
  }

  let readinessQueries = 0;
  const origQuery = db.query.bind(db);
  (db as unknown as { query: typeof db.query }).query = ((sql: string) => {
    if (/review_controls|pauses|loop_imports|sqlite_master/i.test(sql)) readinessQueries++;
    return origQuery(sql);
  }) as typeof db.query;

  const calls: string[] = [];
  const env = {
    ENABLED_REPOS: repo,
    CACHED_APP_LOOP_REVIEW_ROUTINE_ID: "trig_cached",
    CACHED_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok_cached",
  };
  let job: Awaited<ReturnType<typeof claimCodex>>;
  try {
    job = await claimCodex(db, env, (_r, prNum) => async (path) => {
      calls.push(path);
      return baseApi(prNum)(path);
    });
  } finally {
    (db as unknown as { query: typeof db.query }).query = origQuery;
  }

  expect(job).not.toBeNull();
  expect(job?.id).toBe(String(11).padStart(64, "0"));
  // branches/develop is fetched once for the repo, stale offers skip inspectSource, and pulls/111 is fetched once.
  expect(calls.filter((p) => p === "branches/develop")).toHaveLength(1);
  expect(calls.filter((p) => p === `pulls/${validPr}`)).toHaveLength(1);
  expect(calls.some((p) => /^pulls\/10\d/.test(p) || p.startsWith("pulls/110"))).toBeFalse();
  expect(calls).toEqual([
    "branches/develop",
    `pulls/${validPr}`,
    `pulls/${validPr}/files?per_page=100`,
    `compare/${base}...${head}?per_page=1`,
  ]);
  // 4 snapshot queries + 4 controls.guard() pause checks + 4 fresh take() readiness queries = 12.
  expect(readinessQueries).toBe(12);
});

test("claimCodex runs fromGitHub and githubFeedback in parallel for routine-opinion and fetches pulls/{pr} once", async () => {
  const repo = "opinion-app";
  const { db } = new Queue();
  new LoopEffects(db);
  new LoopApps(
    db,
    [repo],
    () => "",
    () => false,
    "",
  );
  const controls = new ReviewControls(db);
  const settings = controls.read();
  settings.projects = { [repo]: { ci: "auto", reviewer: "codex", opinion: "codex" } };
  db.run("UPDATE review_controls SET data=? WHERE id=1", [JSON.stringify(settings)]);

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
    number: 55,
    state: "open",
    draft: false,
    merged: false,
    labels: [],
    changed_files: 1,
    additions: 1,
    deletions: 1,
    head: { sha: head, ref: "stitch/opinion", repo: { full_name: `franprince/${repo}` } },
    base: { sha: base, ref: "develop" },
    mergeable: true,
    mergeable_state: "clean",
  };
  const baseApi: API = async (path) => {
    if (path === "pulls/55") return pr;
    if (path === "branches/develop") return { commit: { sha: base } };
    if (path === "pulls/55/files?per_page=100") return files;
    if (path.startsWith("compare/"))
      return { base_commit: { sha: base }, merge_base_commit: { sha: base }, files };
    if (path === "issues/55/comments?per_page=100") return [];
    if (path === "pulls/55/reviews?per_page=100") return [];
    return [];
  };

  const { sha256 } = prepareReview(
    await fromGitHub(baseApi, repo, base, {
      pr: 55,
      head_sha: head,
      paths: ["src/calc.ts"],
      lines: 2,
    }),
  );
  const feedbackDigest = (await githubFeedback(baseApi, { pr: 55, head_sha: head })).digest;

  const offer = {
    provider: "codex",
    purpose: "opinion",
    pr: 55,
    sha: head,
    base,
    patch: sha256,
    feedback: feedbackDigest,
  };
  db.run("INSERT INTO loop_effects VALUES(?, ?, 'routine-opinion', ?, ?, 1, 'retry', ?)", [
    "f".repeat(64),
    repo,
    `${repo}/55`,
    Date.now(),
    JSON.stringify(offer),
  ]);

  // Barrier proving compare (fromGitHub) and issues/comments + pulls/reviews (githubFeedback) overlap in flight.
  const parallelPaths = new Set([
    `compare/${base}...${head}?per_page=1`,
    "issues/55/comments?per_page=100",
    "pulls/55/reviews?per_page=100",
  ]);
  const calls: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let parallelArrived = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const env = {
    ENABLED_REPOS: repo,
    OPINION_APP_LOOP_REVIEW_ROUTINE_ID: "trig_opinion",
    OPINION_APP_LOOP_REVIEW_ROUTINE_TOKEN: "tok_opinion",
  };
  const job = await claimCodex(db, env, () => async (path) => {
    calls.push(path);
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    try {
      if (parallelPaths.has(path)) {
        parallelArrived++;
        if (parallelArrived === parallelPaths.size) releaseBarrier();
        await Promise.race([
          barrier,
          Bun.sleep(500).then(() => {
            throw new Error("Expected fromGitHub and githubFeedback to run in parallel");
          }),
        ]);
      }
      return await baseApi(path);
    } finally {
      inFlight--;
    }
  });

  expect(job).not.toBeNull();
  expect(job?.id).toBe("f".repeat(64));
  expect(job?.purpose).toBe("opinion");
  expect(maxConcurrent).toBe(3);
  expect(calls.filter((p) => p === "pulls/55")).toHaveLength(1);
  expect(calls.filter((p) => p === "branches/develop")).toHaveLength(1);
  expect(calls).toHaveLength(6);
});
