import { expect, test } from "bun:test";
import { Activity } from "./activity";
import { type API, GitHubError, postMergeAPI } from "./github";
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
  const missingTokenMessage = "Missing " + ["GITHUB", "TOKEN"].join("_");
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
      throw Error(missingTokenMessage);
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

test("refresh records rate_limited without polling when retryAt is active", async () => {
  const retryUntil = Date.now() + 120_000;
  let clientCalls = 0;
  const checks = new PostMergeChecks(
    () => async () => {
      clientCalls++;
      throw Error("should not be called while rate limited");
    },
    3,
    4,
    () => retryUntil,
  );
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

test("refresh overlaps repos and workflow job fetches within bounded concurrency caps", async () => {
  const repos = ["repo-1", "repo-2", "repo-3", "repo-4", "repo-5", "repo-6"];
  const activeRepos = new Set<string>();
  const activeJobsByRepo = new Map<string, number>();
  let maxActiveRepos = 0;
  let maxActiveJobsPerRepo = 0;
  let totalInFlight = 0;
  let maxTotalInFlight = 0;

  const checks = new PostMergeChecks((repo) => {
    const repoIndex = repos.indexOf(repo);
    const repoRuns = Array.from({ length: 6 }, (_, i) => ({
      ...run(repo, (repoIndex + 1) * 100 + i + 1, "develop"),
      path: `.github/workflows/w-${i + 1}.yml`,
    }));
    const byId = new Map(repoRuns.map((r) => [r.id, r]));

    return async (path) => {
      activeRepos.add(repo);
      maxActiveRepos = Math.max(maxActiveRepos, activeRepos.size);
      totalInFlight++;
      maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);

      const isJobs = path.includes("/jobs?per_page=100");
      if (isJobs) {
        const nextJobs = (activeJobsByRepo.get(repo) ?? 0) + 1;
        activeJobsByRepo.set(repo, nextJobs);
        maxActiveJobsPerRepo = Math.max(maxActiveJobsPerRepo, nextJobs);
      }

      try {
        await Bun.sleep(15);
        if (path === "branches/develop") return { commit: { sha } };
        if (path === native) return runs(...repoRuns);
        const match = /^actions\/runs\/(\d+)\/attempts\/\d+\/jobs/.exec(path);
        if (match) return jobs(job(byId.get(Number(match[1]))!, `Job-${match[1]}`));
        throw Error(path);
      } finally {
        totalInFlight--;
        if (isJobs) {
          const remaining = (activeJobsByRepo.get(repo) ?? 1) - 1;
          activeJobsByRepo.set(repo, remaining);
        }
        // Only remove from activeRepos when no requests for this repo are in flight.
        if ((activeJobsByRepo.get(repo) ?? 0) === 0) activeRepos.delete(repo);
      }
    };
  });

  await checks.refresh(repos, []);

  expect(maxActiveRepos).toBeGreaterThan(1);
  expect(maxActiveRepos).toBeLessThanOrEqual(3);
  expect(maxActiveJobsPerRepo).toBeGreaterThan(1);
  expect(maxActiveJobsPerRepo).toBeLessThanOrEqual(4);
  expect(maxTotalInFlight).toBeLessThanOrEqual(12);

  const snapshot = checks.snapshot(repos);
  for (const repo of repos) {
    expect(snapshot[repo]?.runs).toHaveLength(6);
    expect(snapshot[repo]?.stale).toBeUndefined();
  }
});

test("workflows preserves run.path ordering under out-of-order completion for Asaichi and managed PC retries", async () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  // 1. Asaichi: checks.yml (id 21) resolves strictly after post-deploy-smoke.yml (id 22).
  const a = { ...run(store, 21, "main"), conclusion: "failure", run_attempt: 2 };
  const b = { ...run(store, 22, "main"), path: ".github/workflows/post-deploy-smoke.yml" };
  const asaichiRef = "production-21-2-22-1";
  const asaichiRetry = run(store, 23, "stitch-pc/" + asaichiRef, pcHead);
  const gateA = deferred<void>();
  const started: number[] = [];

  const asaichiApi: API = async (path) => {
    if (path === "branches/main") return { commit: { sha } };
    if (path === native) return runs(b, a);
    if (path.includes("/21/")) {
      started.push(21);
      await gateA.promise;
      return jobs(refused(a));
    }
    if (path.includes("/22/")) {
      started.push(22);
      const res = jobs(job(b, "Smoke"));
      gateA.resolve();
      return res;
    }
    if (path === verification(asaichiRef)) return runs(asaichiRetry);
    if (path === "git/commits/" + pcHead) return { sha: pcHead, parents: [{ sha }] };
    if (path.includes("/23/")) return jobs(pc(asaichiRetry), pc(asaichiRetry, "Smoke"));
    throw Error(path);
  };

  const asaichiResult = await readPostMerge(store, "main", asaichiApi);
  expect(started).toEqual([21, 22]);
  expect(asaichiResult.original.map((x) => x.id)).toEqual([21, 22]);
  expect(asaichiResult.original.map((x) => x.jobs[0].runner)).toEqual([null, "GitHub"]);
  expect(asaichiResult.runs[0].jobs.map((j) => j.runner)).toEqual(["PC", "PC"]);

  // 2. Managed PC fallback: two runs resolving out of order produce the exact deterministic hash.
  const ref = "post-develop-" + sha;
  const r1 = {
    ...run(bookmark, 41, "stitch-pc/" + ref, head),
    path: ".github/workflows/a-checks.yml",
    conclusion: "failure",
  };
  const r2 = {
    ...run(bookmark, 42, "stitch-pc/" + ref, head),
    path: ".github/workflows/z-smoke.yml",
  };
  const gateR1 = deferred<void>();
  const seenVerificationBranches: string[] = [];

  const makeManagedApi = (outOfOrder: boolean): API => {
    let resolvedRef: string | undefined;
    return async (path) => {
      if (path === "branches/develop") return { commit: { sha } };
      if (path === native) return runs();
      if (path === verification(ref)) return runs(r2, r1);
      if (path.startsWith("git/commits/")) return { sha: path.split("/")[2], parents: [{ sha }] };
      if (path.includes("/41/")) {
        if (outOfOrder) await gateR1.promise;
        return jobs(refused(r1));
      }
      if (path.includes("/42/")) {
        const res = jobs(job(r2, "Smoke"));
        if (outOfOrder) gateR1.resolve();
        return res;
      }
      if (path.startsWith("actions/runs?event=push&branch=stitch-pc%2F" + ref + "-")) {
        resolvedRef = decodeURIComponent(path.split("branch=")[1].split("&")[0]);
        seenVerificationBranches.push(resolvedRef);
        return runs(run(bookmark, 43, resolvedRef, pcHead));
      }
      if (path.includes("/43/")) {
        const retryRun = run(bookmark, 43, resolvedRef ?? "", pcHead);
        return jobs(pc(retryRun), pc(retryRun, "Smoke"));
      }
      throw Error(path);
    };
  };

  const serialSnapshot = await readPostMerge(bookmark, "develop", makeManagedApi(false), 1);
  const parallelSnapshot = await readPostMerge(bookmark, "develop", makeManagedApi(true), 4);
  expect(seenVerificationBranches).toHaveLength(2);
  expect(seenVerificationBranches[0]).toBe(seenVerificationBranches[1]);
  expect(parallelSnapshot.original).toEqual(serialSnapshot.original);
  expect(parallelSnapshot.runs).toEqual(serialSnapshot.runs);
});

