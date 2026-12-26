import { expect, test } from "bun:test";
import { type API, GitHubError, githubRetryAt, postMergeAPI } from "./github";
import { PostMergeChecks, readPostMerge } from "./post-merge";
import { fullName } from "./queue";

const sha = "a".repeat(40),
  head = "b".repeat(40),
  pcHead = "c".repeat(40);
const store = "asaichi-coffee",
  bookmark = "bookmark-save";
function run(repo: string, id: number, ref: string, commit = sha) {
  return {
    id,
    run_attempt: 1,
    name: "CI",
    path: ".github/workflows/checks.yml",
    event: "push",
    actor: { login: "franprince" },
    triggering_actor: { login: "franprince" },
    head_repository: { full_name: fullName(repo), private: true },
    head_sha: commit,
    head_branch: ref,
    status: "completed",
    conclusion: "success",
  };
}
function job(r: ReturnType<typeof run>, name = "Verify") {
  return {
    id: r.id * 2,
    name,
    run_id: r.id,
    run_attempt: r.run_attempt,
    head_sha: r.head_sha,
    status: r.status,
    conclusion: r.conclusion,
    runner_id: 12,
    runner_name: "GitHub Actions 12",
    runner_group_name: "GitHub Actions",
    labels: ["ubuntu-latest"],
    steps: [{ name: "private-step" }],
  };
}
function refused(r: ReturnType<typeof run>) {
  return { ...job(r), runner_id: 0, runner_name: "", steps: [] };
}
function pc(r: ReturnType<typeof run>, name = "Verify") {
  return {
    ...job(r, name),
    runner_group_name: "Default",
    runner_name: "stitch-0123456789abcdef",
    labels: ["stitch-pc-" + r.id],
  };
}
const runs = (...rows: unknown[]) => ({ total_count: rows.length, workflow_runs: rows });
const jobs = (...rows: unknown[]) => ({ total_count: rows.length, jobs: rows });
const native = "actions/runs?event=push&head_sha=" + sha + "&per_page=100";
const verification = (ref: string) =>
  "actions/runs?event=push&branch=stitch-pc%2F" + ref + "&per_page=100";

test("only push jobs for the correct project, branch, merge and attempt reach the snapshot", async () => {
  const repo = "brave-video-downloader";
  const r = run(repo, 17, "main");
  let attempt = 1;
  const api: API = async (path) => {
    if (path === "branches/main") return { commit: { sha } };
    if (path === native)
      return runs(
        r,
        { ...r, event: "pull_request" },
        { ...r, head_sha: head },
        run(repo, 23, "develop"),
        run("other", 24, "main"),
      );
    expect(path).toBe("actions/runs/17/attempts/1/jobs?per_page=100");
    return jobs(
      { ...job(r), run_attempt: attempt },
      { ...job(r, "Publish"), conclusion: "skipped" },
      { ...pc(r, "Other"), labels: ["stitch-pc-20"] },
    );
  };
  const report = await readPostMerge(repo, "main", api);
  expect(report.runs).toHaveLength(1);
  expect(report.runs[0].jobs).toEqual([
    { id: 34, name: "Verify", state: "success", runner: "GitHub" },
    { id: 34, name: "Publish", state: "skipped", runner: null },
    { id: 34, name: "Other", state: "success", runner: "unknown" },
  ]);
  expect(JSON.stringify(report)).not.toContain("private-step");
  attempt++;
  await expect(readPostMerge(repo, "main", api)).rejects.toThrow("Incomplete");
});

test("Asaichi matches both hosted attempts, parent and the actual PC jobs", async () => {
  const a = { ...run(store, 21, "main"), conclusion: "failure", run_attempt: 2 };
  const b = { ...run(store, 22, "main"), path: ".github/workflows/post-deploy-smoke.yml" };
  const ref = "production-21-2-22-1";
  const retry = run(store, 23, "stitch-pc/" + ref, pcHead);
  let parent = sha,
    partial = false;
  const api: API = async (path) => {
    if (path === "branches/main") return { commit: { sha } };
    if (path === native) return runs(b, a);
    if (path.includes("/21/")) return jobs(refused(a));
    if (path.includes("/22/")) return jobs(job(b, "Smoke"));
    if (path === verification(ref)) return runs(retry);
    if (path === "git/commits/" + pcHead) return { sha: pcHead, parents: [{ sha: parent }] };
    if (path.includes("/23/"))
      return partial ? jobs(pc(retry)) : jobs(pc(retry), pc(retry, "Smoke"));
    throw Error(path);
  };
  const result = await readPostMerge(store, "main", api);
  expect(result.original.map((x) => x.jobs[0].runner)).toEqual([null, "GitHub"]);
  expect(result.runs[0].jobs.map((j) => j.runner)).toEqual(["PC", "PC"]);
  partial = true;
  await expect(readPostMerge(store, "main", api)).rejects.toThrow("Incomplete");
  parent = head;
  partial = false;
  await expect(readPostMerge(store, "main", api)).rejects.toThrow("Incomplete");
});

