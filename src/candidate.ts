import { filePageSize, maxAutoMergeLines, maxBatchLines, maxSourceFiles } from "./batch-limits";
import type { PreviousPC } from "./ci";
import {
  type EligibilityStatus,
  evaluateEligibility,
  examplePath,
  numericExample,
  reviewable,
} from "./eligibility";
import type { API } from "./github";
import { isCandidatePull, type Repo, targets, validPullIdentity } from "./queue";
import { inspectionOnly, type ReviewInput } from "./review/review-model";
import { type classifyPR, rejectionLabel } from "./review/review-report";
import type { Batch } from "./worker";

export { reviewable };

export type Item = ReviewInput & {
  pr: number;
  head_sha: string;
  branch?: string;
  exampleBlobs?: Record<string, string>;
  // In a mixed batch, each queued PR has its own claim and CI history.
  queuedReview?: { manual: boolean; parent?: string; previousPC?: PreviousPC };
  classification?: ReturnType<typeof classifyPR>;
};
export function includesRevision(b: Batch, pr: number, sha: string) {
  return (
    (b.direct !== undefined && b.pr === pr && b.head === sha) ||
    b.items.some((i) => i.pr === pr && i.head_sha === sha)
  );
}
export function eligible(p: any, r: Repo, sha: string) {
  return (
    p.state === "open" &&
    !p.draft &&
    isCandidatePull(p, r, targets[r] ?? "develop") &&
    p.head.sha === sha
  );
}
export function writablePR(
  p: any,
  r: Repo,
  num: number,
  sha: string,
  options?: { strictMerged?: boolean },
) {
  const strictMerged = options?.strictMerged ?? true;
  return (
    p.number === num &&
    eligible(p, r, sha) &&
    (strictMerged ? p.merged === false : !p.merged) &&
    !p.auto_merge &&
    !p.labels.some(rejectionLabel)
  );
}

type Exclusion = { status: "sensitive" | "waiting"; reason: string; templateOnly?: boolean };
export type SourceScope =
  Exclusion | { status: "ok"; reason?: never } | { status: "inspection"; reason: string };

function sizeLimit(count: number, lines: number): Exclusion | undefined {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(lines) || lines < 0)
    return { status: "waiting", reason: "Faltan datos del cambio en GitHub." };
  if (count > maxSourceFiles)
    return {
      status: "waiting",
      reason: `Cambia ${count} archivos. El máximo por PR es ${maxSourceFiles}.`,
    };
  if (lines > maxBatchLines)
    return {
      status: "waiting",
      reason: `Cambia ${lines} líneas. El máximo por lote es ${maxBatchLines}.`,
    };
}