test("workflows validates all run ids and attempts before dispatching inspect requests", async () => {
  const r1 = { ...run(bookmark, 10, "develop"), path: ".github/workflows/a.yml" };
  const invalid = { ...run(bookmark, 0, "develop"), path: ".github/workflows/z.yml" };
  const inspected: string[] = [];
  const api: API = async (path) => {
    if (path === "branches/develop") return { commit: { sha } };
    if (path === native) return runs(r1, invalid);
    inspected.push(path);
    return jobs(job(r1));
  };
  await expect(readPostMerge(bookmark, "develop", api)).rejects.toThrow("Incomplete");
  expect(inspected).toEqual([]);
});

test("rate-limit retryAt mid-refresh stops new repos and jobs without writing sparse or partial evidence", async () => {
  let retryUntil = 0;
  const retryAt = () => retryUntil;
  const triggerRateLimit = () => {
    retryUntil = Date.now() + 900_000;
    expect(retryAt()).toBeGreaterThan(Date.now());
  };

  expect(retryAt()).toBe(0);

  const repos = ["repo-1", "repo-2", "repo-3", "repo-4", "repo-5", "repo-6"];
  let phase = 1;
  const startedPhase2Repos = new Set<string>();
  const activePhase2Repos = new Set<string>();
  const activePhase2JobsByRepo = new Map<string, number>();
  let maxPhase2ActiveRepos = 0;
  let maxPhase2ActiveJobsPerRepo = 0;
  let phase2TotalInFlight = 0;
  let maxPhase2TotalInFlight = 0;
  const inspectedRepo1Phase2: number[] = [];

  const checks = new PostMergeChecks(
    (repo) => {
      const repoIndex = repos.indexOf(repo);
      const repoRuns = Array.from({ length: 8 }, (_, i) => ({
        ...run(repo, (repoIndex + 1) * 100 + i + 1, "develop"),
        path: `.github/workflows/w-${String(i + 1).padStart(2, "0")}.yml`,
      }));
      const byId = new Map(repoRuns.map((r) => [r.id, r]));

      return async (path) => {
        const isJobs = path.includes("/jobs?per_page=100");
        if (phase === 2) {
          startedPhase2Repos.add(repo);
          activePhase2Repos.add(repo);
          maxPhase2ActiveRepos = Math.max(maxPhase2ActiveRepos, activePhase2Repos.size);
          phase2TotalInFlight++;
          maxPhase2TotalInFlight = Math.max(maxPhase2TotalInFlight, phase2TotalInFlight);
          if (isJobs) {
            const nextJobs = (activePhase2JobsByRepo.get(repo) ?? 0) + 1;
            activePhase2JobsByRepo.set(repo, nextJobs);
            maxPhase2ActiveJobsPerRepo = Math.max(maxPhase2ActiveJobsPerRepo, nextJobs);
          }
        }
        try {
          if (path === "branches/develop") {
            if (phase === 2) await Bun.sleep(10);
            return { commit: { sha } };
          }
          if (path === native) return runs(...repoRuns);
          const match = /^actions\/runs\/(\d+)\/attempts\/\d+\/jobs/.exec(path);
          if (match) {
            const id = Number(match[1]);
            if (phase === 2 && repo === "repo-1") {
              inspectedRepo1Phase2.push(id);
              if (inspectedRepo1Phase2.length === 1) triggerRateLimit();
            }
            if (phase === 2) await Bun.sleep(10);
            return jobs(job(byId.get(id)!, `Job-${id}`));
          }
          throw Error(path);
        } finally {
          if (phase === 2) {
            phase2TotalInFlight--;
            if (isJobs) {
              const remaining = (activePhase2JobsByRepo.get(repo) ?? 1) - 1;
              activePhase2JobsByRepo.set(repo, remaining);
            }
            if ((activePhase2JobsByRepo.get(repo) ?? 0) === 0) activePhase2Repos.delete(repo);
          }
        }
      };
    },
    3,
    4,
    retryAt,
  );

  // Phase 1: seed complete cached entries for all 6 repos.
  await checks.refresh(repos, []);
  const initial = checks.snapshot(repos);
  for (const repo of repos) {
    expect(initial[repo]?.runs).toHaveLength(8);
    expect(initial[repo]?.stale).toBeUndefined();
  }

  // Phase 2: trigger synthetic retryAt during repo-1's first job inspect.
  phase = 2;
  await checks.refresh(repos, []);

  // Concurrency caps remain enforced while pausing on rate limit.
  expect(maxPhase2ActiveRepos).toBeLessThanOrEqual(3);
  expect(maxPhase2ActiveJobsPerRepo).toBeLessThanOrEqual(4);
  expect(maxPhase2TotalInFlight).toBeLessThanOrEqual(12);

  // PostMergeChecks.refresh must not start repos beyond the initial 3 concurrent workers.
  expect(startedPhase2Repos.size).toBeLessThanOrEqual(3);
  expect(startedPhase2Repos.has("repo-4")).toBeFalse();
  expect(startedPhase2Repos.has("repo-5")).toBeFalse();
  expect(startedPhase2Repos.has("repo-6")).toBeFalse();

  // workflows must not dispatch jobs beyond the initial 4 concurrent workers for repo-1.
  expect(inspectedRepo1Phase2.length).toBeLessThanOrEqual(4);

  // Failed in-flight repo-1 is marked stale with rate_limited and retains complete prior evidence (no sparse holes).
  const after = checks.snapshot(repos);
  expect(after["repo-1"]?.stale).toBeTrue();
  expect(after["repo-1"]?.error?.code).toBe("rate_limited");
  expect(after["repo-1"]?.runs).toHaveLength(8);
  expect(after["repo-1"]?.runs.every((r) => r && r.jobs.length === 1)).toBeTrue();

  // Skipped repos keep their prior readings while being marked stale with rate_limited.
  for (const untouched of ["repo-4", "repo-5", "repo-6"]) {
    expect(after[untouched]?.stale).toBeTrue();
    expect(after[untouched]?.error?.code).toBe("rate_limited");
    expect(after[untouched]?.error?.at).toBeGreaterThanOrEqual(initial[untouched].at);
    expect(after[untouched]?.sha).toBe(sha);
    expect(after[untouched]?.runs).toHaveLength(8);
  }

  // Direct readPostMerge call rejects with GitHubError(429) when retryAt() is active.
  const directRuns = Array.from({ length: 6 }, (_, i) => ({
    ...run(bookmark, 500 + i, "develop"),
    path: `.github/workflows/w-${i}.yml`,
  }));
  let directInspected = 0;
  const directApi: API = async (path) => {
    if (path === "branches/develop") return { commit: { sha } };
    if (path === native) return runs(...directRuns);
    directInspected++;
    throw Error("should not call inspect while rate limited");
  };
  await expect(readPostMerge(bookmark, "develop", directApi, 4, retryAt)).rejects.toMatchObject({
    status: 429,
  });
  expect(directInspected).toBe(0);
});

