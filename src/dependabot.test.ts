import { expect, test } from "bun:test";
import { checks } from "./ci-config";
import { completeCodex } from "./codex-queue";
import { Dependencies } from "./dependabot";
import { restorePlatforms } from "./dependency-lock";
import { candidate, claimDependency, projects } from "./dependency-review";
import type { API } from "./github";
import { requests } from "./pc-queue";
import { fullName, Queue } from "./queue";
import { Worker } from "./worker";

const base = "a".repeat(40),
  head = "b".repeat(40),
  other = "c".repeat(40);
const bot = { login: "dependabot[bot]", type: "Bot", id: 49699333 };
const store = "asaichi-coffee";
const original =
  '    "binary": ["binary@1.0.0", "", { "os": "linux", "cpu": "arm", "libc": "glibc" }, "sha512-abc="],';
const missing = original.replace(', "libc": "glibc"', "");
const platformPatch = "-" + original + "\n+" + missing + "\n-old\n+new";
function fixture(repo = store) {
  const db = new Worker(new Queue()).q.db;
  const dest = { full_name: fullName(repo), private: true };
  const pr = {
    number: 12,
    user: { ...bot },
    head: { ref: "dependabot/bun/test", sha: head, repo: dest },
    base: { ref: "develop", sha: base, repo: dest },
    state: "open",
    draft: false,
    merged: false,
    auto_merge: null,
    mergeable: true,
    mergeable_state: "clean",
    labels: [] as { name: string }[],
    requested_teams: [],
    requested_reviewers: [],
    changed_files: 1,
    commits: 1,
  };
  const commit = {
    sha: head,
    author: { ...bot },
    committer: { login: "web-flow" },
    commit: { verification: { verified: true } },
    parents: [{ sha: base }],
  };
  const commits = [commit];
  const file = {
    filename: "package.json",
    sha: other,
    status: "modified",
    patch: "@@ -1 +1 @@\n-old\n+new",
    additions: 1,
    deletions: 1,
  };
  const diff = { base_commit: { sha: base }, merge_base_commit: { sha: base }, files: [file] };
  const run = {
    id: 42,
    run_attempt: 1,
    head_sha: head,
    head_branch: pr.head.ref,
    head_repository: dest,
    event: "pull_request",
    path: ".github/workflows/checks.yml",
    pull_requests: [structuredClone(pr)],
    status: "completed",
    conclusion: "success",
  };
  const runs = [run];
  const jobs = (checks[repo] ?? ["Build"]).map((name, i) => ({
    name,
    id: 60 + i,
    head_sha: head,
    run_id: 42,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    runner_id: 1,
    runner_name: "",
    steps: [{}],
    labels: ["ubuntu-latest"],
    check_run_url: "https://api.github.com/repos/" + fullName(repo) + "/check-runs/" + (60 + i),
  }));
  const writes: unknown[] = [];
  const reviews: unknown[] = [];
  const enabled = repo === store ? [repo] : [];
  const branch = { commit: { sha: base } };
  const hooks = { afterJobs: () => {}, loseReply: false };
  const api: API = async (path, method = "GET", body) => {
    if (method !== "GET") {
      writes.push([path, method, body]);
      if (hooks.loseReply) throw Error("unknown");
      return method === "PATCH" ? { state: "closed", merged: false } : { merged: true, sha: other };
    }
    if (path === "contents/bun.lock?ref=" + head)
      return {
        type: "file",
        encoding: "base64",
        sha: other,
        content: Buffer.from(missing + "\nnew").toString("base64"),
      };
    if (path.startsWith("pulls?")) return [pr];
    if (path === "pulls/12") return pr;
    if (path.startsWith("pulls/12/reviews?")) return reviews;
    if (path === "branches/develop") return branch;
    if (path.startsWith("pulls/12/commits?")) return commits;
    if (path.startsWith("compare/")) return diff;
    if (path.startsWith("actions/workflows?"))
      return { total_count: 1, workflows: [{ path: run.path }] };
    if (path.startsWith("actions/runs?")) return { total_count: runs.length, workflow_runs: runs };
    if (path.includes("/jobs?")) {
      hooks.afterJobs();
      return { total_count: jobs.length, jobs };
    }
    throw Error(path);
  };
  const client = (r: string): API => (r === repo ? api : async () => []);
  const worker = new Dependencies(db, enabled, client, async (x, lock) => {
    writes.push([x.head, lock]);
    return other;
  });
  const claim = () => claimDependency(db, enabled, client);
  async function vote(verdict = "approve") {
    await worker.tick();
    const job = await claim();
    if (!job) throw Error("missing offer");
    const review = JSON.stringify({
      verdict,
      reason: "Evidencia comprobada",
      path: verdict === "repair" ? file.filename : "",
    });
    expect(completeCodex(db, { ...job, review })).toBe(true);
    expect(completeCodex(db, { ...job, review })).toBe(true);
    expect(await claim()).toBeNull();
  }
  function expire() {
    db.run("UPDATE dependency_prs SET updated=0");
  }
  return {
    db,
    worker,
    api,
    pr,
    commits,
    commit,
    branch,
    diff,
    file,
    run,
    runs,
    jobs,
    writes,
    reviews,
    hooks,
    vote,
    claim,
    expire,
  };
}

