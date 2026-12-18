import { expect, test } from "bun:test";
import { Queue } from "./queue";
import { Releases, nightly, monitor, gate } from "./releases";
const repo = "nihongo-renshuu";
const dev = "d".repeat(40),
  base = "a".repeat(40);
const range = {
  ahead_by: 1,
  behind_by: 0,
  files: [],
  commits: [
    {
      sha: dev,
      commit: { message: "feat: new exercise" },
      parents: [{ sha: base }],
    },
  ],
};
const date = new Date("2026-12-18T02:00:00Z");
const x = {
  repo,
  version: "nightly-2026-12-17",
  state: "checking",
  start: date.getTime(),
  sha: dev,
  pr: 42,
  merge: "merged",
} as const;
const run = {
  id: 12,
  created_at: date.toISOString(),
  head_sha: dev,
  head_branch: "release/" + x.version,
  head_repository: { full_name: "franprince/" + repo },
  pull_requests: [
    {
      number: x.pr,
      base: { ref: "main" },
      head: { ref: "release/" + x.version },
    },
  ],
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  path: ".github/workflows/ci.yml",
};
test("nightly belongs to local day, only once, never when unchanged", async () => {
  expect(nightly(new Date(+date - 1000))).toBeNull();
  expect(nightly(date)).toBe(x.version);
  expect(nightly(new Date(+date + 3600000))).toBeNull();
  const db = new Queue().db;
  const scheduler = new Releases(db, () => async (path, method) => {
    if (method) throw Error("unexpected write");
    return path.startsWith("branches/")
      ? { commit: { sha: "same" } }
      : { ahead_by: 0 };
  });
  await scheduler.tick([repo], date);
  await new Releases(db).tick([repo], date);
  expect(scheduler.list().map((x) => x.state)).toEqual(["skipped"]);
});
test("manual override queues immediately and uses the same CI gate", async () => {
  const writes: any[] = [];
  const now = new Date(+date - 600000);
  const r = new Releases(new Queue().db, () => async (path, method, body) => {
    if (method) writes.push([path, body]);
    if (path.startsWith("branches/"))
      return { commit: { sha: path.endsWith("main") ? base : dev } };
    if (path.startsWith("compare")) return range;
    if (path.startsWith("actions/workflows")) return { state: "active" };
    if (path === "git/refs") return { object: { sha: dev } };
    if (path === "pulls") return { number: 42 };
    if (path === "pulls/42")
      return {
        state: "open",
        base: { ref: "main", sha: base },
        head: {
          sha: dev,
          repo: { full_name: "franprince/" + repo },
          ref: "release/manual-1",
        },
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: [
          {
            ...run,
            head_branch: "release/manual-1",
            pull_requests: [
              {
                number: 42,
                base: { ref: "main" },
                head: { ref: "release/manual-1" },
              },
            ],
          },
        ],
      };
    if (path.includes("/jobs?"))
      return {
        jobs: [{ name: "Verify", head_sha: dev, conclusion: "success" }],
      };
    if (path.endsWith("/merge")) return { merged: true, sha: "merged" };
    return [];
  });
  expect(r.enqueue(repo, "manual-1", now)).toBeTrue();
  expect(r.enqueue(repo, "manual-2", now)).toBeFalse();
  await r.tick([repo], now);
  await r.tick([repo], now);
  expect(writes[0][1]).toEqual({
    ref: "refs/heads/release/manual-1",
    sha: dev,
  });
  expect(writes[1][1]).toMatchObject({
    head: "release/manual-1",
    base: "main",
  });
  expect(writes[1][1].body).toContain("new exercise");
  expect(writes[1][1].body).toContain("## Cambios incluidos");
  expect(writes[1][1].body).toContain("## Validación y publicación");
  expect(writes[1][1].body).toContain(base + "..." + dev);
  expect(r.notes(repo, "manual-1")?.commits).toHaveLength(1);
  expect(writes[2]).toEqual([
    "pulls/42/merge",
    { sha: dev, merge_method: "merge" },
  ]);
  expect(r.list()[0].state).toBe("monitoring");
});
test("ignore unrelated CI; failed, skipped and absent jobs never pass", async () => {
  expect(await gate({ ...x, pr: undefined }, async () => ({}))).toBe("blocked");
  for (const patch of [
    { head_branch: "develop" },
    { event: "push" },
    { head_sha: "other" },
    { path: "oops" },
    { head_repository: { full_name: "external-fork/" + repo } },
    { head_repository: null },
    { pull_requests: [] },
    { pull_requests: undefined },
    {
      pull_requests: [
        {
          number: 99,
          base: { ref: "main" },
          head: { ref: "release/" + x.version },
        },
      ],
    },
    {
      pull_requests: [
        {
          number: x.pr,
          base: { ref: "develop" },
          head: { ref: "release/" + x.version },
        },
      ],
    },
    {
      pull_requests: [
        {
          number: x.pr,
          base: { ref: "main" },
          head: { ref: "release/other" },
        },
      ],
    },
  ])
    expect(
      await gate(x, async () => ({ workflow_runs: [{ ...run, ...patch }] })),
    ).toBe("waiting");
  expect(
    await gate(x, async () => ({
      workflow_runs: [{ ...run, conclusion: "failure" }],
    })),
  ).toBe("failed");
  expect(
    await gate(x, async () => ({
      workflow_runs: [run],
      jobs: [{ name: "Verify", head_sha: dev, conclusion: "skipped" }],
    })),
  ).toBe("blocked");
});
test("production follows semantic release and verifies Vercel, not preview", async () => {
  const api = async (path: string) => {
    if (path.startsWith("actions"))
      return {
        workflow_runs: ["ci.yml", "release.yml"].map((file) => ({
          event: "push",
          head_branch: "main",
          head_sha: "merged",
          path: ".github/workflows/" + file,
          conclusion: "success",
        })),
      };
    if (path === "commits/main")
      return {
        sha: "tagged",
        parents: [{ sha: "merged" }],
        commit: { message: "chore(release): 1.0" },
      };
    if (path === "commits/tagged/status") return { statuses: [] };
    if (path.startsWith("deployments?"))
      return [{ sha: "tagged", environment: "Production", id: 5 }];
    if (path === "deployments/5/statuses")
      return [{ state: "success", creator: { login: "vercel[bot]" } }];
    throw Error(path);
  };
  expect(await monitor(x, api)).toBe("done");
  expect(
    await monitor(x, async (p) => (p.includes("deployments?") ? [] : api(p))),
  ).toBe("monitoring");
  expect(
    await monitor(x, async (p) =>
      p.endsWith("/status")
        ? { statuses: [{ context: "Vercel", state: "failure" }] }
        : api(p),
    ),
  ).toBe("failed");
});
test("Asaichi needs a successful main smoke run on the merge SHA", async () => {
  const run = {
    event: "push",
    head_branch: "main",
    head_sha: "merged",
    conclusion: "success",
  };
  for (const [conclusion, expected] of [
    ["success", "done"],
    ["skipped", "monitoring"],
    ["failure", "failed"],
  ]) {
    expect(
      await monitor({ ...x, repo: "asaichi-coffee" }, async () => ({
        workflow_runs: [
          { ...run, path: ".github/workflows/checks.yml" },
          {
            ...run,
            path: ".github/workflows/post-deploy-smoke.yml",
            conclusion,
          },
        ],
      })),
    ).toBe(expected);
  }
});
test("a concurrent change to main blocks the release before merge", async () => {
  const scheduler = new Releases(new Queue().db, () => async (path, method) => {
    if (method) throw Error("unexpected mutation");
    return {
      base: { ref: "main", sha: "new" },
      head: {
        repo: { full_name: "franprince/" + repo },
        sha: dev,
        ref: "release/" + x.version,
      },
      state: "open",
    };
  });
  scheduler.enqueue(repo, x.version, date);
  const candidate = { ...x, main: "old", pr: 10 };
  await scheduler.step(candidate, date.getTime());
  expect(scheduler.list()[0].state).toBe("blocked");
});
for (const [name, file, verify, publish] of [
  ["spoty-stats", "deployment-persistence.yml", "verify", "Production health"],
  ["brave-video-downloader", "ci.yml", "Koma tests", "Publish Koma"],
] as const)
  test(name + " requires successful publication on the merge SHA", async () => {
    const item = { ...x, repo: name };
    const push = {
      ...run,
      event: "push",
      head_branch: "main",
      head_sha: x.merge,
      path: ".github/workflows/" + file,
    };
    for (const status of ["skipped", "success"]) {
      const result = await monitor(item, async (path) =>
        path.startsWith("actions/runs?")
          ? { workflow_runs: [push] }
          : {
              jobs: [
                { name: verify, head_sha: x.merge, conclusion: "success" },
                { name: publish, head_sha: x.merge, conclusion: status },
              ],
            },
      );
      expect(result).toBe(status === "success" ? "done" : "blocked");
    }
  });