test("refresh mid-run rate limit marks all skipped repos stale with rate_limited while preserving prior readings", async () => {
  let retryUntil = 0;
  let phase = 1;
  const phase2Polled: string[] = [];

  const checks = new PostMergeChecks(
    (repo) => async (path) => {
      if (phase === 2) phase2Polled.push(repo);
      if (phase === 2 && repo === "repo-trigger") {
        retryUntil = Date.now() + 900_000;
        throw new GitHubError(429, "GET", path);
      }
      if (path === "branches/main" || path === "branches/develop") return { commit: { sha } };
      if (path === native) {
        const branch = repo === "repo-prior-fail" || repo === "repo-no-prior" ? "main" : "develop";
        const conclusion = repo === "repo-prior-fail" ? "failure" : "success";
        return runs({ ...run(repo, 70, branch), conclusion });
      }
      const branch = repo === "repo-prior-fail" || repo === "repo-no-prior" ? "main" : "develop";
      const conclusion = repo === "repo-prior-fail" ? "failure" : "success";
      return jobs({ ...job(run(repo, 70, branch)), conclusion });
    },
    1,
    1,
    () => retryUntil,
  );

  // Phase 1: seed prior readings for all repos except repo-no-prior.
  const seeded = ["repo-ok", "repo-trigger", "repo-prior-fail", "repo-prior-pass"];
  await checks.refresh(seeded, ["repo-prior-fail"]);
  const before = checks.snapshot(seeded);
  expect(before["repo-prior-fail"].runs[0].state).toBe("failure");
  expect(before["repo-prior-pass"].runs[0].state).toBe("success");
  expect(before["repo-prior-fail"].stale).toBeUndefined();
  expect(before["repo-prior-pass"].stale).toBeUndefined();

  // Phase 2: rate limit triggers mid-refresh on repo-trigger; remaining repos are skipped.
  phase = 2;
  const allRepos = [...seeded, "repo-no-prior"];
  await checks.refresh(allRepos, ["repo-prior-fail", "repo-no-prior"]);
  const after = checks.snapshot(allRepos);

  expect(phase2Polled.includes("repo-prior-fail")).toBeFalse();
  expect(phase2Polled.includes("repo-prior-pass")).toBeFalse();
  expect(phase2Polled.includes("repo-no-prior")).toBeFalse();

  // Repo that succeeded before the rate limit stays fresh without error.
  expect(after["repo-ok"].stale).toBeUndefined();
  expect(after["repo-ok"].error).toBeUndefined();

  // In-flight repo that hit 429 is stale with rate_limited and preserves its prior reading.
  expect(after["repo-trigger"].stale).toBeTrue();
  expect(after["repo-trigger"].error?.code).toBe("rate_limited");
  expect(after["repo-trigger"].sha).toBe(sha);
  expect(after["repo-trigger"].runs).toEqual(before["repo-trigger"].runs);

  // Skipped repos with prior readings are marked stale with rate_limited and keep their readings.
  for (const skipped of ["repo-prior-fail", "repo-prior-pass"]) {
    expect(after[skipped].stale).toBeTrue();
    expect(after[skipped].error?.code).toBe("rate_limited");
    expect(after[skipped].error?.at).toBeGreaterThanOrEqual(before[skipped].at);
    expect(after[skipped].sha).toBe(before[skipped].sha);
    expect(after[skipped].at).toBe(before[skipped].at);
    expect(after[skipped].branch).toBe(before[skipped].branch);
    expect(after[skipped].runs).toEqual(before[skipped].runs);
  }
  expect(after["repo-prior-fail"].runs[0].state).toBe("failure");

  // Skipped repo without prior reading gets an error-only rate_limited entry.
  expect(after["repo-no-prior"]).toMatchObject({
    branch: "main",
    sha: null,
    at: 0,
    stale: true,
    runs: [],
    original: [],
    error: { code: "rate_limited" },
  });
  expect(after["repo-no-prior"].error?.at).toBeGreaterThan(0);
});

