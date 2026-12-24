import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const DEFAULT_REPO = "franprince/stitch-orchestrator";
export const TARGET_BRANCH = "develop";
export const LEGACY_BRANCH = "codex/stitch-queue";
export const RULESET_NAME = "Protect develop";

export const WORKFLOW_FILES = [
  ".github/workflows/ci.yml",
  ".github/workflows/container-release.yml",
] as const;

export const EXPECTED_PR_CHECKS = ["Verify", "Build and smoke test container"] as const;
export const PUSH_ONLY_CHECKS = ["Publish attested GHCR image"] as const;

const IGNORED_LOCAL_REF_FILES = new Set([
  "HANDOFF.md",
  "README.md",
  "docs/develop-branch-protection-proposal.md",
  "tools/protect-develop.ts",
  "tools/protect-develop.test.ts",
]);

export type CliOptions = {
  repo: string;
  apply: boolean;
  deleteLegacyBranch: boolean;
  requiredApprovals: number;
  help: boolean;
};

export type WorkflowJobInfo = {
  file: string;
  jobId: string;
  name: string;
  pushOnly: boolean;
};

export type WorkflowAuditResult = {
  prChecks: string[];
  pushOnlyChecks: string[];
  jobs: WorkflowJobInfo[];
  errors: string[];
};

export type StatusCheckEntry = {
  context: string;
  integration_id?: number | null;
};

export type RulesetRule =
  | { type: "deletion" }
  | { type: "non_fast_forward" }
  | {
      type: "pull_request";
      parameters: {
        dismiss_stale_reviews_on_push: boolean;
        require_code_owner_review: boolean;
        require_last_push_approval: boolean;
        required_approving_review_count: number;
        required_review_thread_resolution: boolean;
      };
    }
  | {
      type: "required_status_checks";
      parameters: {
        strict_required_status_checks_policy: boolean;
        do_not_enforce_on_create?: boolean;
        required_status_checks: StatusCheckEntry[];
      };
    }
  | {
      type: string;
      parameters?: Record<string, unknown>;
    };

export type RulesetPayload = {
  name: string;
  target: "branch";
  enforcement: "active";
  conditions: {
    ref_name: {
      include: string[];
      exclude: string[];
    };
  };
  rules: RulesetRule[];
};

export type LiveRuleset = {
  bypass_actors?: unknown[];
  id: number;
  name: string;
  target: string;
  enforcement: string;
  conditions?: {
    ref_name?: {
      include?: string[];
      exclude?: string[];
    };
  };
  rules?: RulesetRule[];
};

export type PullSummary = {
  number: number;
  title: string;
  base: { ref: string };
  head: { ref: string };
};

export type LegacyBranchStatus = {
  exists: boolean;
  aheadBy: number | null;
  behindBy: number | null;
};

export type PlannedCall = {
  method: "PATCH" | "POST" | "PUT" | "DELETE";
  path: string;
  description: string;
  body?: Record<string, unknown>;
};

export type LocalReference = {
  file: string;
  line: number;
  text: string;
  active: boolean;
};

export type AuditReport = {
  repo: string;
  mode: "check" | "apply";
  workflows: WorkflowAuditResult;
  defaultBranch: string;
  openLegacyPulls: PullSummary[];
  localReferences: LocalReference[];
  legacyBranch: LegacyBranchStatus;
  existingRulesetId: number | null;
  desiredRuleset: RulesetPayload | null;
  gaps: string[];
  blockers: string[];
  plannedCalls: PlannedCall[];
  appliedCalls: PlannedCall[];
  exitCode: number;
};

export class GhApiError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
  ) {
    super(message);
    this.name = "GhApiError";
  }
}

export type GhApiFn = (
  path: string,
  method?: "GET" | "PATCH" | "POST" | "PUT" | "DELETE",
  body?: Record<string, unknown>,
) => Promise<unknown>;

export type ProtectDeps = {
  repoRoot?: string;
  ghApi?: GhApiFn;
  findLocalReferences?: (repoRoot: string, branch: string) => Promise<LocalReference[]>;
  log?: (line: string) => void;
};

