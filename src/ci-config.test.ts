import { describe, expect, test } from "bun:test";
import {
  coversWorkflowCatalog,
  isCompleteList,
  isPendingRunStatus,
  isPRRun,
  latestPRRuns,
  type PRRun,
  prRunsPath,
  runJobsPath,
} from "./ci-config";
import type { API } from "./github";

const head = "a".repeat(40);
const base = "b".repeat(40);
const otherHead = "0123456789abcdef0123456789abcdef01234567";
const branch = "stitch/test-branch";
const repo = "asaichi-coffee";

function makeRun(overrides: Partial<PRRun> = {}): PRRun {
  return {
    id: 10,
    path: ".github/workflows/ci.yml",
    head_sha: head,
    head_branch: branch,
    event: "pull_request",
    head_repository: { full_name: "franprince/asaichi-coffee" },
    pull_requests: [{ number: 42, base: { ref: "develop", sha: base }, head: { sha: head } }],
    ...overrides,
  };
}

function yamlAPI(files: Record<string, string>) {
  const calls: string[] = [];
  const api: API = async (path) => {
    calls.push(path);
    const content = files[path];
    if (!content) return null;
    return { encoding: "base64", content: Buffer.from(content).toString("base64") };
  };
  return { api, calls };
}

describe("CI query path builders", () => {
  test("prRunsPath builds the pull_request workflow runs query path", () => {
    expect(prRunsPath(head)).toBe(
      "actions/runs?event=pull_request&head_sha=" + head + "&per_page=100",
    );
    expect(prRunsPath(otherHead)).toBe(
      "actions/runs?event=pull_request&head_sha=" + otherHead + "&per_page=100",
    );
  });

  test("runJobsPath builds the run jobs query path", () => {
    expect(runJobsPath(42)).toBe("actions/runs/42/jobs?per_page=100");
    expect(runJobsPath(987654321)).toBe("actions/runs/987654321/jobs?per_page=100");
  });
});

describe("isCompleteList", () => {
  test("accepts matching arrays and enforces nonEmpty only when requested", () => {
    expect(isCompleteList([1, 2], 2)).toBe(true);
    expect(isCompleteList([1, 2], 2, { nonEmpty: true })).toBe(true);
    expect(isCompleteList([], 0)).toBe(true);
    expect(isCompleteList([], 0, { nonEmpty: true })).toBe(false);
  });

  test("rejects truncated, mismatched, or malformed list responses", () => {
    expect(isCompleteList([1], 2)).toBe(false);
    expect(isCompleteList([1, 2], 1)).toBe(false);
    expect(isCompleteList([1], "1")).toBe(false);
    expect(isCompleteList([1], undefined)).toBe(false);
    expect(isCompleteList(null, 0)).toBe(false);
    expect(isCompleteList(undefined, 0)).toBe(false);
    expect(isCompleteList({}, 0)).toBe(false);
    expect(isCompleteList("ab", 2)).toBe(false);
  });
});

describe("isPRRun", () => {
  test("validates pull request run identity fields and optional matchesRunPR", () => {
    const run = makeRun();
    expect(isPRRun(run, { repo, head, branch })).toBe(true);
    expect(isPRRun(run, { repo, head, branch, pr: 42, base, matchPR: true })).toBe(true);
    expect(
      isPRRun(makeRun({ head_repository: { full_name: "franprince/video-downloader-plugin" } }), {
        repo: "brave-video-downloader",
        head,
        branch,
      }),
    ).toBe(true);
  });

  test("rejects invalid identity fields and mismatched PR metadata", () => {
    const match = { repo, head, branch, pr: 42, base, matchPR: true };
    expect(isPRRun(null, match)).toBe(false);
    expect(isPRRun(undefined, match)).toBe(false);
    for (const invalid of [
      { id: 0 },
      { id: -5 },
      { id: 1.5 },
      { id: Number.MAX_SAFE_INTEGER + 1 },
      { id: undefined },
      { path: "" },
      { path: undefined },
      { head_sha: otherHead },
      { head_branch: "stitch/other" },
      { event: "push" },
      { head_repository: { full_name: "stranger/asaichi-coffee" } },
      { head_repository: null },
      { pull_requests: [] },
      {
        pull_requests: [{ number: 99, base: { ref: "develop", sha: base }, head: { sha: head } }],
      },
      {
        pull_requests: [{ number: 42, base: { ref: "main", sha: base }, head: { sha: head } }],
      },
      {
        pull_requests: [
          { number: 42, base: { ref: "develop", sha: otherHead }, head: { sha: head } },
        ],
      },
      {
        pull_requests: [
          { number: 42, base: { ref: "develop", sha: base }, head: { sha: otherHead } },
        ],
      },
    ] as Partial<PRRun>[]) {
      expect(isPRRun(makeRun(invalid), match)).toBe(false);
    }
    expect(isPRRun(makeRun(), { repo, head, branch, matchPR: true })).toBe(false);
    expect(isPRRun(makeRun({ pull_requests: [] }), { repo, head, branch })).toBe(true);
  });
});

