import { maxBatchLines, maxSourceFiles } from "./batch-limits";
import type { Repo } from "./queue";

const maxCandidateFiles = maxSourceFiles;

type EligibilityReason =
  | "too-many-files"
  | "too-many-lines"
  | "too-many-non-backend-lines"
  | "renamed-files"
  | "restricted-paths"
  | "astra-manual"
  | "astra-error";

type WaitReason =
  | "integrating"
  | "solo-wait"
  | "file-overlap"
  | "batch-capacity"
  | "reserved"
  | "incomplete-files"
  | "astra-pending"
  | "astra-unavailable";

type EligibilitySource = "preliminary" | "worker";

export type EligibilityStatus =
  | {
      status: "excluded";
      reasons: EligibilityReason[];
      files?: number;
      lines?: number;
      restricted?: number;
      renamed?: number;
      astraReason?: string;
      source: EligibilitySource;
    }
  | {
      status: "waiting";
      reason: WaitReason;
      until?: number;
      source: EligibilitySource;
    }
  | {
      status: "eligible";
      source: EligibilitySource;
    };

type EligibilityFile = {
  path: string;
  renamed?: boolean;
};

type EligibilityInput = {
  repo: Repo;
  fileCount: number;
  lines: number;
  files?: EligibilityFile[];
  complete?: boolean;
  source: EligibilitySource;
};

// This is a boundary for credentials, execution authority and path integrity.
// Business risk is assessed from the patch. No project or extension allowlist.
export function reviewable(path: string, _repo?: Repo) {
  if (!path || path.includes("\\") || /[\p{Cc}\p{Cf}]/u.test(path)) return false;
  const parts = path.split("/");
  if (
    parts.some(
      (p) =>
        !p ||
        p === "." ||
        p === ".." ||
        /^(?:\.git|\.github|\.githooks|\.ssh|\.aws|\.circleci|\.buildkite|\.gitlab|\.husky|infra|deploy|deployment|scripts)$/i.test(
          p,
        ),
    )
  )
    return false;
  const name = parts.at(-1)!;
  return (
    !/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.gitmodules|\.gitattributes|\.gitlab-ci\.yml|Dockerfile(?:\..*)?|(?:docker-)?compose(?:\..*)?\.ya?ml|package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|manifest\.json|.*\.config\.[cm]?[jt]s|id_(?:rsa|ed25519)|.*\.(?:pem|p12|pfx|key))$/i.test(
      name,
    ) && !/(?:^|[./_-])(?:credentials?|secrets?|private[-_]?key)(?:[./_-]|$)/i.test(path)
  );
}
export const allowed = reviewable;

// Reject obvious credential material before even a read-only model request.
// Include deletions and context, which can expose secrets just like additions.
export function sensitivePatch(text: string) {
  return /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA)[a-zA-Z0-9_-]{16,}|\b(?:password|access[_-]?token|api[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["'][^"'\n]{8,}["']|\bBearer\s+[a-zA-Z0-9_.-]{20,}/i.test(
    text,
  );
}

export function evaluateEligibility(input: EligibilityInput): EligibilityStatus {
  const { repo, fileCount, lines, files, complete = false, source } = input;
  const reasons: EligibilityReason[] = [];
  const validCount = Number.isSafeInteger(fileCount) && fileCount >= 1;
  const validLines = Number.isSafeInteger(lines) && lines >= 0;

  if (Number.isSafeInteger(fileCount) && fileCount > maxCandidateFiles) {
    reasons.push("too-many-files");
  }
  if (Number.isSafeInteger(lines) && lines > maxBatchLines) {
    reasons.push("too-many-lines");
  }

  let restricted = 0;
  let renamed = 0;

  if (files?.length) {
    for (const file of files) {
      if (!reviewable(file.path, repo)) restricted++;
      if (file.renamed) renamed++;
    }
    if (restricted > 0) reasons.push("restricted-paths");
    if (renamed > 0) reasons.push("renamed-files");
  }

  if (reasons.length) {
    const result: Extract<EligibilityStatus, { status: "excluded" }> = {
      status: "excluded",
      reasons,
      source,
    };
    if (Number.isSafeInteger(fileCount) && fileCount >= 0) result.files = fileCount;
    if (validLines) result.lines = lines;
    if (restricted > 0) result.restricted = restricted;
    if (renamed > 0) result.renamed = renamed;
    return result;
  }

  if (
    !validCount ||
    !validLines ||
    !complete ||
    !files?.length ||
    files.length !== fileCount ||
    new Set(files.map((f) => f.path)).size !== fileCount
  ) {
    return { status: "waiting", reason: "incomplete-files", source };
  }

  return { status: "eligible", source };
}