// Describe the restriction without putting repository paths in metrics.
function protectedReason(path: string) {
  if (/^(scripts|\.github)\//.test(path)) return "Modifica scripts o flujos de trabajo protegidos.";
  return "El cambio afecta credenciales, configuración protegida o una ruta no válida.";
}

type ChangedFile = {
  filename: string;
  previous_filename?: string | boolean;
  status?: string;
  sha?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
};

// Both the REST planner and GraphQL dashboard evaluate this same file list.
export function sourceScope(count: number, lines: number, files: ChangedFile[]): SourceScope {
  const limit = sizeLimit(count, lines);
  if (limit) return limit;
  if (
    !Array.isArray(files) ||
    files.length !== count ||
    new Set(files.map((f) => f?.filename)).size !== count
  )
    return {
      status: "waiting",
      reason: "El listado de archivos de GitHub está incompleto.",
    };
  for (const file of files) {
    if (typeof file?.filename !== "string" || !file.filename)
      return {
        status: "sensitive",
        reason: "GitHub no informó el nombre de un archivo.",
      };
    if (file.previous_filename)
      return {
        status: "sensitive",
        reason: "Incluye un archivo renombrado. Separá el cambio de nombre.",
      };
    if (reviewable(file.filename) || numericExample(file)) continue;
    // GraphQL lacks the patch. Only a later inspection of this same revision
    // can clear a preliminary template warning, never another protected path.
    const templateOnly =
      examplePath(file.filename) &&
      files.every(
        (f) =>
          typeof f?.filename === "string" &&
          !f.previous_filename &&
          (reviewable(f.filename) ||
            (examplePath(f.filename) && f.status === "modified" && f.patch === undefined)),
      ) &&
      !inspectionOnly({ paths: files.map((f) => f.filename), lines });
    return {
      status: "sensitive",
      reason: protectedReason(file.filename),
      ...(templateOnly && { templateOnly: true }),
    };
  }
  const paths = files.map((f) => f.filename);
  if (inspectionOnly({ paths, lines }))
    return {
      status: "inspection",
      reason: `Cambia ${lines} líneas con backend. Supera el límite de ${maxAutoMergeLines}. Revisión individual e inspección antes del merge.`,
    };
  return { status: "ok" };
}

type Inspection =
  | { item: Item & { lines: number }; pull: Awaited<ReturnType<API>>; eligibility?: never }
  | {
      item?: never;
      pull?: never;
      status: "sensitive" | "waiting" | "skipped";
      reason: string;
      eligibility?: EligibilityStatus;
    };
export type PullCache = Map<string, Awaited<ReturnType<API>>>;

export function pullCacheKey(repo: Repo, pr: number, sha: string) {
  return `${repo}:${pr}:${sha}`;
}

type InspectSourceOptions = {
  pullCache?: PullCache;
  signal?: AbortSignal;
};

// New work and recovered work must pass the same scope and size checks.
// Recovery reads the latest revision instead of trusting the old job record.
export async function inspectSource(
  api: API,
  r: Repo,
  pr: number,
  expected?: string,
  options?: InspectSourceOptions,
): Promise<Inspection> {
  const signal = options?.signal;
  const pullCache = options?.pullCache;
  if (signal?.aborted) {
    return { status: "waiting", reason: "El PR no está listo para develop." };
  }
  const cached = expected ? pullCache?.get(pullCacheKey(r, pr, expected)) : undefined;
  const p = cached ?? (await api("pulls/" + pr));
  if (signal?.aborted) {
    return { status: "waiting", reason: "El PR no está listo para develop." };
  }
  const sha = p.head?.sha;
  if (!validPullIdentity(p) || p.number !== pr || !eligible(p, r, expected ?? sha))
    return {
      status: p.state === "closed" ? "skipped" : "waiting",
      reason: "El PR no está listo para develop.",
    };
  pullCache?.set(pullCacheKey(r, pr, sha), p);
  const lines = p.additions + p.deletions;
  const limit = sizeLimit(p.changed_files, lines);
  if (limit)
    return {
      ...limit,
      eligibility: evaluateEligibility({
        fileCount: p.changed_files,
        lines,
        complete: false,
        source: "worker",
      }),
    };
  const path = "pulls/" + pr + "/files?per_page=" + filePageSize;
  const files: ChangedFile[] = [];
  for (let start = 0; start < p.changed_files; start += filePageSize) {
    if (signal?.aborted) {
      return { status: "waiting", reason: "El PR no está listo para develop." };
    }
    const page = await api(start ? path + "&page=" + (start / filePageSize + 1) : path);
    if (!Array.isArray(page) || page.length !== Math.min(filePageSize, p.changed_files - start))
      return {
        status: "waiting",
        reason: "El listado de archivos de GitHub está incompleto.",
        eligibility: {
          status: "waiting",
          reason: "incomplete-files",
          source: "worker",
        },
      };
    files.push(...page);
  }
  let pull = p;
  if (p.changed_files > filePageSize) {
    if (signal?.aborted) {
      return { status: "waiting", reason: "El PR no está listo para develop." };
    }
    const current = await api("pulls/" + pr);
    if (
      !eligible(current, r, sha) ||
      current.base.sha !== p.base.sha ||
      current.head.ref !== p.head.ref ||
      current.changed_files !== p.changed_files
    )
      return {
        status: "waiting",
        reason: "El PR cambió mientras se consultaban los archivos.",
      };
    pull = current;
    pullCache?.set(pullCacheKey(r, pr, sha), pull);
  }

  const scope = sourceScope(p.changed_files, lines, files);
  if (scope.status === "waiting" || scope.status === "sensitive") {
    const validFiles =
      Array.isArray(files) &&
      files.length === p.changed_files &&
      new Set(files.map((f) => f?.filename)).size === p.changed_files &&
      files.every((f) => typeof f?.filename === "string" && f.filename);
    return {
      ...scope,
      eligibility: validFiles
        ? evaluateEligibility({
            fileCount: p.changed_files,
            lines,
            files: files.map((f) => ({
              path: f.filename,
              renamed: Boolean(f.previous_filename),
            })),
            complete: true,
            source: "worker",
          })
        : {
            status: "waiting",
            reason: "incomplete-files",
            source: "worker",
          },
    };
  }
  const paths: string[] = files.map((f) => f.filename);
  const examples = files.filter(numericExample);
  return {
    item: {
      pr,
      head_sha: sha,
      branch: p.head.ref,
      paths,
      ...(examples.length && {
        exampleBlobs: Object.fromEntries(examples.map((f) => [f.filename, f.sha!])),
      }),
      lines,
      conflict: p.mergeable === false || p.mergeable_state === "dirty",
      incomplete: files.some((f) => typeof f.patch !== "string" || f.status === "removed"),
    },
    pull,
  };
}

export { changesRequested } from "./github";
