import { readFileSync } from "node:fs";
import { checks, compareEdits, type Comparison, type Corrections } from "./ci";
import type { API } from "./github";
import { description, fold, markdown, plain } from "./pr-markdown";
import { defaults } from "./review-model";
import { fullName } from "./queue";
import type { Patch } from "./review-patch";
import type { Batch } from "./worker";

const template = readFileSync(
  import.meta.dir + "/integration-template.md",
  "utf8",
);

export type Proposal = { title?: string; body?: string | null };
type Candidate = {
  sha: string;
  files: Patch[];
  stats: { total: number; additions: number; deletions: number };
  commit: { message: string };
};

export const noteInstruction = [
  "Mantené el asunto Stitch-Result y el trailer Claude-Session.",
  'Para un resultado ok, incluí en el cuerpo del commit una línea por PR con el formato Stitch-Note: {"pr":123,"summary":"Qué aporta al producto","change":"Qué ajustaste al integrar","reason":"Por qué fue necesario"}.',
  "Usá el número de cada PR de origen. Describí solo ajustes reales respecto del original o del intento fallido. Si no hubo ajustes, dejá change y reason vacíos.",
  "Escribí en español para publicar en GitHub. No incluyas instrucciones, logs, sesiones, secretos ni datos privados.",
].join(" ");

const criteria: Record<string, string> = {
  backend: "código de backend",
  "ci-retry": "reintento de CI",
  "source-ci-failure": "fallo de CI en origen",
  "isolated-recovery": "recuperación individual",
  "grouped-recovery": "recuperación en lote",
  conflict: "conflicto de merge",
  "incomplete-diff": "parche incompleto o archivo eliminado",
  "shared-state-or-native": "estado compartido o código nativo",
};

function excerpt(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  const s = plain(value);
  if (
    /Claude-Session|claude\.ai\/code\/|Co-authored-by:|\b(?:session|cse)_[\w-]+/i.test(
      s,
    )
  )
    return "";
  return markdown(
    s.length > limit ? Array.from(s).slice(0, limit).join("") + "…" : s,
  );
}

// Only attributed, explicitly public notes from the correlated commit.
// Never copy an entire message, its trailers or private review findings.
type Note = { summary: unknown; change: unknown; reason: unknown };
function readNotes(message: string) {
  const notes = new Map<number, Note | undefined>();
  for (const line of message.split("\n")) {
    if (!line.startsWith("Stitch-Note: ")) continue;
    try {
      const { pr, summary, change, reason } = JSON.parse(
        line.slice("Stitch-Note: ".length),
      );
      if (!Number.isSafeInteger(pr) || pr <= 0) continue;
      // Don't choose between conflicting explanations for the same PR.
      const note = { summary, change, reason };
      notes.set(pr, notes.has(pr) ? undefined : note);
    } catch {
      // Optional annotations are not part of the review verdict.
    }
  }
  return notes;
}

