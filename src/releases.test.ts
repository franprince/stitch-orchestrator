import { expect, test } from "bun:test";
import { Activity } from "./activity";
import { failingJobs } from "./ci";
import { type API, GitHubError } from "./github";
import { pcWait } from "./pc-ci";
import { Queue } from "./queue";
import { gate, monitor, nightly, Releases } from "./releases";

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
    return path.startsWith("branches/") ? { commit: { sha: "same" } } : { ahead_by: 0 };
  });
  await scheduler.tick([repo], date);
  await new Releases(db).tick([repo], date);
  expect(scheduler.list().map((x) => x.state)).toEqual(["skipped"]);
});
test("a blocked release turn still queues the nightly inside its window", async () => {
  const db = new Queue().db;
  const scheduler = new Releases(db, () => async (path, method) => {
    if (method) throw Error("unexpected write");
    return path.startsWith("branches/") ? { commit: { sha: "same" } } : { ahead_by: 0 };
  });
  scheduler.turns.blocked = () => true;
  await scheduler.tick([repo], date);
  expect(scheduler.list().map((x) => x.state)).toEqual(["queued"]);
  scheduler.turns.blocked = () => false;
  await scheduler.tick([repo], new Date(+date + 2 * 3600000));
  expect(scheduler.list().map((x) => [x.version, x.state])).toEqual([[x.version, "skipped"]]);
});
test("a nightly deferred across restart receives its full timeout on admission", async () => {
  const db = new Queue().db;
  const scheduler = new Releases(db);
  const policy = new URLSearchParams({
    revision: "0",
    timeoutMinutes: "15",
    retries: "4",
    retryMinutes: "1",
    mode: "scheduled",
    time: "23:00",
    days: "1,2,3,4,5,6,0",
  });
  expect(scheduler.policies.change(repo, policy)).toBe("saved");
  scheduler.draining = () => true;
  await scheduler.tick([repo], date);
  expect(scheduler.list()[0].state).toBe("queued");
  let reads = 0;
  const resumed = new Releases(db, () => async (path, method) => {
    if (method) throw Error("unexpected write");
    reads++;
    return path.startsWith("branches/") ? { commit: { sha: "same" } } : { ahead_by: 0 };
  });
  const admission = new Date(+date + 20 * 60000);
  await resumed.tick([repo], admission);
  expect(reads).toBeGreaterThan(0);
  expect(resumed.list()).toMatchObject([
    { version: x.version, state: "skipped", start: +admission },
  ]);
});

test("manual and maintenance releases held by a drain keep their timeout", async () => {
  const policy = new URLSearchParams({
    revision: "0",
    timeoutMinutes: "15",
    retries: "4",
    retryMinutes: "1",
    mode: "scheduled",
    time: "23:00",
    days: "1,2,3,4,5,6,0",
  });
  const unchanged = (count: { reads: number }) => () => async (path: string, method?: string) => {
    if (method) throw Error("unexpected write");
    count.reads++;
    return path.startsWith("branches/") ? { commit: { sha: "same" } } : { ahead_by: 0 };
  };
  for (const [version, during] of [
    ["manual-1", true],
    ["maintain-7-abc", true],
    ["manual-2", false],
  ] as const) {
    const db = new Queue().db;
    const count = { reads: 0 };
    const scheduler = new Releases(db, unchanged(count));
    expect(scheduler.policies.change(repo, policy)).toBe("saved");
    let draining = during;
    scheduler.draining = () => draining;
    // The service refuses the turn of a queued release for the whole drain.
    scheduler.turns.blocked = () => draining;
    expect(scheduler.enqueue(repo, version, date)).toBeTrue();
    const waited = during ? 0 : 5 * 60000;
    draining = true;
    await scheduler.tick([repo], new Date(+date + waited));
    await scheduler.tick([repo], new Date(+date + 20 * 60000));
    expect(count.reads).toBe(0);
    expect(scheduler.list()[0].state).toBe("queued");
    const resumed = new Releases(db, unchanged(count));
    const admission = +date + 25 * 60000;
    await resumed.tick([repo], new Date(admission));
    expect(count.reads).toBeGreaterThan(0);
    expect(resumed.list()).toMatchObject([
      { version, state: "skipped", start: during ? admission : +date + 20 * 60000 },
    ]);
    expect(resumed.list()[0]).not.toHaveProperty("heldByRollout");
    expect(resumed.list()[0]).not.toHaveProperty("deferredByRollout");
  }
});

