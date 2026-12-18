import type { API } from "./github";
import {
  maxAutoMergeLines,
  maxBatchLines,
  maxSourceFiles,
} from "./batch-limits";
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
  // Both exact paths render Nihongo practice results or progress.
  if (
    repo === "nihongo-renshuu" &&
    (path === "src/components/game/session-progress.tsx" ||
      path === "src/components/game/session-summary-card.tsx")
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

type Exclusion = { status: "sensitive" | "waiting"; reason: string };
export type SourceScope =
  | Exclusion
  | { status: "ok"; reason?: never }
  | { status: "inspection"; reason: string };

function sizeLimit(count: number, lines: number): Exclusion | undefined {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !Number.isSafeInteger(lines) ||
    lines < 0
  )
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
  if (/^(scripts|\.github)\//.test(path))
    return "Modifica scripts o flujos de trabajo protegidos.";
  if (/(^|\/)(auth|oauth|login|sessions?)/i.test(path))
    return "Modifica archivos protegidos de autenticación o sesión.";
  if (/database|backup|restore/i.test(path))
    return "Modifica archivos protegidos de datos o copias de seguridad.";
  if (/package\.json|config\.|\.config\b/i.test(path))
    return "Modifica la configuración protegida del proyecto.";
  return "Incluye una ruta o un tipo de archivo fuera del alcance permitido.";
}

// Both the REST planner and GraphQL dashboard evaluate this same file list.
export function sourceScope(
  repo: Repo,
  count: number,
  lines: number,
  files: { filename: string; previous_filename?: string | boolean }[],
): SourceScope {
  const limit = sizeLimit(count, lines);
  if (limit) return limit;
  if (!Array.isArray(files) || files.length !== count)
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
    if (!reviewable(file.filename, repo))
      return { status: "sensitive", reason: protectedReason(file.filename) };
  }
  const paths = files.map((f) => f.filename);
  if (lines > maxAutoMergeLines && !paths.some(backendPath))
    return {
      status: "waiting",
      reason: `Cambia ${lines} líneas. El máximo sin backend es ${maxAutoMergeLines}.`,
    };
  if (inspectionOnly({ paths, lines }))
    return {
      status: "inspection",
      reason:
        lines > maxAutoMergeLines
          ? `Cambia ${lines} líneas con backend. Supera el límite de ${maxAutoMergeLines}. Revisión individual e inspección antes del merge.`
          : "Cambio de datos. Revisión individual e inspección antes del merge.",
    };
  return { status: "ok" };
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
  const limit = sizeLimit(p.changed_files, lines);
  if (limit) return limit;
  const files: { filename: string; patch?: string; status?: string }[] =
    await api("pulls/" + pr + "/files?per_page=100");
  const scope = sourceScope(r, p.changed_files, lines, files);
  if (scope.status === "waiting" || scope.status === "sensitive") return scope;
  const paths: string[] = files.map((f) => f.filename);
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