test("post-merge tests stay isolated from environment credentials", async () => {
  const source = await Bun.file(new URL(import.meta.url)).text();
  const envAccess = new RegExp(["process", "env"].join("\\."));
  const tokenName = ["GITHUB", "TOKEN"].join("_");
  expect(source).not.toMatch(envAccess);
  expect(source).not.toContain(tokenName);
});

test("post-merge polling slows after completion and ignores timestamps while retaining failures", async () => {
  const repo = "brave-video-downloader";
  const r = run(repo, 17, "main");
  let limited = false;
  const checks = new PostMergeChecks(
    () => async (path) => {
      if (path === "branches/main") return { commit: { sha } };
      if (path === native) return runs(r);
      return jobs(job(r));
    },
    1,
    1,
    () => (limited ? 1 : 0),
  );
  const log = new Activity();
  const poll = () => checks.poll([repo], [repo], log);
  expect(await poll()).toBe(300_000);
  expect(await poll()).toBe(300_000);
  expect(log.snapshot().events).toHaveLength(1);
  r.status = "in_progress";
  Object.assign(r, { conclusion: null });
  expect(await poll()).toBe(180_000);
  expect(log.snapshot().events).toHaveLength(2);
  limited = true;
  expect(await poll()).toBe(180_000);
  expect(log.snapshot().events[0].description).toContain("Error al verificar CI");
  limited = false;
  expect(await poll()).toBe(180_000);
  expect(log.snapshot().events).toHaveLength(4);
});