export function usageText(): string {
  return [
    "Usage: bun run protect:develop [-- [options]]",
    "       bun --no-env-file tools/protect-develop.ts [options]",
    "",
    "Owner-only local CLI to audit and converge GitHub branch protection for develop.",
    "Defaults to read-only audit/dry-run mode and mutates GitHub only with --apply.",
    "",
    "Options:",
    "  --check                    Read-only audit mode (default; exits 0 if converged, 1 on drift)",
    "  --apply                    Apply planned GitHub changes via local gh api",
    "  --delete-legacy-branch     Delete codex/stitch-queue after verifying 0 open PRs and 0 commits ahead",
    "  --required-approvals <N>   Override required_approving_review_count (default: 0)",
    `  --repo <owner/repo>        Target repository (default: ${DEFAULT_REPO})`,
    "  -h, --help                 Show this help message",
  ].join("\n");
}

export function parseCliArgs(argv: string[]): CliOptions {
  let repo = DEFAULT_REPO;
  let apply = false;
  let deleteLegacyBranch = false;
  let requiredApprovals = 0;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--check" || arg === "--dry-run") {
      apply = false;
    } else if (arg === "--delete-legacy-branch") {
      deleteLegacyBranch = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--required-approvals") {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error("--required-approvals requires a non-negative integer");
      }
      requiredApprovals = Number.parseInt(raw, 10);
    } else if (arg.startsWith("--required-approvals=")) {
      const raw = arg.slice("--required-approvals=".length);
      if (!/^\d+$/.test(raw)) {
        throw new Error("--required-approvals requires a non-negative integer");
      }
      requiredApprovals = Number.parseInt(raw, 10);
    } else if (arg === "--repo") {
      const raw = argv[++i];
      if (!raw || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
        throw new Error("--repo requires owner/repo format");
      }
      repo = raw;
    } else if (arg.startsWith("--repo=")) {
      const raw = arg.slice("--repo=".length);
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
        throw new Error("--repo requires owner/repo format");
      }
      repo = raw;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { repo, apply, deleteLegacyBranch, requiredApprovals, help };
}

const UNRELATED_LABEL_DYNAMIC_NAME_PATTERN =
  /^\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*&&\s*github\.event\.action\s*==\s*'labeled'\s*&&\s*github\.event\.label\.name\s*!=\s*'stitch-ci'(?:\s*&&\s*github\.event\.label\.name\s*!=\s*'stitch-ci-pc')?\s*&&\s*'Ignore unrelated label'\s*\|\|\s*'([^'$]+)'\s*\}\}$/;

function resolveJobCheckName(rawName: unknown, jobId: string): string {
  if (typeof rawName !== "string" || !rawName.trim()) return jobId;
  const trimmed = rawName.trim();
  const matched = UNRELATED_LABEL_DYNAMIC_NAME_PATTERN.exec(trimmed);
  if (matched) {
    const activeName = matched[1].trim();
    if (activeName && activeName !== "Ignore unrelated label") {
      return activeName;
    }
  }
  return trimmed;
}

function isPushOnlyCondition(rawIf: unknown): boolean {
  if (typeof rawIf !== "string") return false;
  const normalized = rawIf
    .trim()
    .replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1")
    .trim();
  return /^github\.event_name\s*==\s*'push'(?:\s*&&[^|]+)?$/.test(normalized);
}

function hasPullRequestTargetBranch(onField: unknown, branch: string): boolean {
  if (!onField || typeof onField !== "object" || Array.isArray(onField)) return false;
  const pr = (onField as Record<string, unknown>).pull_request;
  if (pr === null || pr === undefined) return false;
  if (typeof pr !== "object") return false;
  const branches = (pr as Record<string, unknown>).branches;
  if (branches === undefined) return true;
  return Array.isArray(branches) && branches.includes(branch);
}