test("a drain starting after turn admission records only the first hold", async () => {
  const r = new Releases(new Queue().db);
  expect(r.enqueue(repo, "manual-hold", date)).toBeTrue();
  r.draining = () => true;
  await r.step(r.listActive()[0], +date + 1000);
  r.hold(+date + 5000);
  expect(r.listActive()[0].heldByRollout).toBe(+date + 1000);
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
  expect(writes[2]).toEqual(["pulls/42/merge", { sha: dev, merge_method: "merge" }]);
  expect(r.list()[0].state).toBe("monitoring");
});
test("ignore unrelated CI; failed, skipped and absent jobs never pass", async () => {
  expect((await gate({ ...x, pr: undefined }, async () => ({}))).state).toBe("blocked");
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
    expect((await gate(x, async () => ({ workflow_runs: [{ ...run, ...patch }] }))).state).toBe(
      "waiting",
    );
  const failed = await gate(x, async (path) =>
    path.includes("/jobs?")
      ? { jobs: [{ name: "Verify", head_sha: dev, conclusion: "failure" }] }
      : { workflow_runs: [{ ...run, conclusion: "failure" }] },
  );
  expect(failed).toMatchObject({
    state: "failed",
    runUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/12",
  });
  expect(failed.detail).toContain("ci.yml");
  expect(failed.detail).toContain("Verify");
  const blocked = await gate(x, async () => ({
    workflow_runs: [run],
    jobs: [{ name: "Verify", head_sha: dev, conclusion: "skipped" }],
  }));
  expect(blocked).toMatchObject({
    state: "blocked",
    runUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/12",
  });
  expect(blocked.detail).toContain("Verify (skipped)");
});
test("production follows semantic release and verifies Vercel, not preview", async () => {
  const api = async (path: string) => {
    if (path.startsWith("actions"))
      return {
        workflow_runs: ["ci.yml", "release.yml"].map((file, idx) => ({
          id: 50 + idx,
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
  expect((await monitor(x, api)).state).toBe("done");
  expect((await monitor(x, async (p) => (p.includes("deployments?") ? [] : api(p)))).state).toBe(
    "monitoring",
  );
  const vercelFailed = await monitor(x, async (p) =>
    p.endsWith("/status")
      ? {
          statuses: [{ context: "Vercel", state: "failure", description: "Build failed" }],
        }
      : api(p),
  );
  expect(vercelFailed.state).toBe("failed");
  expect(vercelFailed.detail).toBe("Falló el despliegue de Vercel.");
  expect(vercelFailed.detail).not.toMatch(/\b(failure|error|Build failed)\b/);
  expect(vercelFailed.technicalDetail).toBe("Build failed");
  expect(vercelFailed.reason).toEqual({
    code: "production_vercel_failed",
    params: {
      target: "status",
      vercelState: "failure",
      technicalDetail: "Build failed",
    },
  });
  const vercelProdError = await monitor(x, async (p) =>
    p === "deployments/5/statuses"
      ? [
          {
            state: "error",
            description: "Deployment failed on edge",
            creator: { login: "vercel[bot]" },
          },
        ]
      : api(p),
  );
  expect(vercelProdError.state).toBe("failed");
  expect(vercelProdError.detail).toBe("Error en el despliegue de Vercel en producción.");
  expect(vercelProdError.detail).not.toMatch(/\b(error|failure|Deployment failed)\b/);
  expect(vercelProdError.technicalDetail).toBe("Deployment failed on edge");
  expect(vercelProdError.reason).toEqual({
    code: "production_vercel_failed",
    params: {
      target: "production",
      vercelState: "error",
      technicalDetail: "Deployment failed on edge",
    },
  });
  const vercelBlankDesc = await monitor(x, async (p) =>
    p.endsWith("/status")
      ? {
          statuses: [{ context: "Vercel", state: "failure", description: "   " }],
        }
      : api(p),
  );
  expect(vercelBlankDesc).toEqual({
    state: "failed",
    detail: "Falló el despliegue de Vercel.",
    reason: {
      code: "production_vercel_failed",
      params: {
        target: "status",
        vercelState: "failure",
      },
    },
  });
  expect("technicalDetail" in vercelBlankDesc).toBe(false);
  expect("runUrl" in vercelBlankDesc).toBe(false);
  const vercelMissingDesc = await monitor(x, async (p) =>
    p === "deployments/5/statuses"
      ? [
          {
            state: "failure",
            creator: { login: "vercel[bot]" },
          },
        ]
      : api(p),
  );
  expect(vercelMissingDesc).toEqual({
    state: "failed",
    detail: "Falló el despliegue de Vercel en producción.",
    runUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/51",
    reason: {
      code: "production_vercel_failed",
      params: {
        target: "production",
        vercelState: "failure",
      },
    },
  });
  expect("technicalDetail" in vercelMissingDesc).toBe(false);
  for (const [conclusion, expectedText] of [
    ["failure", "Falló el workflow ci.yml."],
    ["cancelled", "Se canceló el workflow ci.yml."],
    ["timed_out", "Se agotó el tiempo del workflow ci.yml."],
  ] as const) {
    const wfRes = await monitor(x, async (p) => {
      if (p.startsWith("actions/runs?"))
        return {
          workflow_runs: [
            {
              id: 88,
              event: "push",
              head_branch: "main",
              head_sha: "merged",
              path: ".github/workflows/ci.yml",
              conclusion,
            },
          ],
        };
      if (p.includes("/jobs")) return { jobs: [] };
      return api(p);
    });
    expect(wfRes.state).toBe("failed");
    expect(wfRes.detail).toBe(expectedText);
    expect(wfRes.detail).not.toMatch(/\b(failure|error|cancelled|timed_out)\b/);
    expect(wfRes.reason).toEqual({
      code: "production_workflow_failed",
      params: { workflow: "ci.yml", conclusion },
    });
  }
  const unexpectedCommit = await monitor(x, async (p) =>
    p === "commits/main"
      ? { sha: "deadbeef0000", parents: [{ sha: "other" }], commit: { message: "feat: hotfix" } }
      : api(p),
  );
  expect(unexpectedCommit.state).toBe("blocked");
  expect(unexpectedCommit.detail).toContain("deadbee");
});
test("Asaichi needs a successful main smoke run on the merge SHA", async () => {
  const run = {
    id: 77,
    event: "push",
    head_branch: "main",
    head_sha: "merged",
    conclusion: "success",
  };
  for (const [conclusion, expected] of [
    ["success", "done"],
    ["skipped", "monitoring"],
    ["failure", "failed"],
  ] as const) {
    const res = await monitor({ ...x, repo: "asaichi-coffee" }, async () => ({
      workflow_runs: [
        { ...run, path: ".github/workflows/checks.yml" },
        {
          ...run,
          id: 78,
          path: ".github/workflows/post-deploy-smoke.yml",
          conclusion,
        },
      ],
    }));
    expect(res.state).toBe(expected);
    if (conclusion === "failure") {
      expect(res.detail).toContain("post-deploy-smoke.yml");
      expect(res.runUrl).toBe("https://github.com/franprince/asaichi-coffee/actions/runs/78");
    }
  }
});
test("a concurrent change to main blocks the release before merge", async () => {
  const scheduler = new Releases(new Queue().db, () => async (_path, method) => {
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
      expect(result.state).toBe(status === "success" ? "done" : "blocked");
      if (status !== "success") {
        expect(result.detail).toContain(publish);
        expect(result.runUrl).toContain("/actions/runs/12");
      }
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
    if (path.startsWith("compare/")) return writes.length ? range : { ...range, commits: [] };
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
  expect(writes).toEqual(["git/refs"]);
  await next.tick([repo], new Date(+date + 60000));
  expect(writes).toEqual(["git/refs", "pulls"]);
  expect(next.list()[0].state).toBe("checking");
  expect(next.notes(repo, x.version)?.changes[0].title).toContain("new exercise");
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
  expect(reads).toEqual(["compare/" + base + "..." + dev + "?per_page=100&page=1"]);
  expect(scheduler.notes(repo, x.version)?.commits).toHaveLength(1);
  scheduler.save({ ...x, main: "e".repeat(40), dev, pr: 9 }, "done");
  expect(scheduler.notes(repo, x.version)).toBeNull();
});
test("a moving candidate blocks publication after preparing the description", async () => {
  const writes: string[] = [];
  const release = new Releases(new Queue().db, () => async (path, method) => {
    if (method) writes.push(path);
    if (path.startsWith("branches/release/")) return { commit: { sha: "c".repeat(40) } };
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
    reason: { code: "branches_moved_preparing_notes" },
  });
});

test("releases persist structured reason codes and parameters for timeouts, CI, and production deployment", async () => {
  const db = new Queue().db;
  const r = new Releases(db, () => async (path) => {
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: [
          {
            event: "push",
            head_branch: "main",
            head_sha: "merged",
            path: ".github/workflows/ci.yml",
            conclusion: "failure",
          },
        ],
      };
    throw Error(path);
  });
  r.enqueue(repo, "v-timeout", date);
  const timedOut = r.list()[0];
  await r.step(timedOut, date.getTime() + 4 * 3600000);
  expect(r.list()[0]).toMatchObject({
    state: "blocked",
    message: "Timeout in queued",
    reason: { code: "timeout", params: { state: "queued" } },
  });

  r.enqueue(repo, "v-prod-fail", date);
  const prod = r.list()[0];
  prod.merge = "merged";
  r.save(prod, "monitoring");
  expect(r.list()[0].reason).toBeUndefined();
  await r.step(prod, date.getTime());
  expect(r.list()[0]).toMatchObject({
    state: "failed",
    message: "Falló el workflow ci.yml.",
    reason: {
      code: "production_workflow_failed",
      params: {
        workflow: "ci.yml",
        conclusion: "failure",
      },
    },
  });
});

test("resume and pre-PR transitions check branches in bounded parallel waves and short-circuit at concurrency 1", async () => {
  // 1. Resume checks develop, main, release/<version>, then pre-PR checks main, develop, release/<version>.
  const reads: string[] = [];
  const db = new Queue().db;
  const scheduler = new Releases(db, () => async (path, method) => {
    if (!method && path.startsWith("branches/")) reads.push(path);
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path === "pulls") return { number: 15 };
    return [];
  });
  scheduler.enqueue(repo, x.version, date);
  scheduler.save(
    {
      ...x,
      state: "creating",
      dev,
      main: base,
      sha: dev,
      resumeCreation: "pull",
    },
    "creating",
  );
  await scheduler.tick([repo], date);
  expect(reads).toEqual([
    "branches/develop",
    "branches/main",
    "branches/release/" + x.version,
    "branches/main",
    "branches/develop",
    "branches/release/" + x.version,
  ]);
  expect(scheduler.list()[0].state).toBe("checking");

  // 2. Resume short-circuits when develop moves at concurrency 1, and blocks identically at default concurrency.
  const resumeShortCircuitReads: string[] = [];
  const resumeScheduler = new Releases(
    new Queue().db,
    () => async (path, method) => {
      if (method) throw Error("unexpected write");
      if (path.startsWith("branches/")) resumeShortCircuitReads.push(path);
      if (path === "branches/develop") return { commit: { sha: "e".repeat(40) } };
      return { commit: { sha: path === "branches/main" ? base : dev } };
    },
    1,
  );
  resumeScheduler.enqueue(repo, x.version, date);
  resumeScheduler.save(
    {
      ...x,
      state: "creating",
      dev,
      main: base,
      sha: dev,
      resumeCreation: "pull",
    },
    "creating",
  );
  await resumeScheduler.tick([repo], date);
  expect(resumeShortCircuitReads).toEqual(["branches/develop"]);
  expect(resumeScheduler.list()[0]).toMatchObject({
    state: "blocked",
    message: "Branches moved during pause",
  });

  // 3. Pre-PR check short-circuits when main moves without querying develop or release branch.
  const prePrReads: string[] = [];
  let createdRef = false;
  const prePrScheduler = new Releases(new Queue().db, () => async (path, method) => {
    if (path === "git/refs") {
      createdRef = true;
      return { object: { sha: dev } };
    }
    if (path.startsWith("branches/")) {
      if (createdRef) prePrReads.push(path);
      if (createdRef && path === "branches/main") return { commit: { sha: "f".repeat(40) } };
      return { commit: { sha: path === "branches/main" ? base : dev } };
    }
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (method) throw Error("unexpected write: " + path);
    return [];
  });
  await prePrScheduler.tick([repo], date);
  expect(prePrReads).toEqual(["branches/main"]);
  expect(prePrScheduler.list()[0]).toMatchObject({
    state: "blocked",
    message: "Branches moved while preparing notes",
  });
});

test("tick runs distinct repositories concurrently up to the configured bound", async () => {
  const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
  const makeDelayedClient = (
    delays: Record<string, number>,
    tracker: { active: number; peak: number; perRepo: Record<string, number> },
  ) => {
    return (r: string) => async (path: string) => {
      tracker.active++;
      tracker.peak = Math.max(tracker.peak, tracker.active);
      tracker.perRepo[r] = (tracker.perRepo[r] ?? 0) + 1;
      try {
        await Bun.sleep(delays[r] ?? 15);
        if (path.startsWith("branches/"))
          return { commit: { sha: path === "branches/main" ? base : dev } };
        if (path.startsWith("compare/")) return range;
        if (path.startsWith("actions/workflows/")) return { state: "active" };
        if (path === "git/refs") return { object: { sha: dev } };
        if (path === "pulls") return { number: 77 };
        return [];
      } finally {
        tracker.active--;
      }
    };
  };

  // Default concurrency (4): all 4 repos overlap and finish near slowest single repo
  const parallelTracker = { active: 0, peak: 0, perRepo: {} as Record<string, number> };
  const delays = {
    "nihongo-renshuu": 20,
    "asaichi-coffee": 15,
    "spoty-stats": 15,
    "brave-video-downloader": 15,
  };
  const parallel = new Releases(new Queue().db, makeDelayedClient(delays, parallelTracker));
  const startParallel = performance.now();
  await parallel.tick(repos, date);
  const parallelMs = performance.now() - startParallel;

  // Serial baseline (concurrency = 1) for direct comparison
  const serialTracker = { active: 0, peak: 0, perRepo: {} as Record<string, number> };
  const serial = new Releases(new Queue().db, makeDelayedClient(delays, serialTracker), 1);
  const startSerial = performance.now();
  await serial.tick(repos, date);
  const serialMs = performance.now() - startSerial;

  expect(parallelTracker.peak).toBe(4);
  expect(serialTracker.peak).toBe(1);
  // Parallel 4-repo run must be substantially faster than serial sum of all 4 repos
  expect(parallelMs).toBeLessThan(serialMs * 0.6);
  expect(parallel.list().map((item) => item.state)).toEqual([
    "checking",
    "checking",
    "checking",
    "checking",
  ]);

  // Explicit bound override (concurrency = 2): never exceeds 2 concurrent API calls
  const boundedTracker = { active: 0, peak: 0, perRepo: {} as Record<string, number> };
  const bounded = new Releases(new Queue().db, makeDelayedClient(delays, boundedTracker), 2);
  await bounded.tick(repos, date);
  expect(boundedTracker.peak).toBe(2);
  expect(bounded.list().map((item) => item.state)).toEqual([
    "checking",
    "checking",
    "checking",
    "checking",
  ]);
});
test("a rejected GitHub call or active pause on one repository never blocks sibling repositories", async () => {
  const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
  const calls: Record<string, number> = {};
  const db = new Queue().db;
  const scheduler = new Releases(db, (r) => async (path: string) => {
    calls[r] = (calls[r] ?? 0) + 1;
    await Bun.sleep(10);
    if (r === "asaichi-coffee") throw Error("GitHub 502 Bad Gateway");
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") return { object: { sha: dev } };
    if (path === "pulls") return { number: 88 };
    return [];
  });
  // Pre-queue all 4, then pause spoty-stats before tick
  for (const r of repos) expect(scheduler.enqueue(r, "manual-batch", date)).toBeTrue();
  scheduler.controls.change(
    new URLSearchParams({ action: "stop", scope: "spoty-stats", revision: "0" }),
    repos,
    repos,
    +date,
  );

  await scheduler.tick(repos, new Date(+date - 600000));

  const byRepo = Object.fromEntries(scheduler.list().map((item) => [item.repo, item.state]));
  expect(byRepo["nihongo-renshuu"]).toBe("checking");
  expect(byRepo["brave-video-downloader"]).toBe("checking");
  expect(byRepo["spoty-stats"]).toBe("queued");
  expect(byRepo["asaichi-coffee"]).toBe("queued");
  expect(calls["spoty-stats"]).toBeUndefined();
});
test("two active releases for the same repository never step concurrently in one tick", async () => {
  const db = new Queue().db;
  const events: string[] = [];
  const scheduler = new Releases(db, () => async (path: string) => {
    events.push("start:" + path);
    try {
      await Bun.sleep(15);
      if (path.startsWith("branches/")) return { commit: { sha: base } };
      if (path.startsWith("compare/")) return { ahead_by: 0 };
      return [];
    } finally {
      events.push("end:" + path);
    }
  });
  let activeSteps = 0;
  let peakSteps = 0;
  const originalStep = scheduler.step.bind(scheduler);
  scheduler.step = async (item, now) => {
    activeSteps++;
    peakSteps = Math.max(peakSteps, activeSteps);
    try {
      return await originalStep(item, now);
    } finally {
      activeSteps--;
    }
  };
  db.run("INSERT INTO releases VALUES(?,?,?)", [
    repo,
    "v1",
    JSON.stringify({ repo, version: "v1", state: "queued", start: +date }),
  ]);
  db.run("INSERT INTO releases VALUES(?,?,?)", [
    repo,
    "v2",
    JSON.stringify({ repo, version: "v2", state: "queued", start: +date }),
  ]);

  await scheduler.tick([repo], new Date(+date - 600000));
  expect(peakSteps).toBe(1);
  // First release finishes its compare call before the second release starts its branch wave
  const firstCompareEnd = events.indexOf(
    "end:compare/" + base + "..." + base + "?per_page=100&page=1",
  );
  const secondBranchStart = events.indexOf("start:branches/develop", firstCompareEnd);
  expect(firstCompareEnd).toBeGreaterThan(-1);
  expect(secondBranchStart).toBeGreaterThan(firstCompareEnd);
  expect(scheduler.list().map((item) => item.state)).toEqual(["skipped", "skipped"]);
});
test("loadHistory warms multiple repositories concurrently while keeping per-repo order and honoring pauses", async () => {
  const repos = ["nihongo-renshuu", "asaichi-coffee", "spoty-stats", "brave-video-downloader"];
  let activeGlobal = 0;
  let peakGlobal = 0;
  const activePerRepo: Record<string, number> = {};
  const peakPerRepo: Record<string, number> = {};
  const orderPerRepo: Record<string, string[]> = {};
  const calls: Record<string, number> = {};

  const db = new Queue().db;
  const scheduler = new Releases(db, (r) => async (path: string) => {
    calls[r] = (calls[r] ?? 0) + 1;
    activeGlobal++;
    peakGlobal = Math.max(peakGlobal, activeGlobal);
    activePerRepo[r] = (activePerRepo[r] ?? 0) + 1;
    peakPerRepo[r] = Math.max(peakPerRepo[r] ?? 0, activePerRepo[r]);
    try {
      await Bun.sleep(20);
      orderPerRepo[r] = [...(orderPerRepo[r] ?? []), path];
      const headSha = path.includes("b".repeat(40)) ? "b".repeat(40) : dev;
      return {
        ...range,
        commits: [
          {
            sha: headSha,
            commit: { message: "feat: historical change" },
            parents: [{ sha: base }],
          },
        ],
      };
    } finally {
      activePerRepo[r]--;
      activeGlobal--;
    }
  });

  // Seed 2 historical releases per repo
  for (const r of repos) {
    for (const [idx, ver] of ["v1", "v2"].entries()) {
      const headSha = (idx === 0 ? "b" : "d").repeat(40);
      db.run("INSERT INTO releases VALUES(?,?,?)", [
        r,
        ver,
        JSON.stringify({
          repo: r,
          version: ver,
          state: "done",
          start: +date + idx,
          main: base,
          dev: headSha,
          sha: headSha,
          pr: 10 + idx,
        }),
      ]);
    }
  }

  // Pause spoty-stats before warming history
  scheduler.controls.change(
    new URLSearchParams({ action: "stop", scope: "spoty-stats", revision: "0" }),
    repos,
    repos,
    +date,
  );

  await scheduler.loadHistory(repos);

  // 3 unpaused repos should run concurrently
  expect(peakGlobal).toBe(3);
  // Each individual repo must fetch its releases sequentially (peak 1 per repo)
  for (const r of ["nihongo-renshuu", "asaichi-coffee", "brave-video-downloader"]) {
    expect(peakPerRepo[r]).toBe(1);
    expect(scheduler.notes(r, "v1")?.commits).toHaveLength(1);
    expect(scheduler.notes(r, "v2")?.commits).toHaveLength(1);
    // list() orders by rowid DESC so v2 (d*40) is processed before v1 (b*40)
    expect(orderPerRepo[r]).toEqual([
      "compare/" + base + "..." + "d".repeat(40) + "?per_page=100&page=1",
      "compare/" + base + "..." + "b".repeat(40) + "?per_page=100&page=1",
    ]);
  }
  // Paused repo stops immediately with zero API calls
  expect(calls["spoty-stats"]).toBeUndefined();
  expect(scheduler.notes("spoty-stats", "v1")).toBeNull();
  expect(scheduler.notes("spoty-stats", "v2")).toBeNull();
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
    if (path === "pulls/43/reviews?per_page=100&page=1") return [];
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
  expect(dosWrites).toEqual([["PUT", "pulls/43/merge", { sha: dev, merge_method: "merge" }]]);
  expect(dos.list()[0].state).toBe("monitoring");
});

function releaseWithReviews(reviewsForPage: (page: number) => any) {
  let merged = false;
  const reviewPaths: string[] = [];
  const scheduler = new Releases(new Queue().db, () => async (path, method) => {
    if (method === "PUT") {
      merged = true;
      return { merged: true, sha: "merged" };
    }
    if (path.startsWith("branches/"))
      return { commit: { sha: path.endsWith("main") ? base : dev } };
    if (path === "pulls/42")
      return {
        state: "open",
        base: { ref: "main", sha: base },
        head: {
          sha: dev,
          repo: { full_name: "franprince/" + repo },
          ref: "release/" + x.version,
        },
        mergeable: true,
        mergeable_state: "clean",
      };
    if (path.startsWith("actions/runs?")) return { workflow_runs: [run] };
    if (path.includes("/jobs?"))
      return {
        jobs: [{ name: "Verify", head_sha: dev, conclusion: "success" }],
      };
    if (path.startsWith("pulls/42/reviews?")) {
      reviewPaths.push(path);
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      return reviewsForPage(page);
    }
    throw Error(path);
  });
  const candidate = { ...x, main: base, dev, pr: 42 };
  scheduler.enqueue(repo, x.version, date);
  scheduler.save(candidate, "checking");
  return { scheduler, candidate, reviewPaths, isMerged: () => merged };
}

test("ignore untrusted NONE change-request reviews in Releases.step", async () => {
  const { scheduler, candidate, isMerged } = releaseWithReviews(() => [
    {
      id: 1001,
      state: "CHANGES_REQUESTED",
      author_association: "NONE",
      user: { id: 999999, login: "external-user" },
    },
  ]);
  await scheduler.step(candidate, date.getTime());
  expect(scheduler.list()[0].state).toBe("monitoring");
  expect(isMerged()).toBeTrue();
});

test("halt Releases.step on active CHANGES_REQUESTED from authorized maintainers", async () => {
  for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    const { scheduler, candidate, isMerged } = releaseWithReviews(() => [
      {
        id: 3001,
        state: "CHANGES_REQUESTED",
        author_association: association,
        user: { id: 42, login: "maintainer" },
      },
    ]);
    await scheduler.step(candidate, date.getTime());
    expect(scheduler.list()[0]).toMatchObject({
      state: "blocked",
      message: "Review requested",
    });
    expect(isMerged()).toBeFalse();
  }
});

test("subsequent approval supersedes earlier CHANGES_REQUESTED in Releases.step", async () => {
  const { scheduler, candidate, isMerged } = releaseWithReviews(() => [
    {
      id: 10,
      state: "CHANGES_REQUESTED",
      author_association: "OWNER",
      submitted_at: "2026-12-17T01:00:00Z",
      user: { id: 42, login: "owner" },
    },
    {
      id: 11,
      state: "APPROVED",
      author_association: "OWNER",
      submitted_at: "2026-12-17T02:00:00Z",
      user: { id: 42, login: "owner" },
    },
  ]);
  await scheduler.step(candidate, date.getTime());
  expect(scheduler.list()[0].state).toBe("monitoring");
  expect(isMerged()).toBeTrue();
});

test("paginate release reviews past 100 external entries and block if authorized review appears on a later page", async () => {
  const makeUntrusted = (offset: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: offset + i + 1,
      state: "CHANGES_REQUESTED",
      author_association: "NONE",
      user: { id: 8000 + offset + i, login: "ext" },
    }));

  const pass = releaseWithReviews((page) =>
    page === 1 ? makeUntrusted(0, 100) : makeUntrusted(100, 15),
  );
  await pass.scheduler.step(pass.candidate, date.getTime());
  expect(pass.scheduler.list()[0].state).toBe("monitoring");
  expect(pass.isMerged()).toBeTrue();
  expect(pass.reviewPaths).toEqual([
    "pulls/42/reviews?per_page=100&page=1",
    "pulls/42/reviews?per_page=100&page=2",
  ]);

  const blocked = releaseWithReviews((page) =>
    page === 1
      ? makeUntrusted(0, 100)
      : [
          {
            id: 500,
            state: "CHANGES_REQUESTED",
            author_association: "OWNER",
            user: { id: 42, login: "owner" },
          },
        ],
  );
  await blocked.scheduler.step(blocked.candidate, date.getTime());
  expect(blocked.scheduler.list()[0]).toMatchObject({
    state: "blocked",
    message: "Review requested",
  });
  expect(blocked.isMerged()).toBeFalse();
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
  const makeClient = (page2: any[]) => async (path: string, method?: string) => {
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path === "pulls?base=main&state=open&per_page=100&page=1") return forkPage1;
    if (path === "pulls?base=main&state=open&per_page=100&page=2") return page2;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs" && method === "POST") return { object: { sha: dev } };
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
  const blocked = new Releases(new Queue().db, () => makeClient([deletedFork, sameRepoRelease]));
  blocked.enqueue(repo, "manual-same-repo", date);
  await blocked.step(blocked.list()[0], date.getTime());
  expect(blocked.list()[0]).toMatchObject({
    state: "blocked",
    message: "Open release",
  });
});

test("failingJobs and monitor honor custom conclusions, missing run ids and API errors", async () => {
  let called = 0;
  expect(
    await failingJobs(
      async () => {
        called++;
        return { jobs: [{ name: "Verify", conclusion: "failure" }] };
      },
      undefined,
      ["failure"],
    ),
  ).toEqual([]);
  expect(called).toBe(0);

  expect(
    await failingJobs(
      async () => {
        throw Error("GitHub 502");
      },
      99,
      ["failure"],
    ),
  ).toEqual([]);

  const mixedJobs = {
    jobs: [
      { name: "Build", conclusion: "failure" },
      { name: "Deploy", conclusion: "cancelled" },
      { name: "Smoke", conclusion: "timed_out" },
      { name: "Gate", conclusion: "action_required" },
      { name: "Boot", conclusion: "startup_failure" },
      { name: "", conclusion: "failure" },
      { name: null, conclusion: "failure" },
      { name: "Lint", conclusion: "success" },
    ],
  };
  expect(
    await failingJobs(async () => mixedJobs, 12, ["failure", "cancelled", "timed_out"]),
  ).toEqual(["Build", "Deploy", "Smoke"]);
  expect(
    await failingJobs(async () => mixedJobs, 12, [
      "failure",
      "timed_out",
      "action_required",
      "startup_failure",
    ]),
  ).toEqual(["Build", "Smoke", "Gate", "Boot"]);

  const failedRun = {
    id: 88,
    event: "push",
    head_branch: "main",
    head_sha: "merged",
    path: ".github/workflows/release.yml",
    conclusion: "cancelled",
  };
  const withJobs = await monitor(x, async (path) =>
    path.includes("/jobs?") ? mixedJobs : { workflow_runs: [failedRun] },
  );
  expect(withJobs).toEqual({
    state: "failed",
    detail: "Se canceló release.yml en Build, Deploy, Smoke.",
    reason: {
      code: "production_workflow_failed",
      params: {
        workflow: "release.yml",
        jobs: ["Build", "Deploy", "Smoke"],
        conclusion: "cancelled",
      },
    },
    runUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/88",
  });

  const onError = await monitor(x, async (path) => {
    if (path.includes("/jobs?")) throw Error("timeout");
    return { workflow_runs: [failedRun] };
  });
  expect(onError).toEqual({
    state: "failed",
    detail: "Se canceló el workflow release.yml.",
    reason: {
      code: "production_workflow_failed",
      params: { workflow: "release.yml", conclusion: "cancelled" },
    },
    runUrl: "https://github.com/franprince/nihongo-renshuu/actions/runs/88",
  });

  const withoutId = await monitor(x, async (path) => {
    if (path.includes("/jobs?")) throw Error("should not fetch jobs without run id");
    return { workflow_runs: [{ ...failedRun, id: undefined }] };
  });
  expect(withoutId).toEqual({
    state: "failed",
    detail: "Se canceló el workflow release.yml.",
    reason: {
      code: "production_workflow_failed",
      params: { workflow: "release.yml", conclusion: "cancelled" },
    },
    runUrl: undefined,
  });
});

function trackConcurrency(handler: API, delayMs = 8) {
  let active = 0;
  let maxConcurrency = 0;
  const api: API = async (path, method, body) => {
    active++;
    maxConcurrency = Math.max(maxConcurrency, active);
    try {
      await Bun.sleep(delayMs);
      return await handler(path, method, body);
    } finally {
      active--;
    }
  };
  return { api, maxConcurrency: () => maxConcurrency };
}

test("parallel verification waves run independent reads concurrently within configured bounds", async () => {
  // 1. queued creation runs sequentially at concurrency = 1
  const boundedTracker = trackConcurrency(async (path) => {
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") return { object: { sha: dev } };
    if (path === "pulls") return { number: 15 };
    return [];
  });
  const queuedBound = new Releases(new Queue().db, () => boundedTracker.api, 1);
  queuedBound.enqueue(repo, x.version, date);
  await queuedBound.tick([repo], date);
  expect(boundedTracker.maxConcurrency()).toBe(1);
  expect(queuedBound.list()[0].state).toBe("checking");

  // 2. queued creation keeps branch reads and pre-write guards sequential even at concurrency = 4
  const queuedTracker = trackConcurrency(async (path) => {
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "active" };
    if (path === "git/refs") return { object: { sha: dev } };
    if (path === "pulls") return { number: 42 };
    return [];
  });
  const queued = new Releases(new Queue().db, () => queuedTracker.api, 4);
  queued.enqueue(repo, "parallel-queued", date);
  await queued.tick([repo], date);
  expect(queuedTracker.maxConcurrency()).toBe(1);
  expect(queued.list()[0].state).toBe("checking");

  // 3. monitor() for nihongo-renshuu fetches deployments after commits/<sha>/status
  const monitorTracker = trackConcurrency(async (path) => {
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: ["ci.yml", "release.yml"].map((file, idx) => ({
          id: 50 + idx,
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
    throw Error("unexpected " + path);
  });
  expect((await monitor(x, monitorTracker.api)).state).toBe("done");
  expect(monitorTracker.maxConcurrency()).toBe(1);
});

test("queued and monitor preserve exact guard priority when multiple parallel checks fail", async () => {
  // queued: open_release beats ci_disabled and existing_branch
  const openBeatsAll = new Releases(new Queue().db, () => async (path) => {
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("pulls?"))
      return [
        {
          number: 99,
          head: { ref: "release/other", repo: { full_name: "franprince/" + repo } },
        },
      ];
    if (path.startsWith("actions/workflows/")) return { state: "disabled_manually" };
    if (path.startsWith("git/matching-refs/")) return [{ ref: "refs/heads/release/prio-open" }];
    return [];
  });
  openBeatsAll.enqueue(repo, "prio-open", date);
  await openBeatsAll.tick([repo], date);
  expect(openBeatsAll.list()[0]).toMatchObject({
    state: "blocked",
    reason: { code: "open_release" },
  });

  // queued: ci_disabled beats existing_branch
  const ciBeatsBranch = new Releases(new Queue().db, () => async (path) => {
    if (path.startsWith("branches/"))
      return { commit: { sha: path === "branches/main" ? base : dev } };
    if (path.startsWith("compare/")) return range;
    if (path.startsWith("actions/workflows/")) return { state: "disabled_manually" };
    if (path.startsWith("git/matching-refs/")) return [{ ref: "refs/heads/release/prio-ci" }];
    return [];
  });
  ciBeatsBranch.enqueue(repo, "prio-ci", date);
  await ciBeatsBranch.tick([repo], date);
  expect(ciBeatsBranch.list()[0]).toMatchObject({
    state: "blocked",
    reason: { code: "ci_disabled" },
  });

  // monitor: workflow failure beats unexpected main commit
  const wfBeatsCommit = await monitor(x, async (path) => {
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: [
          {
            id: 77,
            event: "push",
            head_branch: "main",
            head_sha: "merged",
            path: ".github/workflows/ci.yml",
            conclusion: "failure",
          },
        ],
      };
    if (path.includes("/jobs?")) return { jobs: [{ name: "Verify", conclusion: "failure" }] };
    if (path === "commits/main")
      return { sha: "unexpected", parents: [{ sha: "other" }], commit: { message: "other" } };
    throw Error(path);
  });
  expect(wfBeatsCommit).toMatchObject({
    state: "failed",
    reason: { code: "production_workflow_failed" },
  });
});

test("parallel wave errors classify 4xx as release_refused and 5xx as retry backoff without unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    // 4xx error in one parallel read -> release_refused
    const refused = new Releases(new Queue().db, () => async (path) => {
      await Bun.sleep(5);
      if (path === "branches/main") throw new GitHubError(403, "GET", path);
      return { commit: { sha: dev } };
    });
    refused.enqueue(repo, "err-4xx", date);
    await refused.tick([repo], date);
    expect(refused.list()[0]).toMatchObject({
      state: "blocked",
      reason: { code: "release_refused" },
      lastError: "GitHub HTTP 403",
    });

    // 5xx error in one parallel read -> retry backoff
    const transient = new Releases(new Queue().db, () => async (path) => {
      await Bun.sleep(5);
      if (path === "git/matching-refs/heads/release/err-5xx")
        throw new GitHubError(502, "GET", path);
      if (path.startsWith("branches/"))
        return { commit: { sha: path === "branches/main" ? base : dev } };
      if (path.startsWith("compare/")) return range;
      if (path.startsWith("actions/workflows/")) return { state: "active" };
      return [];
    });
    transient.enqueue(repo, "err-5xx", date);
    await transient.tick([repo], date);
    expect(transient.list()[0]).toMatchObject({
      state: "queued",
      failures: 1,
      lastError: "GitHub HTTP 502",
    });
    expect(transient.list()[0].retryAt).toBeGreaterThan(date.getTime());

    await Bun.sleep(10);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("monitor queries commits/main after actions/runs so an advancing release commit does not accept the prior deployment", async () => {
  let mainTip: { sha: string; parents: { sha: string }[]; commit: { message: string } } = {
    sha: "merged",
    parents: [{ sha: "prev" }],
    commit: { message: "Merge PR" },
  };
  const calls: string[] = [];
  const res = await monitor(x, async (path) => {
    calls.push(path);
    if (path.startsWith("actions/runs?")) {
      await Bun.sleep(15);
      mainTip = {
        sha: "tagged",
        parents: [{ sha: "merged" }],
        commit: { message: "chore(release): 1.0" },
      };
      calls.push("runs:resolved");
      return {
        workflow_runs: ["ci.yml", "release.yml"].map((file, idx) => ({
          id: 50 + idx,
          event: "push",
          head_branch: "main",
          head_sha: "merged",
          path: ".github/workflows/" + file,
          conclusion: "success",
        })),
      };
    }
    if (path === "commits/main") return mainTip;
    if (path === "commits/merged/status" || path === "commits/tagged/status")
      return { statuses: [] };
    if (path === "deployments?environment=Production&sha=merged")
      return [{ sha: "merged", environment: "Production", id: 5 }];
    if (path === "deployments/5/statuses")
      return [{ state: "success", creator: { login: "vercel[bot]" } }];
    if (path === "deployments?environment=Production&sha=tagged") return [];
    throw Error("unexpected " + path);
  });
  expect(res.state).toBe("monitoring");
  expect(calls.indexOf("runs:resolved")).toBeGreaterThan(-1);
  expect(calls.indexOf("commits/main")).toBeGreaterThan(calls.indexOf("runs:resolved"));
  expect(calls).toContain("deployments?environment=Production&sha=tagged");
  expect(calls).not.toContain("deployments?environment=Production&sha=merged");
  expect(calls).not.toContain("deployments/5/statuses");
});

test("monitor queries deployments after commits/<sha>/status so a new pending deployment on the same commit is not skipped", async () => {
  let deployments = [{ sha: "tagged", environment: "Production", id: 5 }];
  const monitorStatusDeploymentOrder: string[] = [];
  const queriedDeploymentIds: number[] = [];
  const res = await monitor(x, async (path) => {
    if (path.startsWith("actions/runs?"))
      return {
        workflow_runs: ["ci.yml", "release.yml"].map((file, idx) => ({
          id: 50 + idx,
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
    if (path === "commits/tagged/status") {
      monitorStatusDeploymentOrder.push("status:start");
      await Bun.sleep(15);
      deployments = [
        { sha: "tagged", environment: "Production", id: 6 },
        { sha: "tagged", environment: "Production", id: 5 },
      ];
      monitorStatusDeploymentOrder.push("status:end");
      return { statuses: [{ context: "Vercel", state: "success" }] };
    }
    if (path === "deployments?environment=Production&sha=tagged") {
      monitorStatusDeploymentOrder.push("deployments:start");
      return deployments;
    }
    if (path === "deployments/5/statuses") {
      monitorStatusDeploymentOrder.push("deployment:5:statuses");
      queriedDeploymentIds.push(5);
      return [{ state: "success", creator: { login: "vercel[bot]" } }];
    }
    if (path === "deployments/6/statuses") {
      monitorStatusDeploymentOrder.push("deployment:6:statuses");
      queriedDeploymentIds.push(6);
      return [{ state: "pending", creator: { login: "vercel[bot]" } }];
    }
    throw Error("unexpected " + path);
  });
  expect(res.state).toBe("monitoring");
  expect(monitorStatusDeploymentOrder).toEqual([
    "status:start",
    "status:end",
    "deployments:start",
    "deployment:6:statuses",
  ]);
  expect(queriedDeploymentIds).toEqual([6]);
});

test("tick shares the concurrency limit across repositories and internal read waves", async () => {
  const twoRepos = ["nihongo-renshuu", "asaichi-coffee"];
  const makeQueuedClient = () => {
    let activeCalls = 0;
    let peakCalls = 0;
    const client = (): API => async (path) => {
      activeCalls++;
      peakCalls = Math.max(peakCalls, activeCalls);
      try {
        await Bun.sleep(12);
        if (path.startsWith("branches/"))
          return { commit: { sha: path === "branches/main" ? base : dev } };
        if (path.startsWith("compare/")) return range;
        if (path.startsWith("actions/workflows/")) return { state: "active" };
        if (path === "git/refs") return { object: { sha: dev } };
        if (path === "pulls") return { number: 77 };
        return [];
      } finally {
        activeCalls--;
      }
    };
    return { client, peakCalls: () => peakCalls };
  };

  // 1. Two repositories with concurrency = 2 must never run 4 simultaneous queries
  const twoRepoTracker = makeQueuedClient();
  const twoRepoScheduler = new Releases(new Queue().db, twoRepoTracker.client, 2);
  await twoRepoScheduler.tick(twoRepos, date);
  const twoRepoPeakCalls = twoRepoTracker.peakCalls();
  expect(twoRepoPeakCalls).toBe(2);
  expect(twoRepoScheduler.list().map((item) => item.state)).toEqual(["checking", "checking"]);

  // 2. Explicit tick() concurrency override (2 on a concurrency = 4 instance) caps total queries at 2
  const overrideTracker = makeQueuedClient();
  const overrideScheduler = new Releases(new Queue().db, overrideTracker.client, 4);
  await overrideScheduler.tick(twoRepos, date, 2);
  const overrideTickPeakCalls = overrideTracker.peakCalls();
  expect(overrideTickPeakCalls).toBe(2);
  expect(overrideScheduler.list().map((item) => item.state)).toEqual(["checking", "checking"]);

  // 3. Two repositories in 2-way refresh read waves with concurrency = 3 share the 3-call budget
  let refreshActive = 0;
  let refreshPeak = 0;
  const refreshBase = "a".repeat(40);
  const refreshDev = "b".repeat(40);
  const nextDev = "d".repeat(40);
  const refreshDb = new Queue().db;
  const threeCapScheduler = new Releases(
    refreshDb,
    (r) => async (path) => {
      refreshActive++;
      refreshPeak = Math.max(refreshPeak, refreshActive);
      const pr = {
        number: 77,
        state: "open",
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: "clean",
        base: { ref: "main", sha: refreshBase, repo: { full_name: "franprince/" + r } },
        head: {
          ref: "release/refresh-budget",
          sha: refreshDev,
          repo: { full_name: "franprince/" + r },
        },
      };
      try {
        await Bun.sleep(12);
        if (path === "pulls/77") return pr;
        if (path === "branches/develop") return { commit: { sha: nextDev } };
        if (path.startsWith("compare/") && path.endsWith("?per_page=1"))
          return {
            base_commit: { sha: refreshDev },
            merge_base_commit: { sha: refreshDev },
            status: "ahead",
            ahead_by: 1,
            behind_by: 0,
          };
        if (path.startsWith("pulls?")) return [pr];
        if (path.startsWith("actions/workflows/")) return { state: "disabled_manually" };
        if (path.startsWith("compare/")) return range;
        return [];
      } finally {
        refreshActive--;
      }
    },
    3,
  );
  for (const r of twoRepos) {
    refreshDb.run("INSERT INTO releases VALUES(?,?,?)", [
      r,
      "refresh-budget",
      JSON.stringify({
        repo: r,
        version: "refresh-budget",
        state: "checking",
        start: +date,
        pr: 77,
        main: refreshBase,
        dev: refreshDev,
        sha: refreshDev,
      }),
    ]);
  }
  await threeCapScheduler.tick(twoRepos, new Date(+date - 600000));
  expect(refreshPeak).toBe(3);
  expect(threeCapScheduler.list().map((item) => item.reason?.code)).toEqual([
    "ci_disabled",
    "ci_disabled",
  ]);
});

test("release history keeps transitions and drops repeated empty checks", async () => {
  const scheduler = new Releases(new Queue().db);
  const log = new Activity();
  scheduler.activity = log;
  const tick = () => scheduler.tick([repo], new Date("2026-12-18T12:00:00Z"));
  await tick();
  expect(log.snapshot().events).toEqual([]);
  expect(scheduler.enqueue(repo, "v1")).toBe(true);
  const release = scheduler.listActive()[0];
  scheduler.save(release, "checking");
  scheduler.save(release, "checking");
  scheduler.save(release, "done");
  await tick();
  expect(log.snapshot().events.map((e) => e.description)).toEqual([
    repo + " · Release · done",
    repo + " · Release · checking",
    repo + " · Release en cola",
  ]);
});

test("a release records each change of PC wait within checking only once", () => {
  const scheduler = new Releases(new Queue().db);
  scheduler.enqueue(repo, "v1");
  const log = new Activity();
  scheduler.activity = log;
  const release = scheduler.listActive()[0];
  for (const message of [pcWait, "Esperando los cuatro checks de la PC en GitHub.", "private"]) {
    scheduler.save(release, "checking", message);
    scheduler.save(release, "checking", message);
  }
  const events = log.snapshot().events;
  expect(events).toHaveLength(3);
  expect(events[1].description).not.toBe(events[2].description);
  expect(JSON.stringify(events)).not.toContain("private");
});
