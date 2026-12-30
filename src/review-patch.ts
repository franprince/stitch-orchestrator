import { maxBatchFiles, maxBatchLines, maxSourceFiles } from "./batch-limits";
import { type Item, reviewable } from "./candidate";
import { concurrentPatch } from "./concurrent-patch";
import { numericExample, sensitivePatch } from "./eligibility";
import type { API } from "./github";
import { classifyReview, defaults, primaryTier } from "./review/review-model";

export type Patch = {
  filename: string;
  sha?: string;
  status: string;
  patch: string;
  additions: number;
  deletions: number;
  previous_filename?: string;
};
export type Source = {
  repo: string;
  base_sha: string;
  item: Item;
  files: Patch[];
  concurrent: Patch[];
};
export const oid = /^[a-f0-9]{40}$/;

// The worker already verified the parent, session and scope of this commit.
// Partition the actual repair by source PR for the configured CLI reviewers.
export function correctedSource(
  repo: string,
  base_sha: string,
  item: Item,
  commit: { sha: string; files: Patch[] },
): Source {
  const files = commit.files.filter((f) => item.paths.includes(f.filename));
  return {
    repo,
    base_sha,
    item: {
      ...item,
      head_sha: commit.sha,
      paths: files.map((f) => f.filename),
      lines: files.reduce((n, f) => n + f.additions + f.deletions, 0),
    },
    files,
    concurrent: [],
  };
}

async function compare(api: API, base: string, head: string, target = false) {
  if (!oid.test(base) || !oid.test(head)) throw Error("SHA inválido");
  const result = await api("compare/" + base + "..." + head + "?per_page=1");
  if (
    !Array.isArray(result.files) ||
    result.files.length > (target ? maxBatchFiles : maxSourceFiles) ||
    (target && result.merge_base_commit?.sha !== base) ||
    result.base_commit?.sha !== base ||
    !oid.test(result.merge_base_commit?.sha)
  )
    throw Error("Comparación incompleta");
  return result;
}

// Reconstruct historical checks only from the rejected proposal. Including
// concurrent changes from develop here could hide a new test on the repair.
export async function rejectedCheckFiles(
  api: API,
  base: string,
  head: string,
  kind: "python" | "inline",
): Promise<Patch[]> {
  const { files } = await compare(api, base, head);
  if (!files.length || new Set(files.map((f: Patch) => f.filename)).size !== files.length)
    throw Error("Comparación incompleta");
  const relevant: Patch[] = files.filter((file: Patch) =>
    kind === "python" ? file.filename.endsWith(".py") : /\.[cm]?[jt]sx?$/.test(file.filename),
  );
  if (Buffer.byteLength(JSON.stringify(relevant)) > 300_000) throw Error("Diff demasiado grande");
  for (const file of relevant) {
    if (
      !reviewable(file.filename) ||
      file.previous_filename ||
      !["modified", "added", "removed"].includes(file.status) ||
      typeof file.patch !== "string" ||
      sensitivePatch(file.patch)
    )
      throw Error("Parche histórico no verificable");
    hunkChanges(file);
  }
  return relevant;
}

// Each CLI sees the proposal and changes on the target branch to the same
// paths. Never use a moving branch name, title or PR description as evidence.
export async function fromGitHub(
  api: API,
  repo: string,
  base_sha: string,
  item: Item,
): Promise<Source> {
  const proposal = await compare(api, base_sha, item.head_sha);
  const fork = proposal.merge_base_commit.sha;
  const updates: Patch[] =
    fork === base_sha ? [] : (await compare(api, fork, base_sha, true)).files;
  return {
    repo,
    base_sha,
    item,
    files: proposal.files,
    concurrent: await concurrentPatch(api, fork, base_sha, item.paths, updates),
  };
}

function hunkChanges(file: Patch) {
  const groups: { before: string[]; after: string[]; context: string[] }[] = [];
  let old = 0,
    next = 0;
  for (const line of file.patch.split("\n")) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (header) {
      if (old || next) throw Error("Parche truncado");
      old = Number(header[1] ?? 1);
      next = Number(header[2] ?? 1);
      groups.push({ before: [], after: [], context: [] });
      continue;
    }
    const group = groups.at(-1);
    if (!group) throw Error("Falta cabecera del parche");
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (line.startsWith("-")) {
      old--;
      group.before.push(line.slice(1));
    } else if (line.startsWith("+")) {
      next--;
      group.after.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      old--;
      next--;
      // A deletion and an insertion separated by unchanged code are not
      // equivalent to an indentation edit, even if the text is identical.
      if (group.before.length || group.after.length)
        groups.push({ before: [], after: [], context: [] });
      groups.at(-1)!.context.push(line.slice(1));
    } else throw Error("Línea de parche inválida");
    if (old < 0 || next < 0) throw Error("Parche inválido");
  }
  if (
    old ||
    next ||
    !groups.length ||
    groups.reduce((n, g) => n + g.before.length, 0) !== file.deletions ||
    groups.reduce((n, g) => n + g.after.length, 0) !== file.additions
  )
    throw Error("Parche incompleto");
  return groups.filter((g) => g.before.length || g.after.length);
}

