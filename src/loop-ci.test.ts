import { afterEach, expect, test } from "bun:test";
import { loopPullAPI } from "./github";
import { loopCI } from "./loop-ci";

const token = process.env.GITHUB_TOKEN;
afterEach(() => {
  if (token === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = token;
});

const sha = "a".repeat(40),
  base = "b".repeat(40),
  branch = "stitch/repair";
function setup() {
  process.env.GITHUB_TOKEN = "unit-test";
  const commit = { oid: sha, status: null, statusCheckRollup: null };
  const pr = {
    number: 52,
    state: "OPEN",
    isDraft: false,
    baseRefName: "develop",
    headRefName: branch,
    headRefOid: sha,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    commits: { nodes: [{ commit }] },
  };
  const repository = {
    nameWithOwner: "franprince/imported",
    pullRequest: pr,
    ref: { target: { oid: base } },
  };
  const result = { data: { repository } };
  const cfg = {
    calls: 0,
    workflows: 0,
    runs: 0,
    denial: 403,
    permission: true,
    statuses: false,
    checks: false,
  };
  const request = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/graphql") {
      cfg.calls++;
      const body = JSON.parse(String(init.body));
      expect(init.method).toBe("POST");
      expect(body.variables).toEqual({ repo: "imported", pr: 52 });
      expect(body.query).toStartWith("query ");
      return Response.json(result);
    }
    expect(init.method).toBe("GET");
    if (path.endsWith("/workflows"))
      return Response.json({
        total_count: cfg.workflows,
        workflows: cfg.workflows ? [{ path: ".github/workflows/ci.yml" }] : [],
      });
    if (path.endsWith("/runs"))
      return Response.json({ total_count: cfg.runs, workflow_runs: cfg.runs ? [{ id: 1 }] : [] });
    const checks = path.endsWith("/check-runs");
    if (checks && cfg.checks)
      return Response.json({
        total_count: 1,
        check_runs: [{ head_sha: sha, status: "completed", conclusion: "skipped" }],
      });
    if (!checks && cfg.statuses) return Response.json([{ state: "failure", context: "external" }]);
    return Response.json(
      {},
      {
        status: cfg.denial,
        headers: {
          "x-accepted-github-permissions": cfg.permission
            ? checks
              ? "checks=read"
              : "statuses=read"
            : "",
        },
      },
    );
  }) as typeof fetch;
  const verify = () =>
    loopCI(loopPullAPI("imported", 52, sha, request), "imported", 52, sha, base, branch);
  return { commit, pr, repository, result, cfg, verify };
}

test("restricted REST check reads require a complete, clean GitHub PR summary at the reviewed head and live base", async () => {
  const s = setup();
  expect(await s.verify()).toBe("absent");
  expect(s.cfg.calls).toBe(1);
  for (const change of [
    { headRefOid: base },
    { headRefName: "other" },
    { baseRefName: "other" },
    { number: 53 },
    { state: "CLOSED" },
    { mergeable: "UNKNOWN" },
    { mergeStateStatus: "UNSTABLE" },
    { isDraft: true },
    { commits: { nodes: [] } },
  ]) {
    const x = setup();
    Object.assign(x.pr, change);
    expect(await x.verify()).toBe("blocked");
  }
  for (const change of [
    { oid: base },
    { status: undefined },
    { status: { state: "SUCCESS" } },
    { statusCheckRollup: undefined },
    { statusCheckRollup: { state: "SUCCESS" } },
  ]) {
    const x = setup();
    Object.assign(x.commit, change);
    expect(await x.verify()).toBe("blocked");
  }
  const stale = setup();
  stale.repository.ref.target.oid = sha;
  expect(await stale.verify()).toBe("blocked");
  const partial = setup();
  Object.assign(partial.result, { errors: [{ type: "FORBIDDEN" }] });
  expect(await partial.verify()).toBe("blocked");
});

test("a refused check read cannot hide workflows, runs, independent checks, or other errors", async () => {
  for (const change of [
    { workflows: 1 },
    { runs: 1 },
    { statuses: true },
    { checks: true },
    { denial: 500 },
    { denial: 404 },
    { permission: false },
  ]) {
    const x = setup();
    Object.assign(x.cfg, change);
    expect(await x.verify()).toBe("blocked");
    expect(x.cfg.calls).toBe(0);
  }
});
