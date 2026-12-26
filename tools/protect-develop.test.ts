import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildRulesetPayload,
  DEFAULT_REPO,
  diffRuleset,
  EXPECTED_PR_CHECKS,
  GhApiError,
  type GhApiFn,
  inspectRepoWorkflows,
  inspectWorkflowTexts,
  LEGACY_BRANCH,
  type LiveRuleset,
  PUSH_ONLY_CHECKS,
  parseCliArgs,
  RULESET_NAME,
  runProtectDevelop,
  TARGET_BRANCH,
} from "./protect-develop";

const REPO_ROOT = resolve(import.meta.dir, "..");

type RecordedCall = {
  method: string;
  path: string;
  body?: Record<string, unknown>;
};

function createMockGhApi(state: {
  defaultBranch: string;
  openPulls?: Array<{
    number: number;
    title: string;
    base: { ref: string };
    head: { ref: string };
  }>;
  rulesets?: LiveRuleset[];
  legacyBranch?: { exists: boolean; aheadBy?: number; behindBy?: number };
}): { ghApi: GhApiFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];

  const ghApi: GhApiFn = async (path, method = "GET", body) => {
    calls.push({ method, path, body });

    if (method === "GET") {
      if (path === "") {
        return { default_branch: state.defaultBranch };
      }
      if (path.startsWith("pulls?state=open")) {
        return state.openPulls ?? [];
      }
      if (path === "rulesets?includes_parents=false") {
        return (state.rulesets ?? []).map((r) => ({
          id: r.id,
          name: r.name,
          target: r.target,
          enforcement: r.enforcement,
        }));
      }
      if (path.startsWith("rulesets/")) {
        const id = Number.parseInt(path.slice("rulesets/".length), 10);
        const found = (state.rulesets ?? []).find((r) => r.id === id);
        if (!found) throw new GhApiError("Not Found", 404);
        return found;
      }
      if (path.startsWith(`compare/${TARGET_BRANCH}...`)) {
        const legacy = state.legacyBranch ?? { exists: true, aheadBy: 0, behindBy: 394 };
        if (!legacy.exists) {
          throw new GhApiError("GET compare failed (HTTP 404 Not Found)", 404);
        }
        return {
          ahead_by: legacy.aheadBy ?? 0,
          behind_by: legacy.behindBy ?? 394,
        };
      }
    }

    if (method === "PATCH" && path === "") {
      return { default_branch: body?.default_branch ?? TARGET_BRANCH };
    }
    if (method === "POST" && path === "rulesets") {
      return { id: 99, ...body };
    }
    if (method === "PUT" && path.startsWith("rulesets/")) {
      return { id: Number.parseInt(path.slice("rulesets/".length), 10), ...body };
    }
    if (method === "DELETE" && path === `git/refs/heads/${LEGACY_BRANCH}`) {
      return null;
    }

    throw new Error(`Unexpected mock gh api call: ${method} ${path}`);
  };

  return { ghApi, calls };
}