type Simple = "style" | "wording" | "mechanical";
// Only flat strings in locale dictionaries. Preserve existing keys and
// interpolation variables, including when new translations are appended.
function translationChange(before: string[], after: string[]) {
  function entries(lines: string[]) {
    const result = new Map<string, string>();
    for (const line of lines) {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse("{" + line.trim().replace(/,$/, "") + "}");
      } catch {
        return;
      }
      const keys = Object.keys(entry);
      const value = entry[keys[0]];
      if (keys.length !== 1 || typeof value !== "string" || result.has(keys[0])) return;
      result.set(keys[0], JSON.stringify(value.match(/\{[^}]*\}|%\w/g)));
    }
    return result;
  }
  const old = entries(before),
    next = entries(after);
  return old && next && next.size > 0 && [...old].every(([k, v]) => next.get(k) === v);
}
function pairKind(
  file: string,
  before: string,
  after: string,
  context: string[],
): Simple | undefined {
  const a = before.trim(),
    b = after.trim();
  if (
    a === b &&
    /\.(?:[jt]sx?|json)$/.test(file) &&
    !/[`\\]/.test(a) &&
    !context.some((s) => s.includes("`"))
  )
    return "mechanical";
  // Only reorder specifiers within the same named import. Moving separate
  // import statements can change module side effects.
  if (/\.[jt]sx?$/.test(file)) {
    const named = /^(import(?: type)?\s*)\{([\w$,\s]+)\}(\s*from\s*["'][\w@./-]+["'];?)$/;
    const sort = (s: string) =>
      s.replace(
        named,
        (_, start, names, end) =>
          start +
          "{" +
          names
            .split(",")
            .map((n: string) => n.trim())
            .sort()
            .join(",") +
          "}" +
          end,
      );
    if (named.test(a) && named.test(b) && sort(a) === sort(b)) return "mechanical";
  }
  if (!/\.[jt]sx$/.test(file)) return;
  // Plain text on its own line inside a native UI element.
  if (
    /^\s*<(?:h[1-6]|p|span|label|button)(?:\s[^<>]*)?>\s*$/.test(context.at(-1) ?? "") &&
    [a, b].every((s) => /^[\p{L}\p{M}\p{N} ,.¡!¿?。！？-]+$/u.test(s))
  )
    return "wording";
  for (const [kind, re] of [
    ["style", /\bclassName=(["'])[^"'{}<>\\]*\1/g],
    ["wording", /\b(?:title|placeholder|aria-label|alt)=(["'])[^"'{}<>\\]*\1/g],
    ["wording", />[^<>{}"'`\\]+<\//g],
  ] as const) {
    const mask = (s: string) =>
      s.replace(re, (match) =>
        match.startsWith(">") ? ">…</" : match.slice(0, match.indexOf("=") + 1) + "…",
      );
    if (mask(a) !== a && mask(b) !== b && mask(a) === mask(b)) return kind;
  }
  // Literal Tailwind alternatives in a multiline className expression.
  const choice = /^([?:])\s*(['"])[\w:/.[\]%-]+(?: +[\w:/.[\]%-]+)+\2$/;
  if (
    context.some((s) => /\bclassName=\{\s*$/.test(s)) &&
    choice.test(a) &&
    choice.test(b) &&
    a[0] === b[0]
  )
    return "style";
}

export function route(source: Source, attempt = 1, selector = defaults) {
  const { base_sha, item, files, concurrent } = source;
  const { paths, head_sha, pr } = item;
  if (
    !oid.test(base_sha) ||
    !oid.test(head_sha) ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    !paths.length ||
    paths.length > maxSourceFiles ||
    files.length !== paths.length ||
    new Set(files.map((f) => f.filename)).size !== paths.length ||
    new Set(paths).size !== paths.length ||
    !Number.isSafeInteger(item.lines) ||
    item.lines! < 1 ||
    item.lines! > maxBatchLines ||
    files.reduce((sum, f) => sum + f.additions + f.deletions, 0) !== item.lines
  )
    throw Error("Alcance o tamaño de revisión inválido");
  for (const f of [...files, ...concurrent]) {
    if (
      !paths.includes(f.filename) ||
      (!reviewable(f.filename) &&
        !(files.includes(f) && numericExample(f) && item.exampleBlobs?.[f.filename] === f.sha)) ||
      f.previous_filename ||
      !Number.isSafeInteger(f.additions) ||
      !Number.isSafeInteger(f.deletions) ||
      f.additions + f.deletions < 1 ||
      !["modified", "added", "removed"].includes(f.status) ||
      typeof f.patch !== "string" ||
      sensitivePatch(f.patch)
    )
      throw Error("Parche ausente o ruta fuera de alcance");
  }
  if (Buffer.byteLength(JSON.stringify(source)) > 300_000)
    throw Error("Diff demasiado grande para la CLI");
  for (const f of concurrent) hunkChanges(f);
  const reasons = classifyReview([item], attempt, selector).reasons;
  if (concurrent.length) reasons.push("concurrent");
  const kinds = new Set<Simple>();
  for (const file of files) {
    const groups = hunkChanges(file);
    if (
      file.status === "removed" ||
      /\.(?:test|spec)\.[jt]sx?$|(^|\/)__tests__\//.test(file.filename)
    ) {
      reasons.push("code");
      continue;
    }
    if (file.filename.endsWith(".css")) {
      if (/^[+-].*(?:@import|url\s*\()/im.test(file.patch)) reasons.push("external-resource");
      else kinds.add("style");
      continue;
    }
    if (file.filename.endsWith(".md")) {
      kinds.add("wording");
      continue;
    }
    for (const { before, after, context } of groups) {
      if (
        /\/(locales|translations|i18n)\/.+\.json$/.test(file.filename) &&
        translationChange(before, after)
      ) {
        kinds.add("wording");
        continue;
      }
      if (!before.length || before.length !== after.length) {
        reasons.push("code");
        continue;
      }
      for (const [i, a] of before.entries()) {
        const kind = pairKind(file.filename, a, after[i], context);
        if (kind) kinds.add(kind);
        else reasons.push("code");
      }
    }
  }
  const criteria = reasons.length ? [...new Set(reasons)] : [...kinds];
  return { model: selector[primaryTier(criteria)], reasons: criteria };
}