test("managed verification follows the Python receipt and never replaces a real failure", async () => {
  const ref = "post-develop-" + sha;
  const a = { ...run(bookmark, 41, "stitch-pc/" + ref, head), conclusion: "failure" };
  const retryRef = ref + "-ce7026fcdf440bb87163";
  const retry = run(bookmark, 42, "stitch-pc/" + retryRef, pcHead);
  let failure = false,
    queued = false;
  const api: API = async (path) => {
    if (path === "branches/develop") return { commit: { sha } };
    if (path === native) return runs();
    if (path === verification(ref)) return runs(a);
    if (path.startsWith("git/commits/")) return { sha: path.split("/")[2], parents: [{ sha }] };
    if (path.includes("/41/")) return jobs(failure ? job(a) : refused(a));
    if (path === verification(retryRef))
      return runs(queued ? { ...retry, status: "queued", conclusion: null } : retry);
    if (path.includes("/42/"))
      return jobs(
        queued
          ? { ...pc(retry), status: "queued", conclusion: null, runner_id: null, runner_name: null }
          : pc(retry),
      );
    throw Error(path);
  };
  const read = () => readPostMerge(bookmark, "develop", api);
  expect((await read()).runs[0].jobs[0].runner).toBe("PC");
  queued = true;
  expect((await read()).runs[0].jobs[0]).toEqual({
    id: 84,
    name: "Verify",
    state: "pending",
    runner: null,
  });
  failure = true;
  const failed = await read();
  expect(failed.original).toEqual([]);
  expect(failed.runs[0].jobs[0]).toEqual({
    id: 82,
    name: "Verify",
    state: "failure",
    runner: "GitHub",
  });
});

test("scoped reads expire independently and follow Nihongo's generated version commit", async () => {
  let fail = false;
  const checks = new PostMergeChecks((repo) => async (path) => {
    if (repo === bookmark && path === "branches/develop") throw new GitHubError(404, "GET", path);
    if (repo === bookmark && fail) throw Error("forbidden");
    if (path === "branches/main")
      return {
        commit: { sha: head, parents: [{ sha }], commit: { message: "chore(release): 1.2.3" } },
      };
    if (path === native || path.includes("branch=") || path.includes(head)) return runs();
    throw Error(path);
  });
  const repo = "nihongo-renshuu";
  const refresh = () => checks.refresh([repo, bookmark], [repo]);
  await refresh();
  expect(checks.snapshot([repo])[repo]).toMatchObject({ sha, branch: "main", runs: [] });
  expect(checks.snapshot([repo])[bookmark]).toBeUndefined();
  expect(checks.snapshot([bookmark])[bookmark].sha).toBe(head);
  fail = true;
  await refresh();
  expect(checks.snapshot([bookmark])[bookmark].stale).toBeTrue();
  expect(checks.snapshot([repo])[repo].stale).toBeUndefined();
  expect(checks.snapshot([repo], Date.now() + 421000)[repo].stale).toBeTrue();
});

test("post-merge access cannot read arbitrary paths, logs or write to a project", () => {
  const api = postMergeAPI("stitch-orchestrator");
  expect(() => api("branches/develop", "PUT", {})).toThrow();
  expect(() => api("actions/jobs/21/logs")).toThrow();
  expect(() => api("branches/../secrets")).toThrow();
  expect(() => postMergeAPI("../other")).toThrow();
});