test("accepts only same-repo bot updates to develop without human holds", async () => {
  const { pr } = fixture();
  expect(candidate(pr, store)).toBe(true);
  for (const change of [
    { user: { ...bot, id: 1 } },
    { user: { ...bot, type: "User" } },
    { draft: true },
    { auto_merge: {} },
    { head: { ...pr.head, ref: "stitch/foo" } },
    { head: { ...pr.head, repo: { full_name: "other/store" } } },
    { base: { ...pr.base, ref: "main" } },
    { requested_reviewers: [{}] },
    { labels: [{ name: "do not merge" }] },
  ]) {
    expect(candidate({ ...pr, ...change }, store)).toBe(false);
  }
});
test("live imports join without registering unrelated repos or merging absent checks", async () => {
  const { worker, db, vote, writes, runs, expire } = fixture("new-import");
  db.run("CREATE TABLE loop_imports(repo TEXT)");
  await worker.tick();
  expect(projects(db, []).has("new-import")).toBe(false);
  db.run("INSERT INTO loop_imports VALUES ('new-import')");
  expect([...projects(db, [])]).toEqual(["stitch-orchestrator", "new-import"]);
  await vote();
  const run = runs.pop()!;
  await worker.tick();
  expect(writes).toEqual([]);
  runs.push(run);
  expire();
  await worker.tick();
  expect(writes).toEqual([["pulls/12/merge", "PUT", { sha: head, merge_method: "merge" }]]);
});
test("unsigned, altered, sensitive or partial changes and requested changes cannot start a review", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => {
      f.commit.commit.verification.verified = false;
    },
    (f: ReturnType<typeof fixture>) => {
      f.commit.author.login = "human";
    },
    (f: ReturnType<typeof fixture>) => {
      f.file.filename = "script.sh";
    },
    (f: ReturnType<typeof fixture>) => {
      f.file.patch = '-foo\n+password = "123456789"';
    },
    (f: ReturnType<typeof fixture>) => {
      f.file.additions++;
    },
    (f: ReturnType<typeof fixture>) => {
      f.reviews.push({ state: "CHANGES_REQUESTED", author_association: "OWNER", user: { id: 1 } });
    },
  ]) {
    const f = fixture();
    mutate(f);
    await f.worker.tick();
    expect(f.worker.busy(store)).toBe(false);
    expect(f.writes).toEqual([]);
  }
});
test("a single subscription claim survives competing PCs, pause, restart and lost merge reply", async () => {
  const f = fixture();
  await f.worker.tick();
  f.db.run("INSERT INTO pauses VALUES(?,1,NULL)", [store]);
  expect(await f.claim()).toBeNull();
  f.db.run("UPDATE pauses SET ended=2");
  const claims = await Promise.all([f.claim(), f.claim()]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const job = claims.find(Boolean)!;
  expect(job.purpose).toBe("dependabot");
  const review = JSON.stringify({ verdict: "approve", reason: "Todo bien", path: "" });
  expect(completeCodex(f.db, { ...job, claim: "0".repeat(32), review })).toBe(false);
  expect(completeCodex(f.db, { ...job, review })).toBe(true);
  f.hooks.loseReply = true;
  await f.worker.tick();
  f.expire();
  await new Dependencies(f.db, [store], (r) => (r === store ? f.api : async () => [])).tick();
  expect(f.writes).toEqual([["pulls/12/merge", "PUT", { sha: head, merge_method: "merge" }]]);
  expect(await f.claim()).toBeNull();
});
test("one expected-head sync, only its verified parent pair can carry the same assessment forward", async () => {
  const f = fixture();
  await f.vote();
  f.diff.merge_base_commit.sha = other;
  await f.worker.tick();
  await f.worker.tick();
  expect(f.writes).toEqual([["pulls/12/update-branch", "PUT", { expected_head_sha: head }]]);
  f.diff.merge_base_commit.sha = base;
  f.pr.head.sha = other;
  f.pr.commits++;
  const merge = {
    ...f.commit,
    author: { ...bot, login: "franprince" },
    sha: other,
    parents: [{ sha: head }, { sha: base }],
  };
  f.commits.push(merge);
  f.run.head_sha = f.run.pull_requests[0].head.sha = other;
  for (const j of f.jobs) j.head_sha = other;
  await f.worker.tick();
  expect(f.writes.at(-1)).toEqual(["pulls/12/merge", "PUT", { sha: other, merge_method: "merge" }]);
  expect(await f.claim()).toBeNull();
});
test("wait and invalid votes never merge, repair and closure run at most once", async () => {
  for (const verdict of ["repair", "obsolete", "wait"]) {
    const f = fixture();
    await f.vote(verdict);
    await f.worker.tick();
    f.expire();
    await f.worker.tick();
    expect(f.writes).toEqual(
      verdict === "wait"
        ? []
        : verdict === "repair"
          ? [["issues/12/comments", "POST", { body: "@dependabot recreate" }]]
          : [["pulls/12", "PATCH", { state: "closed" }]],
    );
  }
});
test("missing, skipped, stale and pending jobs or late review and branch changes cannot authorize merging", async () => {
  for (const change of [
    "absent",
    "skipped",
    "stale",
    "unrun",
    "attempt",
    "pending",
    "review",
    "base",
    "head",
    "dirty",
    "renamed",
    "newer",
  ]) {
    const f = fixture();
    await f.vote();
    if (change === "absent") f.jobs.pop();
    if (change === "skipped") f.jobs[0].conclusion = "skipped";
    if (change === "unrun") f.jobs[0].steps = [];
    if (change === "attempt") f.jobs[0].run_attempt = 2;
    if (change === "stale") f.run.pull_requests[0].base.sha = other;
    if (change === "pending") f.run.status = "queued";
    if (change === "newer") f.runs.push({ ...f.run, id: 43, status: "in_progress" });
    f.hooks.afterJobs = () => {
      if (change === "review") f.pr.labels.push({ name: "rejected" });
      if (change === "base") f.branch.commit.sha = other;
      if (change === "head") f.pr.head.sha = other;
      if (change === "dirty") f.pr.mergeable_state = "blocked";
      if (change === "renamed") f.pr.head.ref = "dependabot/bun/new";
    };
    await f.worker.tick();
    expect(f.writes).toEqual([]);
  }
});
test("only real failures request bounded regeneration, unstarted jobs need the PC billing check", async () => {
  for (const started of [false, true]) {
    const f = fixture();
    await f.vote();
    f.run.conclusion = "failure";
    for (const j of f.jobs) {
      j.conclusion = "failure";
      if (!started) {
        j.runner_id = 0;
        j.steps = [];
      }
    }
    await f.worker.tick();
    if (started) {
      expect(f.writes).toEqual([["issues/12/comments", "POST", { body: "@dependabot recreate" }]]);
      expect(requests(f.db, [store])).toEqual([]);
    } else {
      expect(f.writes).toEqual([]);
      expect(requests(f.db, [store])[0]).toMatchObject({
        dependabot: true,
        pr: 12,
        head,
        base,
        run: 42,
        checkIds: [60, 61, 62, 63],
      });
      expect(requests(f.db, [])).toEqual([]);
      f.runs.push({ ...f.run, id: 43, status: "queued" });
      await f.worker.tick();
      expect(requests(f.db, [store])).toHaveLength(1);
      f.db.run("INSERT INTO pauses VALUES('*',1,NULL)");
      expect(requests(f.db, [store])).toEqual([]);
    }
  }
});

test("native lock repair changes only exact former records and refuses mismatched integrity or versions", () => {
  expect(restorePlatforms(platformPatch, missing + "\nnew")).toBe(original + "\nnew");
  for (const altered of [
    missing.replace("abc", "def"),
    missing.replace("1.0.0", "1.0.1"),
    missing.replace("arm", "x64"),
  ]) {
    expect(restorePlatforms("-" + original + "\n+" + altered, altered)).toBeUndefined();
  }
  expect(restorePlatforms(platformPatch, missing + "\n" + missing)).toBeUndefined();
  expect(restorePlatforms(platformPatch, original)).toBeUndefined();
});
test("repair is one exact-head commit and the corrected evidence requires a new vote", async () => {
  const f = fixture();
  Object.assign(f.file, { filename: "bun.lock", patch: platformPatch, additions: 2, deletions: 2 });
  await f.vote("repair");
  await f.worker.tick();
  f.expire();
  await f.worker.tick();
  expect(f.writes).toEqual([[head, original + "\nnew"]]);
  const fixed = {
    ...f.commit,
    author: { ...bot, login: "franprince" },
    sha: other,
    parents: [{ sha: head }],
  };
  f.commits.push(fixed);
  f.pr.head.sha = other;
  f.pr.commits++;
  Object.assign(f.file, { patch: "-old\n+new", sha: "d".repeat(40), additions: 1, deletions: 1 });
  await f.worker.tick();
  expect((await f.claim())?.change.files[0].patch).toBe("-old\n+new");
  expect(f.writes).toHaveLength(1);
});
test("a signed but unrecorded user commit on a bot PR stays untouched", async () => {
  const f = fixture();
  f.commits.push({
    ...f.commit,
    author: { ...bot, login: "franprince" },
    sha: other,
    parents: [{ sha: head }],
  });
  f.pr.head.sha = other;
  f.pr.commits++;
  await f.worker.tick();
  expect(await f.claim()).toBeNull();
  expect(f.writes).toEqual([]);
});
