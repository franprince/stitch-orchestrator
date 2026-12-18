import type { API } from "./github";
import { maxBatchLines } from "./batch-limits";
import {
  allowed,
  evaluateEligibility,
  maxCandidateFiles,
  reviewable,
  type EligibilityStatus,
} from "./eligibility";
import { fullName as name, type Repo } from "./queue";
import type { ReviewInput } from "./review-model";
import type { classifyPR } from "./review-report";

export { allowed, reviewable };

export type Item = ReviewInput & {
  pr: number;
  head_sha: string;
  classification?: ReturnType<typeof classifyPR>;
};
export function eligible(p: any, r: Repo, sha: string) {
  return (
    p.state === "open" &&
    !p.draft &&
    p.base.ref === "develop" &&
    p.head.repo?.full_name === name(r) &&
    p.head.ref.startsWith("stitch/") &&
    p.head.sha === sha
  );
}

type Inspection =
  | { item: Item & { lines: number }; eligibility?: never }
  | {
      item?: never;
      status: "sensitive" | "waiting" | "skipped";
      reason: string;
      eligibility?: EligibilityStatus;
    };
// New work and recovered work must pass the same scope and size checks.
// Recovery reads the latest revision instead of trusting the old job record.
export async function inspectSource(
  api: API,
  r: Repo,
  pr: number,
  expected?: string,
): Promise<Inspection> {
  const p = await api("pulls/" + pr);
  const sha = p.head?.sha;
  if (
    p.number !== pr ||
    !sha?.match(/^[a-f0-9]{40}$/) ||
    !eligible(p, r, expected ?? sha)
  )
    return {
      status: p.state === "closed" ? "skipped" : "waiting",
      reason: "El PR no está listo para develop.",
    };
  const lines = p.additions + p.deletions;
  if (
    !Number.isSafeInteger(p.changed_files) ||
    p.changed_files < 1 ||
    p.changed_files > maxCandidateFiles ||
    !Number.isSafeInteger(lines) ||
    lines < 0 ||
    lines > maxBatchLines
  )
    return {
      status: "waiting",
      reason: "El cambio excede los límites de revisión.",
      eligibility: evaluateEligibility({
        repo: r,
        fileCount: p.changed_files,
        lines,
        complete: false,
        source: "worker",
      }),
    };
  const files = await api("pulls/" + pr + "/files?per_page=100");
  if (
    !Array.isArray(files) ||
    files.length !== p.changed_files ||
    files.some((f) => typeof f.filename !== "string")
  )
    return {
      status: "waiting",
      reason: "El listado de archivos está incompleto.",
      eligibility: {
        status: "waiting",
        reason: "incomplete-files",
        source: "worker",
      },
    };
  const eligibility = evaluateEligibility({
    repo: r,
    fileCount: p.changed_files,
    lines,
    files: files.map((f) => ({
      path: f.filename,
      renamed: Boolean(f.previous_filename),
    })),
    complete: true,
    source: "worker",
  });
  if (eligibility.status === "excluded") {
    const sensitive =
      eligibility.reasons.includes("restricted-paths") ||
      eligibility.reasons.includes("renamed-files");
    return {
      status: sensitive ? "sensitive" : "waiting",
      reason: sensitive
        ? "Hay rutas protegidas o renombradas."
        : "El cambio excede el límite de líneas.",
      eligibility,
    };
  }
  const paths: string[] = files.map((f) => f.filename);
  return {
    item: {
      pr,
      head_sha: sha,
      paths,
      lines,
      conflict: p.mergeable === false || p.mergeable_state === "dirty",
      incomplete: files.some(
        (f) => typeof f.patch !== "string" || f.status === "removed",
      ),
    },
  };
}

export async function changesRequested(api: API, pr: number) {
  const reviews = await api("pulls/" + pr + "/reviews?per_page=100");
  return (
    !Array.isArray(reviews) ||
    reviews.length >= 100 ||
    reviews.some((x) => x.state === "CHANGES_REQUESTED")
  );
}