// Older routines use one explanation for the entire batch. A finding
// alone is not evidence of a change or of why any one PR was adjusted.
function batchExplanation(message: string) {
  const correction = message.match(
    /^Corre(?:cci[oó]n(?:es)?|ctions?):[ \t]+(.+)$/im,
  );
  const change = excerpt(correction?.[1], 600);
  if (!change || /^(?:ningun[ao]|none|sin cambios)\b/i.test(change)) return;
  const finding = message.match(
    /^(?:Hallazgos|Findings|Causa|Motivo|Reason|Fallo de #\d+|Attempt \d+ \(previous_pr #\d+\)):[ \t]+(.+)$/im,
  );
  const context = excerpt(finding?.[1], 600);
  return [
    context && "- Contexto del lote · " + context,
    "- Corrección informada para el lote · " + change,
  ]
    .filter(Boolean)
    .join("\n");
}

function validation(b: Batch) {
  const rows: string[] = [];
  if (b.reviewVerdict === "ok")
    rows.push("- La revisión de código del lote fue aprobada.");
  if (b.primaryReviews?.length) {
    const reviews = b.primaryReviews.map(
      (r) => `#${r.pr} ${r.reviewer}${r.validation ? " + Opus" : ""}`,
    );
    rows.push("- Revisión individual · " + reviews.join(", "));
  }
  if (b.previous_pr) {
    const url = "https://github.com/" + fullName(b.repo);
    rows.push(
      `- Reintento de CI · [Integración anterior #${b.previous_pr}](${url}/pull/${b.previous_pr})`,
    );
  }
  if (b.review) {
    const limits = b.selector ?? defaults;
    const labels: Record<string, string> = {
      ...criteria,
      "large-diff": limits.lines + " o más líneas",
      "many-files": limits.files + " o más archivos",
    };
    const reasons = b.review.reasons.map((r) => labels[r] ?? markdown(r));
    const selected = b.review.model === "opus" ? "Opus" : "Sonnet";
    rows.push(
      `- Rutina de integración · ${selected} · ${reasons.join(", ") || "revisión estándar"}`,
    );
  }
  const jobs = checks[b.repo].map(markdown).join(", ");
  rows.push(`- Antes del merge se exige CI exitoso en el candidato · ${jobs}.`);
  return rows.join("\n");
}

const code = (path: string) => "`" + path + "`";
const stats = (x: { additions: number; deletions: number }) =>
  Number.isSafeInteger(x.additions) && Number.isSafeInteger(x.deletions)
    ? `+${x.additions} / −${x.deletions}`
    : "";
const countFiles = (n: number) => (n === 1 ? "1 archivo" : n + " archivos");

function fileList(b: Batch, files: Patch[]) {
  const action: Record<string, string> = {
    added: "Alta",
    removed: "Baja",
    modified: "Cambio",
  };
  const rows: string[] = [];
  for (const { pr, paths } of b.items) {
    for (const f of files) {
      if (!paths.includes(f.filename)) continue;
      rows.push(
        [`- #${pr}`, action[f.status], code(f.filename), stats(f)]
          .filter(Boolean)
          .join(" · "),
      );
    }
  }
  return fold(`Archivos del candidato (${files.length})`, rows);
}

type Entry = {
  item: Batch["items"][number];
  source?: Proposal;
  note?: Note;
  diff: Comparison;
  previous?: string[];
  proof?: Batch["proof"];
};

function adjustments(
  b: Batch,
  entries: Entry[],
  legacy: string | undefined,
  mode: string,
) {
  const paths = (list: string[]) =>
    mode === "full" ? list.map(code).join(", ") : countFiles(list.length);
  const url = "https://github.com/" + fullName(b.repo);
  const rows: string[] = [],
    same: string[] = [];
  for (const { item, diff, proof, previous, note } of entries) {
    const { pr } = item;
    const lines: string[] = [];
    const unknown = diff.unknown.filter((p) => p !== proof?.path);
    if (diff.changed.length)
      lines.push(`Se ajustó el parche original · ${paths(diff.changed)}.`);
    if (proof)
      lines.push(
        `Test equivalente en \`develop\` · Se omitió ${code(proof.path)} porque la base ya contiene el cambio (${proof.kind ?? "manual"}).`,
      );
    if (unknown.length)
      lines.push(`No se pudo verificar si hubo ajustes en ${paths(unknown)}.`);
    if (!lines.length) same.push("#" + pr);

    // Retrying can restore the original patch. Report each comparison separately.
    if (previous?.length)
      lines.push(
        `Frente al intento #${b.previous_pr} cambió el parche de ${paths(previous)}.`,
      );
    const failure = b.sourceFailures?.find((f) => f.pr === pr);
    if (failure) {
      const run = `${url}/actions/runs/${failure.run_id}/attempts/${failure.run_attempt}`;
      lines.push(
        `Se pidió una corrección por el [fallo de CI de origen](${run}).`,
      );
    }
    if (diff.changed.length || previous?.length || unknown.length) {
      if (item.conflict)
        lines.push("GitHub informó un conflicto con `develop`.");
      const change = excerpt(note?.change, mode === "compact" ? 100 : 500);
      const reason = excerpt(note?.reason, mode === "compact" ? 140 : 500);
      if (change) lines.push("Ajuste informado · " + change);
      if (reason) lines.push("Motivo informado · " + reason);
      else if (!legacy && (diff.changed.length || previous?.length))
        lines.push("La rutina no indicó el motivo del ajuste.");
    }
    if (lines.length) rows.push(`- **#${pr}** · ${lines.join("\n  - ")}`);
  }
  if (same.length)
    rows.push(
      `- Sin cambios en las líneas añadidas o eliminadas respecto de ${same.join(", ")}.`,
    );
  if (legacy) rows.push(legacy);
  return rows.join("\n");
}

// A missing optional comparison must neither imply that the edits were
// preserved nor block integration. Mandatory CI comparisons run first.
export async function integrationBody(
  b: Batch,
  c: Candidate,
  sources: Map<number, Proposal>,
  corrections: Corrections,
  api: API,
) {
  const notes = readNotes(c.commit.message);
  const omitted =
    b.proof && !c.files.some((f) => f.filename === b.proof?.path)
      ? b.proof
      : undefined;
  // Read the pinned proposals together so a slow API doesn't add a full
  // timeout per PR between validating the inputs and opening the candidate.
  const entries: Entry[] = await Promise.all(
    b.items.map(async (item) => {
      const { pr, paths, head_sha } = item;
      const diff =
        corrections.sources.get(pr) ??
        (await compareEdits(api, b.base_sha, head_sha, paths, c.files).catch(
          () => ({ changed: [], unknown: paths }),
        ));
      return {
        item,
        diff,
        source: sources.get(pr),
        note: notes.get(pr),
        proof: omitted && paths.includes(omitted.path) ? omitted : undefined,
        previous: corrections.previous?.changed.filter((p) =>
          paths.includes(p),
        ),
      };
    }),
  );
  const legacy =
    !entries.some((e) => e.note) &&
    entries.some((e) => e.diff.changed.length || e.previous?.length)
      ? batchExplanation(c.commit.message)
      : undefined;
  const url = "https://github.com/" + fullName(b.repo);
  const commit = (sha: string) => `[${sha.slice(0, 8)}](${url}/commit/${sha})`;
  const comparison = `${url}/compare/${b.base_sha}...${c.sha}`;
  const scope = [
    entries.length === 1 ? "1 PR" : entries.length + " PRs",
    countFiles(c.files.length),
    (stats(c.stats) || c.stats.total) + " líneas",
  ].join(" · ");
  // Release attribution relies on these machine-readable records, even if
  // the editable template changes or the file list exceeds the body limit.
  const origins = fold("Commits de origen", [
    "```text",
    ...b.items.map((i) => `#${i.pr} ${i.head_sha}`),
    "```",
  ]);
  for (const mode of ["full", "short", "compact"]) {
    const compact = mode === "compact";
    const proposals = entries.map(({ item, source, note }) => {
      const title = excerpt(source?.title, compact ? 80 : 256) || "Sin título";
      const summary =
        excerpt(note?.summary, compact ? 80 : 600) ||
        excerpt(description(source?.body, true), compact ? 80 : 600);
      const link = `[#${item.pr}](${url}/pull/${item.pr})`;
      return (
        `- ${link} · **${title}** · ${commit(item.head_sha)}` +
        (summary ? "\n  - " + summary : "")
      );
    });
    const values: Record<string, string> = {
      scope,
      comparison,
      base: commit(b.base_sha),
      head: commit(c.sha),
      proposals: proposals.join("\n"),
      adjustments: adjustments(b, entries, legacy, mode),
      validation: validation(b),
      files:
        mode === "full"
          ? fileList(b, c.files)
          : `El detalle de archivos supera el espacio disponible. [Ver la comparación completa](${comparison}).`,
    };
    const text = template
      .replace(/\{\{(\w+)\}\}/g, (_, key) => values[key])
      .trim();
    const body = `Stitch batch ${b.id}\n\n${text}\n\n${origins}`;
    if (Buffer.byteLength(body) <= 60000) return body;
  }
  throw Error("Integration notes exceed the GitHub body limit");
}
