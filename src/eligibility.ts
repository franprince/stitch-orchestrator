import {
  maxAutoMergeLines,
  maxBatchLines,
  maxSourceFiles,
} from "./batch-limits";
import type { Repo } from "./queue";
import { backendPath } from "./review-model";

export const maxCandidateFiles = maxSourceFiles;
export const maxNonBackendLines = maxAutoMergeLines;

export type EligibilityReason =
  | "too-many-files"
  | "too-many-lines"
  | "too-many-non-backend-lines"
  | "renamed-files"
  | "restricted-paths";

export type WaitReason =
  | "integrating"
  | "solo-wait"
  | "file-overlap"
  | "batch-capacity"
  | "reserved"
  | "incomplete-files";

export type EligibilitySource = "preliminary" | "worker";

export type EligibilityStatus =
  | {
      status: "excluded";
      reasons: EligibilityReason[];
      files?: number;
      lines?: number;
      restricted?: number;
      renamed?: number;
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

export type EligibilityFile = {
  path: string;
  renamed?: boolean;
  reviewedEdit?: boolean;
};

export type EligibilityInput = {
  repo: Repo;
  fileCount: number;
  lines: number;
  files?: EligibilityFile[];
  complete?: boolean;
  source: EligibilitySource;
};

// Exact paths whose names overlap protected prefixes. Keep the repository
// and path together so neither a new sibling nor a different app inherits it.
const pathExceptions = new Map([
  [
    "nihongo-renshuu",
    [
      "src/components/game/session-progress.tsx",
      "src/components/game/session-summary-card.tsx",
    ],
  ],
  [
    "spoty-stats",
    [
      "src/components/explore/Sessions.tsx",
      "src/components/explore/sessions.css",
      // Groups listening events by time gap. Backend review still applies.
      "src/server/explore/sessions.ts",
      "src/components/archive/ScheduledBackups.tsx",
      "tests/visual/capture.py",
      "tests/server/backups.test.ts",
      "tests/server/fixtures/database.ts",
    ],
  ],
  [
    "asaichi-coffee",
    [
      "apps/frontend/src/features/operations/AdminPage.test.tsx",
      "apps/frontend/src/features/operations/AdminPage.lazy.test.tsx",
      "apps/frontend/src/__tests__/CheckoutPerformance.test.tsx",
    ],
  ],
]);

export function reviewable(path: string, repo?: Repo) {
  if (repo && pathExceptions.get(repo)?.includes(path)) return true;
  if (
    repo === "asaichi-coffee" &&
    /^specs\/(?:INDEX|\d{4}-\d{2}-\d{2}-[a-z0-9-]+\/spec)\.md$/.test(path)
  )
    return true;
  if (backendPath(path) && !repo) return false;
  if (
    /database|backup|restore/i.test(path) &&
    !/^src\/server\/(database|importer\/backup)\.ts$/.test(path)
  )
    return false;
  if (
    (/^(extension|helper)\//.test(path) || /\.(py|html)$/.test(path)) &&
    repo !== "brave-video-downloader"
  )
    return false;
  return (
    /^(src|server|backend|api|app|apps|packages|tests?|e2e|docs|components|lib|extension|helper)\/[\w./()@\[\]-]+\.(tsx?|jsx?|css|md|json|py|html)$/.test(
      path,
    ) &&
    !/(^|\/)(auth|oauth|login|sessions?|billing|payments?|checkout|admin|migrations?|security|infra|scripts|deploy|package\.json|.*\.config\.|\.\.)|secret|credential|webhook|middleware|manifest\.json|docker|password|private[-_]?key|token|permissions?|\.env/i.test(
      path,
    )
  );
}

export function allowed(path: string, repo?: Repo) {
  if (repo && pathExceptions.get(repo)?.includes(path)) return true;
  return reviewable(path, repo) && !/database|backup|restore/i.test(path);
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
      if (!file.reviewedEdit && !reviewable(file.path, repo)) restricted++;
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

  if (!validCount || !validLines || !complete || !files?.length || files.length !== fileCount || new Set(files.map(f => f.path)).size !== fileCount) {
    return { status: "waiting", reason: "incomplete-files", source };
  }

  return { status: "eligible", source };
}