test("refresh classifies errors into bounded codes, preserves prior readings, and records error-only entries", async () => {
  const errors: Record<string, () => never> = {
    "repo-429": () => {
      throw new GitHubError(429, "GET", "branches/main?opaque=raw-query-detail");
    },
    "repo-401": () => {
      throw new GitHubError(401, "GET", "branches/main");
    },
    "repo-403": () => {
      throw new GitHubError(403, "GET", "branches/main");
    },
    "repo-missing-auth": () => {
      throw Error("Missing GITHUB_TOKEN");
    },
    "repo-404": () => {
      throw new GitHubError(404, "GET", "branches/main");
    },
    "repo-incomplete": () => {
      throw Error("unused");
    },
    "repo-upstream": () => {
      throw Error("raw upstream failure internal-error-detail");
    },
  };
  let failPrior = false;
  const checks = new PostMergeChecks((repo) => async (path) => {
    if (repo === "repo-incomplete") {
      if (path === "branches/main") return { commit: { sha: "not-a-sha" } };
    }
    if (repo === "repo-prior") {
      if (failPrior) throw new GitHubError(502, "GET", path);
      if (path === "branches/main") return { commit: { sha } };
      if (path === native) return runs({ ...run(repo, 50, "main"), conclusion: "failure" });
      return jobs({ ...job(run(repo, 50, "main")), conclusion: "failure" });
    }
    errors[repo]();
  });

  const repos = [
    "repo-429",
    "repo-401",
    "repo-403",
    "repo-missing-auth",
    "repo-404",
    "repo-incomplete",
    "repo-upstream",
    "repo-prior",
  ];
  await checks.refresh(repos, repos);
  const first = checks.snapshot(repos);

  expect(first["repo-429"]).toMatchObject({
    branch: "main",
    sha: null,
    at: 0,
    stale: true,
    runs: [],
    original: [],
    error: { code: "rate_limited" },
  });
  expect(first["repo-429"].error?.at).toBeGreaterThan(0);
  expect(first["repo-401"].error?.code).toBe("unauthorized");
  expect(first["repo-403"].error?.code).toBe("unauthorized");
  expect(first["repo-missing-auth"].error?.code).toBe("unauthorized");
  expect(first["repo-404"].error?.code).toBe("branch_missing");
  expect(first["repo-incomplete"].error?.code).toBe("incomplete_evidence");
  expect(first["repo-upstream"].error?.code).toBe("upstream_error");
  expect(JSON.stringify(first)).not.toContain("internal-error-detail");
  expect(JSON.stringify(first)).not.toContain("raw-query-detail");
  expect(JSON.stringify(first)).not.toContain("raw upstream failure");

  // Prior failing reading becomes stale with error metadata when subsequent refresh fails
  expect(first["repo-prior"].stale).toBeUndefined();
  expect(first["repo-prior"].runs[0].jobs[0].id).toBe(100);
  failPrior = true;
  await checks.refresh(repos, repos);
  const second = checks.snapshot(repos);
  expect(second["repo-prior"].sha).toBe(sha);
  expect(second["repo-prior"].stale).toBeTrue();
  expect(second["repo-prior"].error?.code).toBe("upstream_error");
  expect(second["repo-prior"].error?.at).toBeGreaterThanOrEqual(first["repo-prior"].at);
  expect(second["repo-prior"].runs[0].state).toBe("failure");

  // Subsequent successful refresh clears stale and error
  failPrior = false;
  await checks.refresh(["repo-prior"], ["repo-prior"]);
  const recovered = checks.snapshot(["repo-prior"]);
  expect(recovered["repo-prior"].stale).toBeUndefined();
  expect(recovered["repo-prior"].error).toBeUndefined();
});

test("refresh records rate_limited without polling when githubRetryAt is active", async () => {
  const prevToken = process.env.GITHUB_TOKEN;
  const testToken = "test-post-merge-rate-limit-token-" + Date.now();
  process.env.GITHUB_TOKEN = testToken;
  try {
    // Trigger REST rate limit via postMergeAPI with a mock 429 response
    const mockFetch = (async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "120" },
      })) as unknown as typeof fetch;
    await expect(postMergeAPI(store, mockFetch)("branches/main")).rejects.toThrow("429");
    expect(githubRetryAt()).toBeGreaterThan(Date.now());

    let clientCalls = 0;
    const checks = new PostMergeChecks(() => async () => {
      clientCalls++;
      throw Error("should not be called while rate limited");
    });
    await checks.refresh([store, bookmark], [store]);
    expect(clientCalls).toBe(0);
    const snap = checks.snapshot([store, bookmark]);
    expect(snap[store]).toMatchObject({
      branch: "main",
      sha: null,
      at: 0,
      stale: true,
      error: { code: "rate_limited" },
    });
    expect(snap[bookmark]).toMatchObject({
      branch: "develop",
      sha: null,
      at: 0,
      stale: true,
      error: { code: "rate_limited" },
    });
  } finally {
    // Rotate token to clear module-level githubRetryAt lockout
    process.env.GITHUB_TOKEN = prevToken ?? "cleared-token-" + Date.now();
    try {
      await postMergeAPI(store, (async () =>
        Response.json({ commit: { sha } })) as unknown as typeof fetch)("branches/main");
    } catch {
      // ignore cleanup error
    }
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
  }
});

test("refresh only classifies 404 as branch_missing when the branch lookup itself fails", async () => {
  const checks = new PostMergeChecks((repo) => async (path) => {
    if (repo === "branch-404") throw new GitHubError(404, "GET", path);
    if (repo === "develop-and-main-404") throw new GitHubError(404, "GET", path);
    if (repo === "runs-404") {
      if (path === "branches/main") return { commit: { sha } };
      throw new GitHubError(404, "GET", path);
    }
    if (repo === "jobs-404") {
      if (path === "branches/main") return { commit: { sha } };
      if (path === native) return runs(run(repo, 61, "main"));
      throw new GitHubError(404, "GET", path);
    }
    if (repo === "fallback-runs-404") {
      if (path === "branches/develop") throw new GitHubError(404, "GET", path);
      if (path === "branches/main") return { commit: { sha } };
      throw new GitHubError(404, "GET", path);
    }
    throw Error("unexpected repo " + repo);
  });

  const repos = ["branch-404", "develop-and-main-404", "runs-404", "jobs-404", "fallback-runs-404"];
  await checks.refresh(repos, ["branch-404", "runs-404", "jobs-404"]);
  const snap = checks.snapshot(repos);

  expect(snap["branch-404"].error?.code).toBe("branch_missing");
  expect(snap["develop-and-main-404"].error?.code).toBe("branch_missing");
  expect(snap["runs-404"].error?.code).toBe("upstream_error");
  expect(snap["jobs-404"].error?.code).toBe("upstream_error");
  expect(snap["fallback-runs-404"].error?.code).toBe("upstream_error");
});