describe("latestPRRuns", () => {
  test("indexes the highest run ID per workflow path", () => {
    const latest = latestPRRuns(
      [
        makeRun({ id: 12, path: ".github/workflows/ci.yml" }),
        makeRun({ id: 5, path: ".github/workflows/lint.yml" }),
        makeRun({ id: 25, path: ".github/workflows/ci.yml" }),
        makeRun({ id: 18, path: ".github/workflows/ci.yml" }),
      ],
      { repo, head, branch, pr: 42, base, matchPR: true },
    );
    expect(latest).toEqual(
      new Map([
        [".github/workflows/ci.yml", 25],
        [".github/workflows/lint.yml", 5],
      ]),
    );
    expect(latestPRRuns([], { repo, head, branch })).toEqual(new Map());
  });

  test("fails closed when any run in the list is invalid", () => {
    const stalePR = makeRun({ id: 9, pull_requests: [] });
    const good = makeRun({ id: 10 });
    expect(latestPRRuns([stalePR, good], { repo, head, branch })).toEqual(
      new Map([[".github/workflows/ci.yml", 10]]),
    );
    expect(
      latestPRRuns([stalePR, good], { repo, head, branch, pr: 42, base, matchPR: true }),
    ).toBeNull();
    expect(
      latestPRRuns([good, makeRun({ id: 11, event: "workflow_dispatch" })], {
        repo,
        head,
        branch,
      }),
    ).toBeNull();
  });
});

describe("isPendingRunStatus", () => {
  test("recognizes the five pending GitHub Actions run statuses", () => {
    for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
      expect(isPendingRunStatus(status)).toBe(true);
    }
    for (const status of ["completed", "failure", "success", "cancelled", "", undefined, null, 1]) {
      expect(isPendingRunStatus(status)).toBe(false);
    }
  });
});

describe("coversWorkflowCatalog", () => {
  test("accepts matched, exempt, and proven unrelated workflows without extra API calls", async () => {
    const latest = new Map([[".github/workflows/ci.yml", 10]]);
    const { api, calls } = yamlAPI({
      ["contents/.github/workflows/release.yml?ref=" + base]:
        "on:\n  release:\n    types: [published]\n",
    });
    expect(
      await coversWorkflowCatalog(
        api,
        [
          { path: ".github/workflows/ci.yml" },
          { path: "dynamic/dependabot/dependabot-updates" },
          { path: ".github/workflows/release.yml" },
        ],
        latest,
        base,
        { exempt: ["dynamic/dependabot/dependabot-updates"], requireMatch: true },
      ),
    ).toBe(true);
    expect(calls).toEqual(["contents/.github/workflows/release.yml?ref=" + base]);
  });

  test("rejects unverified missing workflows, invalid paths, and unmet requireMatch", async () => {
    const latest = new Map([[".github/workflows/ci.yml", 10]]);
    const { api } = yamlAPI({
      ["contents/.github/workflows/pr.yml?ref=" + base]: "on:\n  pull_request:\n",
      ["contents/.github/workflows/nightly.yml?ref=" + base]:
        "on:\n  schedule:\n    - cron: '0 0 * * *'\n",
    });
    expect(
      await coversWorkflowCatalog(
        api,
        [{ path: ".github/workflows/ci.yml" }, { path: ".github/workflows/pr.yml" }],
        latest,
        base,
      ),
    ).toBe(false);
    expect(
      await coversWorkflowCatalog(
        api,
        [{ path: "dynamic/dependabot/dependabot-updates" }],
        latest,
        base,
      ),
    ).toBe(false);
    expect(
      await coversWorkflowCatalog(
        api,
        [
          { path: "dynamic/dependabot/dependabot-updates" },
          { path: ".github/workflows/nightly.yml" },
        ],
        new Map(),
        base,
        { exempt: ["dynamic/dependabot/dependabot-updates"], requireMatch: true },
      ),
    ).toBe(false);
    expect(
      await coversWorkflowCatalog(
        api,
        [{ path: ".github/workflows/nightly.yml" }],
        new Map(),
        base,
      ),
    ).toBe(true);
    expect(await coversWorkflowCatalog(api, [], new Map(), base)).toBe(true);
    expect(await coversWorkflowCatalog(api, [], new Map(), base, { requireMatch: true })).toBe(
      false,
    );
    expect(await coversWorkflowCatalog(api, [null], latest, base)).toBe(false);
    expect(await coversWorkflowCatalog(api, [{ path: 123 }], latest, base)).toBe(false);
  });
});