test("a pause between branch creation and release PR does not repeat the write, and a long pause preserves the timeout", async () => {
  const db = new Queue().db;
  const writes: string[] = [];
  const release = new Releases(db, () => async (path, method) => {
    if (method) writes.push(path);
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") {
      release.controls.change(
        new URLSearchParams({ action: "stop", scope: repo, revision: "0" }),
        [repo],
        [repo],
        +date,
      );
      return { object: { sha: dev } };
    }
    if (path === "pulls") return { number: 9 };
    return [];
  });
  await release.tick([repo], date);
  expect(writes).toEqual(["git/refs"]);
  await release.tick([repo], new Date(+date + 3600000));
  expect(writes).toEqual(["git/refs"]);
  const later = +date + 14400000;
  release.controls.change(
    new URLSearchParams({ action: "start", scope: repo, revision: "1" }),
    [repo],
    [repo],
    later,
  );
  await release.tick([repo], new Date(later));
  expect(writes).toEqual(["git/refs", "pulls"]);
  expect(release.list()[0].state).toBe("checking");
});

test("retry a nightly description after restart without creating the release branch twice", async () => {
  const db = new Queue().db;
  const writes: string[] = [];
  const client = () => async (path: string, method?: string, body?: any) => {
    if (method) writes.push(path);
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") return { object: { sha: dev } };
    if (path.startsWith("compare/"))
      return writes.length ? range : { ...range, commits: [] };
    if (path === "pulls") {
      expect(body.body).toContain(x.version);
      expect(body.body).toContain("feat: new exercise");
      return { number: 33 };
    }
    return [];
  };
  const first = new Releases(db, client);
  await first.tick([repo], date);
  expect(first.list()[0].resumeCreation).toBe("pull");
  expect(first.notes(repo, x.version)).toBeNull();
  const next = new Releases(db, client);
  await next.tick([repo], date);
  expect(writes).toEqual(["git/refs", "pulls"]);
  expect(next.list()[0].state).toBe("checking");
  expect(next.notes(repo, x.version)?.changes[0].title).toContain(
    "new exercise",
  );
});
test("reconstruct historical notes with reads only, once per pinned range", async () => {
  const db = new Queue().db;
  const reads: string[] = [];
  const scheduler = new Releases(db, () => async (path, method) => {
    if (method) throw Error("unexpected write");
    reads.push(path);
    return range;
  });
  scheduler.enqueue(repo, x.version, date);
  scheduler.save({ ...x, main: base, dev, pr: 9 }, "done");
  await scheduler.loadHistory([repo]);
  await scheduler.loadHistory([repo]);
  expect(reads).toEqual([
    "compare/" + base + "..." + dev + "?per_page=100&page=1",
  ]);
  expect(scheduler.notes(repo, x.version)?.commits).toHaveLength(1);
  scheduler.save({ ...x, main: "e".repeat(40), dev, pr: 9 }, "done");
  expect(scheduler.notes(repo, x.version)).toBeNull();
});
test("a moving candidate blocks publication after preparing the description", async () => {
  const writes: string[] = [];
  const release = new Releases(new Queue().db, () => async (path, method) => {
    if (method) writes.push(path);
    if (path.startsWith("branches/release/"))
      return { commit: { sha: "c".repeat(40) } };
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") return { object: { sha: dev } };
    return [];
  });
  await release.tick([repo], date);
  expect(writes).toEqual(["git/refs"]);
  expect(release.list()[0]).toMatchObject({
    state: "blocked",
    message: "Branches moved while preparing notes",
  });
});

