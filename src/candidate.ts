import type { API } from "./github";
import type { PreviousPC } from "./ci";
import {
  filePageSize,
  maxAutoMergeLines,
  maxBatchLines,
  maxSourceFiles,
} from "./batch-limits";
import { fullName as name, type Repo } from "./queue";
import { backendPath, inspectionOnly, type ReviewInput } from "./review-model";
import type { classifyPR } from "./review-report";
import type { Batch } from "./worker";
import { matchesUIEdit, reviewedEdits, unchangedUIBase } from "./reviewed-ui";

export type Item = ReviewInput & {
  pr: number;
  head_sha: string;
  branch?: string;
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
    p.base.ref === "develop" &&
    p.head.repo?.full_name === name(r) &&
    p.head.ref.startsWith("stitch/") &&
    p.head.sha === sha
  );
}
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
  if (/(^|\/)admin/i.test(path))
    return "Modifica un archivo protegido de administración. Requiere inspección.";
  if (/^specs\//.test(path))
    return "Modifica una especificación fuera del alcance automático. Requiere inspección.";
  if (/manifest\.json$/i.test(path))
    return "Modifica un manifiesto protegido. Requiere inspección.";
  if (/database|backup|restore/i.test(path))
    return "Modifica archivos protegidos de datos o copias de seguridad.";
  if (/package\.json|config\.|\.config\b/i.test(path))
    return "Modifica la configuración protegida del proyecto.";
  return "Incluye una ruta o un tipo de archivo fuera del alcance permitido.";
}

type ChangedFile = {
  filename: string;
  previous_filename?: string | boolean;
  status?: string;
  sha?: string;
  patch?: string;
};

// Both the REST planner and GraphQL dashboard evaluate this same file list.
export function sourceScope(
  repo: Repo,
  count: number,
  lines: number,
  files: ChangedFile[],
  revision?: Pick<Item, "pr" | "head_sha"> & { metadataOnly?: boolean },
): SourceScope {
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
    if (reviewable(file.filename, repo)) continue;
    // GraphQL reports the head and change type. REST must also prove the blob.
    if (
      revision &&
      (revision.metadataOnly
        ? file.status === "modified" &&
          reviewedEdits(repo, revision.pr).some((e) => e.path === file.filename)
        : matchesUIEdit(repo, revision, file))
    )
      continue;
    return { status: "sensitive", reason: protectedReason(file.filename) };
  }
  const paths = files.map((f) => f.filename);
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
  const path = "pulls/" + pr + "/files?per_page=" + filePageSize;
  const files: ChangedFile[] = [];
  for (let start = 0; start < p.changed_files; start += filePageSize) {
    const page = await api(
      start ? path + "&page=" + (start / filePageSize + 1) : path,
    );
    if (
      !Array.isArray(page) ||
      page.length !== Math.min(filePageSize, p.changed_files - start)
    )
      return {
        status: "waiting",
        reason: "El listado de archivos de GitHub está incompleto.",
      };
    files.push(...page);
  }
  if (p.changed_files > filePageSize) {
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
  }
  const revision = { pr, head_sha: sha };
  const scope = sourceScope(r, p.changed_files, lines, files, revision);
  if (scope.status === "waiting" || scope.status === "sensitive") return scope;
  const paths: string[] = files.map((f) => f.filename);
  if (!(await unchangedUIBase(api, r, { pr, paths }, p.base.sha)))
    return {
      status: "sensitive",
      reason:
        "Cambió el archivo revisado en develop. Requiere otra inspección.",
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
