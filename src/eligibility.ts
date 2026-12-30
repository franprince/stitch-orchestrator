import { maxBatchLines, maxSourceFiles } from "./batch-limits";
import {
  type scopeBackoff,
  type scopeError,
  type scopeManual,
  scopeModel,
  type scopePending,
  scopeReason,
  type scopeUnavailable,
} from "./review/contract";

const maxCandidateFiles = maxSourceFiles;

type EligibilityReason =
  | "too-many-files"
  | "too-many-lines"
  | "renamed-files"
  | "restricted-paths"
  | typeof scopeManual
  | typeof scopeError;

type WaitReason =
  | "integrating"
  | "solo-wait"
  | "file-overlap"
  | "batch-capacity"
  | "reserved"
  | "scope-repair"
  | "incomplete-files"
  | typeof scopePending
  | typeof scopeBackoff
  | typeof scopeUnavailable;

type EligibilitySource = "preliminary" | "worker";

export type EligibilityStatus =
  | {
      status: "excluded";
      reasons: EligibilityReason[];
      files?: number;
      lines?: number;
      restricted?: number;
      renamed?: number;
      [scopeReason]?: string;
      [scopeModel]?: string;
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
  fileCount: number;
  lines: number;
  files?: EligibilityFile[];
  complete?: boolean;
  source: EligibilitySource;
};

// This is a boundary for credentials, execution authority and path integrity.
// Business risk is assessed from the patch. No project or extension allowlist.
export function reviewable(path: string) {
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

// Reject obvious credential material before even a read-only model request.
// Include deletions and context, which can expose secrets just like additions.
export function sensitivePatch(text: string) {
  return /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA)[a-zA-Z0-9_-]{16,}|\b(?:password|access[_-]?token|api[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["'][^"'\n]{8,}["']|\bBearer\s+[a-zA-Z0-9_.-]{20,}/i.test(
    text,
  );
}

// An example file is still protected. The only exception is a small addition
// of documentation for numeric limits, with no change to any active setting.
export function examplePath(path: string) {
  return (
    /(^|\/)\.env\.example$/.test(path) && reviewable(path.replace(/\.env\.example$/, "example.txt"))
  );
}

const numericSetting =
  /^[A-Z][A-Z0-9_]{0,48}_(CONCURRENCY|LIMIT|TIMEOUT_MS|TTL_MS|MAX_BYTES|SIZE)=(\d{1,9})$/;

// Expose the position and kind of every verified change, without ever sending
// hunk headings, unchanged settings, free-form comments or variable names.
export function redactedExamplePatch(patch: string) {
  return patch
    .split("\n")
    .map((line, index) => {
      if (!index) return /^@@ -\d+,\d+ \+\d+,\d+ @@/.exec(line)?.[0];
      if (line.startsWith(" ")) return " …";
      const setting = numericSetting.exec(line.slice(3));
      return setting ? "+# …_" + setting[1] + "=" + setting[2] : "+# …";
    })
    .join("\n");
}

export function numericExample(file: {
  filename: string;
  status?: string;
  sha?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  previous_filename?: unknown;
}) {
  if (
    !examplePath(file.filename) ||
    file.status !== "modified" ||
    file.previous_filename ||
    !file.sha ||
    !/^[a-f0-9]{40}$/.test(file.sha) ||
    !file.patch ||
    file.deletions !== 0 ||
    sensitivePatch(file.patch)
  )
    return false;
  const lines = file.patch.split("\n");
  const header = /^@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(lines.shift() ?? "");
  if (!header || lines.length !== Number(header[2])) return false;
  let settings = 0;
  let added = 0;
  for (const line of lines) {
    if (line.startsWith(" ")) continue;
    if (
      !line.startsWith("+# ") ||
      ++added > 10 ||
      /password|token|secret|credential|api[_ -]?key|private[_ -]?key/i.test(line)
    )
      return false;
    const comment = line.slice(3);
    if (numericSetting.test(comment)) settings++;
    else if (!/^[\p{L}\p{N} .,()–-]{1,160}$/u.test(comment)) return false;
  }
  return settings > 0 && added === file.additions && lines.length - added === Number(header[1]);
}

export function evaluateEligibility(input: EligibilityInput): EligibilityStatus {
  const { fileCount, lines, files, complete = false, source } = input;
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
      if (!reviewable(file.path)) restricted++;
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