test("external fork runs cannot bypass failing release CI or block passing releases", async () => {
  const spoty = "spoty-stats";
  const version = "nightly-2026-12-17";
  const releaseBranch = "release/" + version;
  const workflowPath = ".github/workflows/deployment-persistence.yml";

  // 1. Failing same-repo run (id: 100) + newer passing fork run (id: 101)
  //    -> Releases.step must NOT merge PR #42 and must mark state as "failed".
  const bypassWrites: string[] = [];
  const bypass = new Releases(new Queue().db, () => async (path, method) => {
    if (method) bypassWrites.push(method + " " + path);
    if (path === "pulls/42")
      return {
        state: "open",
        draft: false,
        base: { ref: "main", sha: base },
        head: {
          sha: dev,
          repo: { full_name: "franprince/" + spoty },
          ref: releaseBranch,
        },
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [
          {
            id: 100,
            created_at: date.toISOString(),
            head_sha: dev,
            head_branch: releaseBranch,
            head_repository: { full_name: "franprince/" + spoty },
            pull_requests: [
              {
                number: 42,
                base: { ref: "main" },
                head: { ref: releaseBranch },
              },
            ],
            event: "pull_request",
            status: "completed",
            conclusion: "failure",
            path: workflowPath,
          },
          {
            id: 101,
            created_at: date.toISOString(),
            head_sha: dev,
            head_branch: releaseBranch,
            head_repository: { full_name: "external-fork/" + spoty },
            pull_requests: [
              {
                number: 99,
                base: { ref: "develop" },
                head: { ref: releaseBranch },
              },
            ],
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            path: workflowPath,
          },
        ],
      };
    if (path.includes("/jobs?"))
      return {
        jobs: [{ name: "verify", head_sha: dev, conclusion: "success" }],
      };
    if (path.endsWith("/merge")) return { merged: true, sha: "merged" };
    return [];
  });
  bypass.enqueue(spoty, version, date);
  const failingCandidate = {
    repo: spoty,
    version,
    state: "checking",
    start: date.getTime(),
    dev,
    main: base,
    sha: dev,
    pr: 42,
  };
  await bypass.step(failingCandidate, date.getTime());
  expect(bypassWrites).toEqual([]);
  expect(bypass.list()[0].state).toBe("failed");

  // 2. Passing same-repo run (id: 300) + newer cancelled fork run (id: 301)
  //    -> Releases.step must ignore run 301 and merge PR #43.
  const dosWrites: any[] = [];
  const dos = new Releases(new Queue().db, () => async (path, method, body) => {
    if (method) dosWrites.push([method, path, body]);
    if (path === "pulls/43")
      return {
        state: "open",
        draft: false,
        base: { ref: "main", sha: base },
        head: {
          sha: dev,
          repo: { full_name: "franprince/" + spoty },
          ref: releaseBranch,
        },
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path.startsWith("actions/runs?"))
      return {
        total_count: 2,
        workflow_runs: [
          {
            id: 300,
            created_at: date.toISOString(),
            head_sha: dev,
            head_branch: releaseBranch,
            head_repository: { full_name: "franprince/" + spoty },
            pull_requests: [
              {
                number: 43,
                base: { ref: "main" },
                head: { ref: releaseBranch },
              },
            ],
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            path: workflowPath,
          },
          {
            id: 301,
            created_at: date.toISOString(),
            head_sha: dev,
            head_branch: releaseBranch,
            head_repository: { full_name: "external-fork/" + spoty },
            pull_requests: [],
            event: "pull_request",
            status: "completed",
            conclusion: "cancelled",
            path: workflowPath,
          },
        ],
      };
    if (path === "actions/runs/300/jobs?per_page=100")
      return {
        jobs: [{ name: "verify", head_sha: dev, conclusion: "success" }],
      };
    if (path === "pulls/43/reviews?per_page=100") return [];
    if (path.startsWith("branches/"))
      return { commit: { sha: path.endsWith("main") ? base : dev } };
    if (path === "pulls/43/merge") return { merged: true, sha: "merged43" };
    throw Error("unexpected path: " + path);
  });
  dos.enqueue(spoty, version, date);
  const passingCandidate = {
    repo: spoty,
    version,
    state: "checking",
    start: date.getTime(),
    dev,
    main: base,
    sha: dev,
    pr: 43,
  };
  await dos.step(passingCandidate, date.getTime());
  expect(dosWrites).toEqual([
    ["PUT", "pulls/43/merge", { sha: dev, merge_method: "merge" }],
  ]);
  expect(dos.list()[0].state).toBe("monitoring");
});

