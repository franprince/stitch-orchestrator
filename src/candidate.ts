import type { API } from "./github";
import { maxBatchLines } from "./batch-limits";
import { fullName as name, type Repo } from "./queue";
import { backendPath, inspectionOnly, type ReviewInput } from "./review-model";
import type { classifyPR } from "./review-report";
import type { Batch } from "./worker";

export type Item = ReviewInput & {
  pr: number;
  head_sha: string;
  branch?: string;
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
    p.base.ref === "develop" &&
    p.head.repo?.full_name === name(r) &&
    p.head.ref.startsWith("stitch/") &&
    p.head.sha === sha
  );
}
export function reviewable(path: string, repo?: Repo) {
  // This component renders a practice progress bar, not a login session.
  if (
    repo === "nihongo-renshuu" &&
    path === "src/components/game/session-progress.tsx"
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
  return reviewable(path, repo) && !/database|backup|restore/i.test(path);
}

type Inspection =
  | { item: Item & { lines: number } }
  | {
      item?: never;
      status: "sensitive" | "waiting" | "skipped";
      reason: string;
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
    p.changed_files > 30 ||
    !Number.isSafeInteger(lines) ||
    lines < 0 ||
    lines > maxBatchLines
  )
    return {
      status: "waiting",
      reason: "El cambio excede los límites de revisión.",
    };
  const files = await api("pulls/" + pr + "/files?per_page=100");
  if (!Array.isArray(files) || files.length !== p.changed_files)
    return {
      status: "waiting",
      reason: "El listado de archivos está incompleto.",
    };
  if (
    files.some(
      (f) =>
        typeof f.filename !== "string" ||
        !reviewable(f.filename, r) ||
        f.previous_filename,
    )
  )
    return {
      status: "sensitive",
      reason: "Hay rutas protegidas o renombradas.",
    };
  const paths: string[] = files.map((f) => f.filename);
  if (lines > 1250 && !paths.some(backendPath))
    return {
      status: "waiting",
      reason: "El cambio excede el límite de líneas.",
    };
  return {
    item: {
      pr,
      head_sha: sha,
      branch: p.head.ref,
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