describe("workflow inspection", () => {
  test("verifies tracked ci.yml and container-release.yml PR checks and excludes push-only publish", () => {
    const result = inspectRepoWorkflows(REPO_ROOT);
    expect(result.errors).toEqual([]);
    expect(result.prChecks).toEqual([...EXPECTED_PR_CHECKS]);
    expect(result.pushOnlyChecks).toEqual([...PUSH_ONLY_CHECKS]);
    expect(result.prChecks).not.toContain("Publish attested GHCR image");
  });

  test("flags renamed PR checks and push-only publish leaking onto pull_request", () => {
    const mutated = inspectWorkflowTexts([
      {
        file: ".github/workflows/ci.yml",
        content: [
          "on:",
          "  pull_request:",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          "    name: Renamed Verify",
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
      {
        file: ".github/workflows/container-release.yml",
        content: [
          "on:",
          "  pull_request:",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          "    name: Build and smoke test container",
          "    runs-on: ubuntu-latest",
          "  publish:",
          "    name: Publish attested GHCR image",
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
    ]);

    expect(mutated.errors.some((e) => e.includes("Publish attested GHCR image"))).toBe(true);
    expect(mutated.errors.some((e) => e.includes("Expected required PR check 'Verify'"))).toBe(
      true,
    );
  });

  test("maps valid unrelated-label dynamic job names to their active check names", () => {
    const valid = inspectWorkflowTexts([
      {
        file: ".github/workflows/ci.yml",
        content: [
          "on:",
          "  pull_request:",
          "    types: [opened, synchronize, reopened, labeled]",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          `    name: "\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && 'Ignore unrelated label' || 'Verify' }}"`,
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
      {
        file: ".github/workflows/container-release.yml",
        content: [
          "on:",
          "  pull_request:",
          "    types: [opened, synchronize, reopened, labeled]",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          `    name: "\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc' && 'Ignore unrelated label' || 'Build and smoke test container' }}"`,
          "    runs-on: ubuntu-latest",
          "  publish:",
          "    name: Publish attested GHCR image",
          "    if: github.event_name == 'push' && github.ref == 'refs/heads/develop'",
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
    ]);

    expect(valid.errors).toEqual([]);
    expect(valid.prChecks).toEqual([...EXPECTED_PR_CHECKS]);
    expect(valid.pushOnlyChecks).toEqual([...PUSH_ONLY_CHECKS]);
  });

  test("rejects unrecognized dynamic job name expressions and renamed dynamic fallbacks", () => {
    const invalidExpr = inspectWorkflowTexts([
      {
        file: ".github/workflows/ci.yml",
        content: [
          "on:",
          "  pull_request:",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          `    name: "\${{ github.event.action == 'labeled' && 'Ignore unrelated label' || 'Verify' }}"`,
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
      {
        file: ".github/workflows/container-release.yml",
        content: [
          "on:",
          "  pull_request:",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          `    name: "\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && 'Ignore unrelated label' || 'Renamed container check' }}"`,
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
    ]);

    expect(invalidExpr.errors.some((e) => e.includes("Expected required PR check 'Verify'"))).toBe(
      true,
    );
    expect(
      invalidExpr.errors.some((e) =>
        e.includes("Expected required PR check 'Build and smoke test container'"),
      ),
    ).toBe(true);
    expect(invalidExpr.errors.some((e) => e.includes("Unexpected PR check(s)"))).toBe(true);
  });

  test("rejects Ignore unrelated label and whitespace-only dynamic fallbacks", () => {
    const invalidFallbacks = inspectWorkflowTexts([
      {
        file: ".github/workflows/ci.yml",
        content: [
          "on:",
          "  pull_request:",
          "    types: [opened, synchronize, reopened, labeled]",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          `    name: "\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && 'Ignore unrelated label' || 'Ignore unrelated label' }}"`,
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
      {
        file: ".github/workflows/container-release.yml",
        content: [
          "on:",
          "  pull_request:",
          "    types: [opened, synchronize, reopened, labeled]",
          "    branches: [develop]",
          "jobs:",
          "  verify:",
          `    name: "\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc' && 'Ignore unrelated label' || '   ' }}"`,
          "    runs-on: ubuntu-latest",
        ].join("\n"),
      },
    ]);

    expect(
      invalidFallbacks.errors.some((e) => e.includes("Expected required PR check 'Verify'")),
    ).toBe(true);
    expect(
      invalidFallbacks.errors.some((e) =>
        e.includes("Expected required PR check 'Build and smoke test container'"),
      ),
    ).toBe(true);
    expect(invalidFallbacks.errors.some((e) => e.includes("Unexpected PR check(s)"))).toBe(true);
  });

  test("tracked workflows isolate unrelated PR label concurrency and guard jobs.verify", () => {
    const specs = [
      {
        file: ".github/workflows/ci.yml",
        groupPrefix: `\${{ github.workflow }}-\${{ github.ref }}`,
        activeName: "Verify",
      },
      {
        file: ".github/workflows/container-release.yml",
        groupPrefix: `container-release-\${{ github.ref }}`,
        activeName: "Build and smoke test container",
      },
    ] as const;

    for (const { file, groupPrefix, activeName } of specs) {
      const doc = Bun.YAML.parse(readFileSync(resolve(REPO_ROOT, file), "utf8")) as Record<
        string,
        unknown
      >;
      const onField = doc.on as Record<string, unknown>;
      const pullRequest = onField.pull_request as Record<string, unknown>;
      const concurrency = doc.concurrency as Record<string, unknown>;
      const jobs = doc.jobs as Record<string, Record<string, unknown>>;
      const verify = jobs.verify;

      expect(onField.pull_request_target).toBeUndefined();
      expect(pullRequest.types).toEqual(["opened", "synchronize", "reopened", "labeled"]);
      expect(concurrency.group).toBe(
        `${groupPrefix}\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc' && '-ignored-label' || '' }}`,
      );
      expect(concurrency["cancel-in-progress"]).toBe(
        `\${{ github.event_name == 'pull_request' && !(github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc') }}`,
      );
      expect(verify.if).toBe(
        `\${{ github.event_name != 'pull_request' || github.event.action != 'labeled' || github.event.label.name == 'stitch-ci' || github.event.label.name == 'stitch-ci-pc' }}`,
      );
      expect(verify.name).toBe(
        `\${{ github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'stitch-ci' && github.event.label.name != 'stitch-ci-pc' && 'Ignore unrelated label' || '${activeName}' }}`,
      );
    }
  });
});

describe("ruleset payload generation and diffing", () => {
  test("builds active Protect develop payload with both PR checks and 0 approvals by default", () => {
    const payload = buildRulesetPayload();
    expect(payload).toEqual({
      name: RULESET_NAME,
      target: "branch",
      enforcement: "active",
      conditions: {
        ref_name: {
          include: ["~DEFAULT_BRANCH"],
          exclude: [],
        },
      },
      rules: [
        { type: "deletion" },
        { type: "non_fast_forward" },
        {
          type: "pull_request",
          parameters: {
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_approving_review_count: 0,
            required_review_thread_resolution: false,
          },
        },
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [
              { context: "Verify" },
              { context: "Build and smoke test container" },
            ],
          },
        },
      ],
    });
  });

  test("supports overriding required_approving_review_count via CLI flag", () => {
    const parsed = parseCliArgs(["--apply", "--required-approvals", "1"]);
    expect(parsed.apply).toBe(true);
    expect(parsed.requiredApprovals).toBe(1);

    const payload = buildRulesetPayload(EXPECTED_PR_CHECKS, parsed.requiredApprovals);
    const prRule = payload.rules.find((r) => r.type === "pull_request");
    expect(prRule?.type).toBe("pull_request");
    if (prRule && prRule.type === "pull_request") {
      expect(prRule.parameters?.required_approving_review_count).toBe(1);
    }
  });

  test("explicitly rejects push-only Publish attested GHCR image in required_status_checks", () => {
    expect(() =>
      buildRulesetPayload([
        "Verify",
        "Build and smoke test container",
        "Publish attested GHCR image",
      ]),
    ).toThrow("Publish attested GHCR image");
  });

  test("diffRuleset flags missing rules, non-strict checks, and push-only check deadlocks", () => {
    const desired = buildRulesetPayload();
    const drifted: LiveRuleset = {
      id: 42,
      name: RULESET_NAME,
      target: "branch",
      enforcement: "evaluate",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        { type: "deletion" },
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: "Verify" },
              { context: "Publish attested GHCR image" },
            ],
          },
        },
      ],
    };

    const gaps = diffRuleset(drifted, desired);
    expect(gaps.some((g) => g.includes("enforcement is 'evaluate'"))).toBe(true);
    expect(gaps.some((g) => g.includes("non_fast_forward"))).toBe(true);
    expect(gaps.some((g) => g.includes("pull_request"))).toBe(true);
    expect(gaps.some((g) => g.includes("strict_required_status_checks_policy"))).toBe(true);
    expect(gaps.some((g) => g.includes("Publish attested GHCR image"))).toBe(true);
    expect(gaps.some((g) => g.includes("Build and smoke test container"))).toBe(true);
  });
});

describe("dry-run audit mode and idempotent --apply", () => {
  test("dry-run reports exact gaps and planned calls without mutating GitHub", async () => {
    const { ghApi, calls } = createMockGhApi({
      defaultBranch: LEGACY_BRANCH,
      openPulls: [],
      rulesets: [],
      legacyBranch: { exists: true, aheadBy: 0, behindBy: 394 },
    });
    const output: string[] = [];

    const report = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: false,
        deleteLegacyBranch: false,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi,
        findLocalReferences: async () => [],
        log: (line) => output.push(line),
      },
    );

    expect(report.exitCode).toBe(1);
    expect(report.appliedCalls).toEqual([]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(report.plannedCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "PATCH ",
      "POST rulesets",
    ]);
    const text = output.join("\n");
    expect(text).toContain("default_branch is 'codex/stitch-queue'");
    expect(text).toContain("Verify, Build and smoke test container");
    expect(text).toContain("Publish attested GHCR image");
    expect(text).toContain("Planned GitHub API calls (dry-run):");
  });

  test("check mode exits 0 when live GitHub settings already match desired rules", async () => {
    const desired = buildRulesetPayload();
    const { ghApi, calls } = createMockGhApi({
      defaultBranch: TARGET_BRANCH,
      openPulls: [],
      rulesets: [{ id: 7, ...desired }],
      legacyBranch: { exists: false },
    });
    const output: string[] = [];

    const report = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: false,
        deleteLegacyBranch: true,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi,
        findLocalReferences: async () => [],
        log: (line) => output.push(line),
      },
    );

    expect(report.exitCode).toBe(0);
    expect(report.gaps).toEqual([]);
    expect(report.plannedCalls).toEqual([]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(output.join("\n")).toContain("PASS:");
  });

  test("--apply creates missing ruleset and updates default_branch to develop", async () => {
    const { ghApi, calls } = createMockGhApi({
      defaultBranch: LEGACY_BRANCH,
      openPulls: [],
      rulesets: [],
      legacyBranch: { exists: true, aheadBy: 0, behindBy: 394 },
    });

    const report = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: true,
        deleteLegacyBranch: false,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi,
        findLocalReferences: async () => [],
        log: () => {},
      },
    );

    expect(report.exitCode).toBe(0);
    const mutations = calls.filter((c) => c.method !== "GET");
    expect(mutations.map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH ", "POST rulesets"]);
    expect(mutations[0]?.body).toEqual({ default_branch: TARGET_BRANCH });
    expect(mutations[1]?.body).toEqual(buildRulesetPayload() as unknown as Record<string, unknown>);
  });

  test("refuses to replace existing approvals, additional rules, or custom checks", async () => {
    for (const extra of [
      null,
      { type: "required_signatures" },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: "Custom CI", integration_id: 85 }],
        },
      },
    ]) {
      const live = buildRulesetPayload(EXPECTED_PR_CHECKS, extra ? 0 : 2);
      live.rules = live.rules.filter((r) => r.type !== "required_status_checks");
      if (extra) live.rules.push(extra);
      const mock = createMockGhApi({
        defaultBranch: LEGACY_BRANCH,
        rulesets: [{ id: 123, ...live }],
        legacyBranch: { exists: false },
      });
      const report = await runProtectDevelop(
        {
          repo: DEFAULT_REPO,
          apply: true,
          deleteLegacyBranch: false,
          requiredApprovals: 0,
          help: false,
        },
        {
          repoRoot: REPO_ROOT,
          ghApi: mock.ghApi,
          findLocalReferences: async () => [],
          log: () => {},
        },
      );
      expect(report.exitCode).toBe(1);
      expect(report.blockers.some((reason) => reason.includes("existing protections"))).toBeTrue();
      expect(mock.calls.every((call) => call.method === "GET")).toBeTrue();
    }
  });

  test("--apply idempotently updates an existing drifted ruleset via PUT and skips when converged", async () => {
    const staleRuleset: LiveRuleset = {
      id: 123,
      name: RULESET_NAME,
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        { type: "deletion" },
        { type: "non_fast_forward" },
        {
          type: "pull_request",
          parameters: {
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_approving_review_count: 0,
            required_review_thread_resolution: false,
          },
        },
      ],
    };

    const first = createMockGhApi({
      defaultBranch: TARGET_BRANCH,
      rulesets: [staleRuleset],
      legacyBranch: { exists: false },
    });

    const updateReport = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: true,
        deleteLegacyBranch: false,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi: first.ghApi,
        findLocalReferences: async () => [],
        log: () => {},
      },
    );

    expect(updateReport.exitCode).toBe(0);
    expect(
      first.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`),
    ).toEqual(["PUT rulesets/123"]);

    const second = createMockGhApi({
      defaultBranch: TARGET_BRANCH,
      rulesets: [{ id: 123, ...buildRulesetPayload() }],
      legacyBranch: { exists: false },
    });

    const noopReport = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: true,
        deleteLegacyBranch: false,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi: second.ghApi,
        findLocalReferences: async () => [],
        log: () => {},
      },
    );

    expect(noopReport.exitCode).toBe(0);
    expect(second.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

describe("--delete-legacy-branch guardrails", () => {
  test("deletes codex/stitch-queue only after switching default_branch when 0 open PRs and 0 commits ahead", async () => {
    const { ghApi, calls } = createMockGhApi({
      defaultBranch: LEGACY_BRANCH,
      openPulls: [],
      rulesets: [{ id: 7, ...buildRulesetPayload() }],
      legacyBranch: { exists: true, aheadBy: 0, behindBy: 394 },
    });

    const report = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: true,
        deleteLegacyBranch: true,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi,
        findLocalReferences: async () => [],
        log: () => {},
      },
    );

    expect(report.exitCode).toBe(0);
    const mutations = calls.filter((c) => c.method !== "GET");
    expect(mutations.map((c) => `${c.method} ${c.path}`)).toEqual([
      "PATCH ",
      `DELETE git/refs/heads/${LEGACY_BRANCH}`,
    ]);
  });

  test("refuses to delete codex/stitch-queue when open PRs target it or commits are ahead of develop", async () => {
    const withOpenPr = createMockGhApi({
      defaultBranch: TARGET_BRANCH,
      openPulls: [
        {
          number: 55,
          title: "Legacy PR",
          base: { ref: LEGACY_BRANCH },
          head: { ref: "feature/x" },
        },
      ],
      rulesets: [{ id: 7, ...buildRulesetPayload() }],
      legacyBranch: { exists: true, aheadBy: 0, behindBy: 10 },
    });

    const prBlocked = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: true,
        deleteLegacyBranch: true,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi: withOpenPr.ghApi,
        findLocalReferences: async () => [],
        log: () => {},
      },
    );

    expect(prBlocked.exitCode).toBe(1);
    expect(prBlocked.blockers.some((b) => b.includes("open PR"))).toBe(true);
    expect(withOpenPr.calls.filter((c) => c.method !== "GET")).toEqual([]);

    const withAheadCommits = createMockGhApi({
      defaultBranch: TARGET_BRANCH,
      openPulls: [],
      rulesets: [{ id: 7, ...buildRulesetPayload() }],
      legacyBranch: { exists: true, aheadBy: 2, behindBy: 10 },
    });

    const aheadBlocked = await runProtectDevelop(
      {
        repo: DEFAULT_REPO,
        apply: true,
        deleteLegacyBranch: true,
        requiredApprovals: 0,
        help: false,
      },
      {
        repoRoot: REPO_ROOT,
        ghApi: withAheadCommits.ghApi,
        findLocalReferences: async () => [],
        log: () => {},
      },
    );

    expect(aheadBlocked.exitCode).toBe(1);
    expect(aheadBlocked.blockers.some((b) => b.includes("2 commit(s) ahead"))).toBe(true);
    expect(withAheadCommits.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