test("post-merge counts incomplete job evidence and ignores job order", async () => {
  const repo = "brave-video-downloader";
  const r = run(repo, 17, "main");
  const first = job(r);
  const second = { ...job(r, "Build"), id: 35 };
  let rows: unknown[] = [];
  const log = new Activity();
  const checks = new PostMergeChecks(() => async (path) => {
    if (path === "branches/main") return { commit: { sha } };
    if (path === native) return runs(r);
    return jobs(...rows);
  });
  const poll = () => checks.poll([repo], [repo], log);
  expect(await poll()).toBe(180_000);
  rows = [{ ...first, steps: [] }];
  expect(await poll()).toBe(180_000);
  rows = [{ ...first, status: "queued", conclusion: null }];
  expect(await poll()).toBe(180_000);
  rows = [{ ...first, status: "in_progress", conclusion: null }];
  expect(await poll()).toBe(180_000);
  rows = [first, second];
  expect(await poll()).toBe(300_000);
  const events = log.snapshot().events;
  expect(events).toHaveLength(5);
  rows.reverse();
  expect(await poll()).toBe(300_000);
  expect(log.snapshot().events).toEqual(events);
  rows = [second, { ...first, conclusion: "failure" }];
  await poll();
  expect(log.snapshot().events).toHaveLength(6);
});