export function inspectWorkflowTexts(
  files: ReadonlyArray<{ file: string; content: string }>,
): WorkflowAuditResult {
  const jobs: WorkflowJobInfo[] = [];
  const prChecks: string[] = [];
  const pushOnlyChecks: string[] = [];
  const errors: string[] = [];

  for (const { file, content } of files) {
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(content);
    } catch (err) {
      errors.push(`${file}: invalid YAML (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`${file}: workflow root must be a YAML mapping`);
      continue;
    }

    const doc = parsed as Record<string, unknown>;
    if (!hasPullRequestTargetBranch(doc.on, TARGET_BRANCH)) {
      errors.push(`${file}: does not trigger on pull_request for branch '${TARGET_BRANCH}'`);
      continue;
    }

    const rawJobs = doc.jobs;
    if (!rawJobs || typeof rawJobs !== "object" || Array.isArray(rawJobs)) {
      errors.push(`${file}: missing jobs mapping`);
      continue;
    }

    for (const [jobId, rawJob] of Object.entries(rawJobs as Record<string, unknown>)) {
      if (!rawJob || typeof rawJob !== "object" || Array.isArray(rawJob)) continue;
      const job = rawJob as Record<string, unknown>;
      const name = resolveJobCheckName(job.name, jobId);
      const pushOnly = isPushOnlyCondition(job.if);
      jobs.push({ file, jobId, name, pushOnly });
      if (pushOnly) {
        pushOnlyChecks.push(name);
      } else {
        prChecks.push(name);
      }
    }
  }

  for (const forbidden of PUSH_ONLY_CHECKS) {
    if (prChecks.includes(forbidden)) {
      errors.push(
        `Push-only check '${forbidden}' appeared as a PR check and must never be required on pull requests`,
      );
    }
  }

  for (const expected of EXPECTED_PR_CHECKS) {
    if (!prChecks.includes(expected)) {
      errors.push(`Expected required PR check '${expected}' not found in tracked workflows`);
    }
  }

  const unexpectedPrChecks = prChecks.filter(
    (name) => !(EXPECTED_PR_CHECKS as readonly string[]).includes(name),
  );
  if (unexpectedPrChecks.length > 0) {
    errors.push(
      `Unexpected PR check(s) found in tracked workflows: ${unexpectedPrChecks.join(", ")}`,
    );
  }

  return { prChecks, pushOnlyChecks, jobs, errors };
}

export function inspectRepoWorkflows(repoRoot: string): WorkflowAuditResult {
  const loaded: Array<{ file: string; content: string }> = [];
  const missingErrors: string[] = [];

  for (const relPath of WORKFLOW_FILES) {
    const absPath = resolve(repoRoot, relPath);
    try {
      loaded.push({ file: relPath, content: readFileSync(absPath, "utf8") });
    } catch {
      missingErrors.push(`${relPath}: file not found`);
    }
  }

  const result = inspectWorkflowTexts(loaded);
  if (missingErrors.length > 0) {
    result.errors.unshift(...missingErrors);
  }
  return result;
}

export function buildRulesetPayload(
  requiredChecks: readonly string[] = EXPECTED_PR_CHECKS,
  requiredApprovals = 0,
): RulesetPayload {
  if (!Number.isSafeInteger(requiredApprovals) || requiredApprovals < 0) {
    throw new Error("requiredApprovals must be a non-negative integer");
  }

  const uniqueChecks = Array.from(new Set(requiredChecks.map((c) => c.trim()).filter(Boolean)));
  if (uniqueChecks.length === 0) {
    throw new Error("requiredChecks must not be empty");
  }

  for (const forbidden of PUSH_ONLY_CHECKS) {
    if (uniqueChecks.includes(forbidden)) {
      throw new Error(
        `Refusing to include push-only check '${forbidden}' in required_status_checks (would deadlock PRs)`,
      );
    }
  }

  return {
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
          required_approving_review_count: requiredApprovals,
          required_review_thread_resolution: false,
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: uniqueChecks.map((context) => ({ context })),
        },
      },
    ],
  };
}

export function diffRuleset(existing: LiveRuleset | null, desired: RulesetPayload): string[] {
  if (!existing) {
    return [`Missing active '${desired.name}' ruleset targeting ~DEFAULT_BRANCH`];
  }

  const gaps: string[] = [];

  if (existing.name !== desired.name) {
    gaps.push(`Ruleset name is '${existing.name}' (expected '${desired.name}')`);
  }
  if (existing.target !== desired.target) {
    gaps.push(`Ruleset target is '${existing.target}' (expected '${desired.target}')`);
  }
  if (existing.enforcement !== desired.enforcement) {
    gaps.push(
      `Ruleset enforcement is '${existing.enforcement}' (expected '${desired.enforcement}')`,
    );
  }

  const include = existing.conditions?.ref_name?.include ?? [];
  const exclude = existing.conditions?.ref_name?.exclude ?? [];
  if (!include.includes("~DEFAULT_BRANCH") || include.length !== 1) {
    gaps.push(`Ruleset ref_name.include is [${include.join(", ")}] (expected [~DEFAULT_BRANCH])`);
  }
  if (exclude.length > 0) {
    gaps.push(`Ruleset ref_name.exclude is [${exclude.join(", ")}] (expected [])`);
  }

  const rules = existing.rules ?? [];
  const hasDeletion = rules.some((r) => r.type === "deletion");
  if (!hasDeletion) {
    gaps.push("Ruleset is missing rule 'deletion'");
  }

  const hasNonFastForward = rules.some((r) => r.type === "non_fast_forward");
  if (!hasNonFastForward) {
    gaps.push("Ruleset is missing rule 'non_fast_forward'");
  }

  const desiredPrRule = desired.rules.find((r) => r.type === "pull_request") as Extract<
    RulesetRule,
    { type: "pull_request" }
  >;
  const livePrRule = rules.find((r) => r.type === "pull_request") as
    | Extract<RulesetRule, { type: "pull_request" }>
    | undefined;
  if (!livePrRule) {
    gaps.push("Ruleset is missing rule 'pull_request'");
  } else {
    const liveCount = livePrRule.parameters?.required_approving_review_count;
    const desiredCount = desiredPrRule.parameters.required_approving_review_count;
    if (liveCount !== desiredCount) {
      gaps.push(
        `Ruleset pull_request.required_approving_review_count is ${String(liveCount)} (expected ${desiredCount})`,
      );
    }
  }

  const desiredChecksRule = desired.rules.find(
    (r) => r.type === "required_status_checks",
  ) as Extract<RulesetRule, { type: "required_status_checks" }>;
  const liveChecksRule = rules.find((r) => r.type === "required_status_checks") as
    | Extract<RulesetRule, { type: "required_status_checks" }>
    | undefined;

  if (!liveChecksRule) {
    gaps.push("Ruleset is missing rule 'required_status_checks'");
  } else {
    if (liveChecksRule.parameters?.strict_required_status_checks_policy !== true) {
      gaps.push(
        `Ruleset strict_required_status_checks_policy is ${String(
          liveChecksRule.parameters?.strict_required_status_checks_policy,
        )} (expected true)`,
      );
    }
    const liveContexts = (liveChecksRule.parameters?.required_status_checks ?? []).map(
      (c) => c.context,
    );
    const desiredContexts = desiredChecksRule.parameters.required_status_checks.map(
      (c) => c.context,
    );

    for (const forbidden of PUSH_ONLY_CHECKS) {
      if (liveContexts.includes(forbidden)) {
        gaps.push(`Ruleset includes push-only check '${forbidden}' which deadlocks pull requests`);
      }
    }
    for (const ctx of desiredContexts) {
      if (!liveContexts.includes(ctx)) {
        gaps.push(`Ruleset is missing required status check '${ctx}'`);
      }
    }
    for (const ctx of liveContexts) {
      if (
        !desiredContexts.includes(ctx) &&
        !(PUSH_ONLY_CHECKS as readonly string[]).includes(ctx)
      ) {
        gaps.push(`Ruleset has unexpected required status check '${ctx}'`);
      }
    }
  }

  return gaps;
}

type SubprocessOptions = {
  cwd?: string;
  stdin?: Blob | "ignore";
};

type SubprocessResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

async function runSubprocess(
  cmd: string[],
  options: SubprocessOptions = {},
): Promise<SubprocessResult> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    stdin: options.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
}

export function createGhApi(repo: string): GhApiFn {
  return async (path, method = "GET", body) => {
    const fullPath = path ? `repos/${repo}/${path}` : `repos/${repo}`;
    const args = ["gh", "api", "--method", method, fullPath];
    if (body) args.push("--input", "-");

    const { stdout, stderr, exitCode } = await runSubprocess(args, {
      stdin: body ? new Blob([JSON.stringify(body)]) : "ignore",
    });

    if (exitCode !== 0) {
      const statusMatch = stderr.match(/HTTP\s+(\d{3})/);
      const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : null;
      throw new GhApiError(
        `${method} ${fullPath} failed (${stderr.trim() || `exit ${exitCode}`})`,
        status,
      );
    }

    return stdout.trim() ? JSON.parse(stdout) : null;
  };
}

export async function findLocalBranchReferences(
  repoRoot: string,
  branch: string = LEGACY_BRANCH,
): Promise<LocalReference[]> {
  const { stdout, stderr, exitCode } = await runSubprocess(["git", "grep", "-n", "--", branch], {
    cwd: repoRoot,
  });

  if (exitCode === 1) return [];
  if (exitCode !== 0) {
    throw new Error(`git grep failed: ${stderr.trim() || `exit ${exitCode}`}`);
  }

  const refs: LocalReference[] = [];
  for (const rawLine of stdout.split("\n")) {
    if (!rawLine) continue;
    const firstColon = rawLine.indexOf(":");
    const secondColon = rawLine.indexOf(":", firstColon + 1);
    if (firstColon === -1 || secondColon === -1) continue;
    const file = rawLine.slice(0, firstColon);
    const line = Number.parseInt(rawLine.slice(firstColon + 1, secondColon), 10);
    const text = rawLine.slice(secondColon + 1);
    refs.push({
      file,
      line,
      text,
      active: !IGNORED_LOCAL_REF_FILES.has(file),
    });
  }
  return refs;
}

async function listOpenPulls(ghApi: GhApiFn): Promise<PullSummary[]> {
  const pulls: PullSummary[] = [];
  for (let page = 1; page <= 20; page++) {
    const batch = (await ghApi(`pulls?state=open&per_page=100&page=${page}`)) as PullSummary[];
    if (!Array.isArray(batch) || batch.length === 0) break;
    pulls.push(...batch);
    if (batch.length < 100) break;
  }
  return pulls;
}

async function inspectLegacyBranch(ghApi: GhApiFn): Promise<LegacyBranchStatus> {
  const encodedLegacy = LEGACY_BRANCH.split("/").map(encodeURIComponent).join("/");
  try {
    const cmp = (await ghApi(`compare/${TARGET_BRANCH}...${encodedLegacy}`)) as {
      ahead_by?: number;
      behind_by?: number;
    };
    return {
      exists: true,
      aheadBy: typeof cmp?.ahead_by === "number" ? cmp.ahead_by : null,
      behindBy: typeof cmp?.behind_by === "number" ? cmp.behind_by : null,
    };
  } catch (err) {
    if (err instanceof GhApiError && err.status === 404) {
      return { exists: false, aheadBy: null, behindBy: null };
    }
    throw err;
  }
}

async function findTargetRuleset(ghApi: GhApiFn): Promise<LiveRuleset | null> {
  const list = (await ghApi("rulesets?includes_parents=false")) as LiveRuleset[];
  if (!Array.isArray(list) || list.length === 0) return null;

  const branchRulesets = list.filter((r) => r.target === "branch");
  const detailed: LiveRuleset[] = [];
  for (const item of branchRulesets) {
    const full = (await ghApi(`rulesets/${item.id}`)) as LiveRuleset;
    detailed.push(full);
  }

  const byName = detailed.find((r) => r.name === RULESET_NAME);
  if (byName) return byName;

  const byDefaultTarget = detailed.find((r) =>
    (r.conditions?.ref_name?.include ?? []).includes("~DEFAULT_BRANCH"),
  );
  return byDefaultTarget ?? null;
}

export async function runProtectDevelop(
  options: CliOptions,
  deps: ProtectDeps = {},
): Promise<AuditReport> {
  const repoRoot = deps.repoRoot ?? resolve(import.meta.dir, "..");
  const ghApi = deps.ghApi ?? createGhApi(options.repo);
  const findRefs = deps.findLocalReferences ?? findLocalBranchReferences;
  const log = deps.log ?? ((line: string) => console.log(line));

  const workflows = inspectRepoWorkflows(repoRoot);
  const gaps: string[] = [];
  const blockers: string[] = [];
  const plannedCalls: PlannedCall[] = [];
  const appliedCalls: PlannedCall[] = [];

  if (workflows.errors.length > 0) {
    blockers.push(...workflows.errors);
  }

  const desiredRuleset =
    workflows.errors.length === 0
      ? buildRulesetPayload(workflows.prChecks, options.requiredApprovals)
      : null;

  const repoInfo = (await ghApi("")) as { default_branch?: string };
  const defaultBranch = String(repoInfo?.default_branch ?? "");

  const openPulls = await listOpenPulls(ghApi);
  const openLegacyPulls = openPulls.filter(
    (pr) => pr.base?.ref === LEGACY_BRANCH || pr.head?.ref === LEGACY_BRANCH,
  );

  const localReferences = await findRefs(repoRoot, LEGACY_BRANCH);
  const activeLocalRefs = localReferences.filter((r) => r.active);

  const existingRuleset = await findTargetRuleset(ghApi);
  const legacyBranch = await inspectLegacyBranch(ghApi);

  if (defaultBranch !== TARGET_BRANCH) {
    gaps.push(`default_branch is '${defaultBranch}' (expected '${TARGET_BRANCH}')`);
    plannedCalls.push({
      method: "PATCH",
      path: "",
      description: `Set default_branch to '${TARGET_BRANCH}'`,
      body: { default_branch: TARGET_BRANCH },
    });
  }

  if (openLegacyPulls.length > 0) {
    gaps.push(
      `${openLegacyPulls.length} open pull request(s) still reference '${LEGACY_BRANCH}': ${openLegacyPulls
        .map((p) => `#${p.number}`)
        .join(", ")}`,
    );
  }

  if (activeLocalRefs.length > 0) {
    gaps.push(
      `${activeLocalRefs.length} active local reference(s) to '${LEGACY_BRANCH}': ${activeLocalRefs
        .map((r) => `${r.file}:${r.line}`)
        .join(", ")}`,
    );
  }

  if (desiredRuleset) {
    const rulesetGaps = diffRuleset(existingRuleset, desiredRuleset);
    gaps.push(...rulesetGaps);
    if (rulesetGaps.length > 0) {
      if (existingRuleset) {
        // PUT replaces the whole ruleset. Only add missing rules automatically.
        if (
          existingRuleset.target !== desiredRuleset.target ||
          !isDeepStrictEqual(existingRuleset.conditions, desiredRuleset.conditions) ||
          existingRuleset.bypass_actors?.length ||
          !existingRuleset.rules ||
          existingRuleset.rules.some(
            (live) => !desiredRuleset.rules.some((rule) => isDeepStrictEqual(rule, live)),
          )
        ) {
          blockers.push(
            "Updating this ruleset could replace existing protections. Reconcile the live ruleset manually before applying changes.",
          );
        } else
          plannedCalls.push({
            method: "PUT",
            path: `rulesets/${existingRuleset.id}`,
            description: `Update ruleset '${RULESET_NAME}' (id=${existingRuleset.id})`,
            body: desiredRuleset as unknown as Record<string, unknown>,
          });
      } else {
        plannedCalls.push({
          method: "POST",
          path: "rulesets",
          description: `Create active ruleset '${RULESET_NAME}' targeting ~DEFAULT_BRANCH`,
          body: desiredRuleset as unknown as Record<string, unknown>,
        });
      }
    }
  }

  if (options.deleteLegacyBranch) {
    if (!legacyBranch.exists) {
      // Already deleted; nothing to do.
    } else {
      const deleteBlockers: string[] = [];
      if (openLegacyPulls.length > 0) {
        deleteBlockers.push(
          `Cannot delete '${LEGACY_BRANCH}': ${openLegacyPulls.length} open PR(s) still reference it`,
        );
      }
      if (legacyBranch.aheadBy === null || legacyBranch.aheadBy > 0) {
        deleteBlockers.push(
          `Cannot delete '${LEGACY_BRANCH}': branch has ${
            legacyBranch.aheadBy === null ? "unknown" : legacyBranch.aheadBy
          } commit(s) ahead of '${TARGET_BRANCH}'`,
        );
      }
      if (activeLocalRefs.length > 0) {
        deleteBlockers.push(
          `Cannot delete '${LEGACY_BRANCH}': active local references remain (${activeLocalRefs
            .map((r) => `${r.file}:${r.line}`)
            .join(", ")})`,
        );
      }

      if (deleteBlockers.length > 0) {
        blockers.push(...deleteBlockers);
      } else {
        gaps.push(`Legacy branch '${LEGACY_BRANCH}' still exists and is eligible for deletion`);
        plannedCalls.push({
          method: "DELETE",
          path: `git/refs/heads/${LEGACY_BRANCH}`,
          description: `Delete legacy branch '${LEGACY_BRANCH}' (0 open PRs, 0 commits ahead of ${TARGET_BRANCH})`,
        });
      }
    }
  }

  // Emit audit summary
  const mode = options.apply ? "apply" : "check";
  log(`Repository: ${options.repo} (mode: ${mode})`);
  log(`Workflows verified PR checks: ${workflows.prChecks.join(", ") || "(none)"}`);
  log(`Workflows excluded push-only checks: ${workflows.pushOnlyChecks.join(", ") || "(none)"}`);
  log(`Live default_branch: ${defaultBranch}`);
  log(`Open PRs referencing ${LEGACY_BRANCH}: ${openLegacyPulls.length}`);
  log(
    `Local references to ${LEGACY_BRANCH}: ${activeLocalRefs.length} active (${localReferences.length} total including governance docs/tools)`,
  );
  log(
    `Legacy branch ${LEGACY_BRANCH}: ${
      legacyBranch.exists
        ? `present (ahead=${legacyBranch.aheadBy ?? "?"}, behind=${legacyBranch.behindBy ?? "?"})`
        : "absent"
    }`,
  );
  log(
    `Existing '${RULESET_NAME}' ruleset: ${
      existingRuleset ? `id=${existingRuleset.id} (${existingRuleset.enforcement})` : "none"
    }`,
  );

  if (blockers.length > 0) {
    log("");
    log("Blockers:");
    for (const blocker of blockers) {
      log(`  - ${blocker}`);
    }
  }

  if (gaps.length > 0) {
    log("");
    log("Gaps detected:");
    for (const gap of gaps) {
      log(`  - ${gap}`);
    }
  }

  if (plannedCalls.length > 0) {
    log("");
    log(options.apply ? "Applying GitHub API changes:" : "Planned GitHub API calls (dry-run):");
    for (const call of plannedCalls) {
      const target = call.path ? `repos/${options.repo}/${call.path}` : `repos/${options.repo}`;
      log(`  - ${call.method} ${target}: ${call.description}`);
    }
  }

  const buildReport = (exitCode: number): AuditReport => ({
    repo: options.repo,
    mode,
    workflows,
    defaultBranch,
    openLegacyPulls,
    localReferences,
    legacyBranch,
    existingRulesetId: existingRuleset?.id ?? null,
    desiredRuleset,
    gaps,
    blockers,
    plannedCalls,
    appliedCalls,
    exitCode,
  });

  if (options.apply) {
    if (blockers.length > 0) {
      log("");
      log("Aborted --apply due to blockers above. No mutations were sent.");
      return buildReport(1);
    }

    for (const call of plannedCalls) {
      await ghApi(call.path, call.method, call.body);
      appliedCalls.push(call);
    }

    log("");
    log(
      appliedCalls.length > 0
        ? `Applied ${appliedCalls.length} change(s) successfully.`
        : "Already converged. No changes needed.",
    );

    return buildReport(0);
  }

  // Dry-run / check mode
  const exitCode = blockers.length === 0 && gaps.length === 0 ? 0 : 1;
  log("");
  log(
    exitCode === 0
      ? "PASS: Live GitHub governance settings match tracked workflows."
      : "DRIFT: Re-run with --apply (using local gh credentials) to converge settings.",
  );

  return buildReport(exitCode);
}

if (import.meta.main) {
  try {
    const options = parseCliArgs(Bun.argv.slice(2));
    if (options.help) {
      console.log(usageText());
      process.exitCode = 0;
    } else {
      const report = await runProtectDevelop(options);
      process.exitCode = report.exitCode;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