test("external fork release/ PRs and 100+ fork PRs do not block release creation, while same-repo release/ PRs still do", async () => {
  const forkPage1 = Array.from({ length: 100 }, (_, i) => ({
    number: 1000 + i,
    state: "open",
    base: { ref: "main" },
    head: {
      ref: "release/fork-" + i,
      sha: "b".repeat(40),
      repo: { full_name: "external-user/" + repo },
    },
  }));
  const deletedFork = {
    number: 2000,
    state: "open",
    base: { ref: "main" },
    head: {
      ref: "release/deleted-fork",
      sha: "c".repeat(40),
      repo: null,
    },
  };
  const makeClient =
    (page2: any[]) => async (path: string, method?: string) => {
      if (path.startsWith("branches/"))
        return { commit: { sha: path === "branches/main" ? base : dev } };
      if (path.startsWith("compare/")) return range;
      if (path === "pulls?base=main&state=open&per_page=100&page=1")
        return forkPage1;
      if (path === "pulls?base=main&state=open&per_page=100&page=2")
        return page2;
      if (path.startsWith("actions/workflows/")) return { state: "active" };
      if (path === "git/refs" && method === "POST")
        return { object: { sha: dev } };
      if (path === "pulls" && method === "POST") return { number: 77 };
      return [];
    };

  const allowed = new Releases(new Queue().db, () => makeClient([deletedFork]));
  allowed.enqueue(repo, "manual-fork-ok", date);
  await allowed.step(allowed.list()[0], date.getTime());
  expect(allowed.list()[0]).toMatchObject({ state: "checking", pr: 77 });

  const sameRepoRelease = {
    number: 2001,
    state: "open",
    base: { ref: "main" },
    head: {
      ref: "release/existing",
      sha: "e".repeat(40),
      repo: { full_name: "franprince/" + repo },
    },
  };
  const blocked = new Releases(new Queue().db, () =>
    makeClient([deletedFork, sameRepoRelease]),
  );
  blocked.enqueue(repo, "manual-same-repo", date);
  await blocked.step(blocked.list()[0], date.getTime());
  expect(blocked.list()[0]).toMatchObject({
    state: "blocked",
    message: "Open release",
  });
});
