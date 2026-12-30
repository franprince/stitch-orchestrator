import { hunkChanges } from "./patch-hunks";

const credential = /(?:^|[./_-])(?:credentials?|secrets?|private[-_]?key)(?:[./_-]|$)/i;

// A path alone can never authorize writing a conditional file. Check hard
// boundaries first, including every ancestor of a doc, test or script.
export function pathPolicy(path: string) {
  if (!path || path.includes("\\") || /[\p{Cc}\p{Cf}]/u.test(path)) return "protected";
  const parts = path.split("/");
  const name = parts.at(-1)!;
  if (
    parts.some(
      (p) =>
        !p ||
        p === "." ||
        p === ".." ||
        /^(?:\.git|\.github|\.githooks|\.ssh|\.aws|\.circleci|\.buildkite|\.gitlab|\.husky|infra|deploy|deployment)$/i.test(
          p,
        ),
    ) ||
    /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.gitmodules|\.gitattributes|\.gitlab-ci\.yml|Dockerfile(?:\..*)?|(?:docker-)?compose(?:\..*)?\.ya?ml|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.config\.[cm]?[jt]s|id_(?:rsa|ed25519)|.*\.(?:pem|p12|pfx|key))$/i.test(
      name,
    ) ||
    parts.slice(0, -1).some((p) => credential.test(p))
  )
    return "protected";
  const docs = /\.(?:md|txt|rst)$/i.test(name);
  if (credential.test(name)) {
    if (/\.(md|rst)$/i.test(name) && parts.some((p) => /^docs$/i.test(p))) return "documentation";
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$|^(?:test_.*|.*_test)\.py$/i.test(name)) return "test";
    return "protected";
  }
  if (/^package\.json$/i.test(name)) return "package";
  if (/^manifest\.json$/i.test(name)) return "manifest";
  if (parts.some((p) => /^scripts$/i.test(p))) return docs ? "documentation" : "script";
  return "ordinary";
}

export type ChangedFile = {
  filename: string;
  previous_filename?: string | boolean;
  status?: string;
  sha?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
};

// Compare top-level JSON only. A key named "description" inside scripts or
// dependencies is executable input. Require the root in the supplied context.
// For a partial hunk we can close a prefix at a complete root property just
// after the last edit. Unchanged trailing properties need not be in the diff.
function metadataOnly(patch: string, kind: "package" | "manifest") {
  const [header, ...lines] = patch.split("\n");
  if (!/^@@ -1(?:,\d+)? \+1(?:,\d+)? @@/.test(header) || lines.some((l) => l.startsWith("@@")))
    return false;
  const allowed =
    kind === "package"
      ? ["description", "license", "homepage", "keywords"]
      : ["name", "short_name", "description"];
  const withoutMetadata = (text: string) => {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    for (const key of allowed) {
      const field = value[key];
      if (
        typeof field === "string" ||
        (key === "keywords" && Array.isArray(field) && field.every((k) => typeof k === "string"))
      )
        delete value[key];
    }
    return JSON.stringify(value);
  };
  const before: string[] = [],
    after: string[] = [];
  const last = lines.findLastIndex((l) => /^[+-]/.test(l));
  for (const [i, line] of lines.entries()) {
    if (line.startsWith("\\")) continue;
    if (!line.startsWith("+")) before.push(line.slice(1));
    if (!line.startsWith("-")) after.push(line.slice(1));
    // Bound parse attempts even for diffs with arbitrarily long context.
    if (i < last || (i > last + 3 && i !== lines.length - 1)) continue;
    const prefix = (parts: string[]) => parts.join("\n").trimEnd().replace(/,$/, "}");
    try {
      return withoutMetadata(prefix(before)) === withoutMetadata(prefix(after));
    } catch {
      // The next unchanged line may complete this property or the document.
    }
  }
  return false;
}

// These are hard stops before semantic review. Both adding an effect and
// removing a check can change execution. Other code still needs a scope vote.
function riskyScript(filename: string, line: string) {
  const text = line.trim();
  if (!text) return false;
  // Shell commands can have side effects without a function call. Admit
  // only comments and static output for shell and unrecognized interpreters.
  if (!/\.(?:[cm]?[jt]sx?|py)$/i.test(filename))
    return !/^(?:#(?![!]).*|echo\s+(?:'[^']*'|"[^"$\\`]*"|[\w.-]+))$/.test(text);
  if (/\.py$/i.test(filename) ? /^#(?![!])/.test(text) : text.startsWith("//")) return false;
  return (
    /^#!|\b(?:child_process|subprocess|GITHUB_TOKEN|GITHUB_ENV|GITHUB_OUTPUT)\b/i.test(text) ||
    /\b(?:process|Deno|Bun|os)\s*\.\s*(?:env|environ|exit|system|popen|spawn|write)\b/.test(text) ||
    /\b(?:exec(?:File)?(?:Sync)?|spawn(?:Sync)?|eval|fetch|(?:chmod|chown|rm|rmdir|unlink|writeFile|appendFile)(?:Sync)?|rmtree|getenv)\s*\(/i.test(
      text,
    ) ||
    /\bos\s*\.\s*(?:remove|rename|replace)\s*\(/.test(text) ||
    /\$\s*`|\b(?:npm|yarn|pnpm|bun|pip)\s+(?:install|add|publish|run|ci)\b/i.test(text)
  );
}

// Reject obvious credential material before even a read-only model request.
// Include deletions and context, which can expose secrets just like additions.
export function sensitivePatch(text: string) {
  return /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA)[a-zA-Z0-9_-]{16,}|\b(?:password|access[_-]?token|api[_-]?key|(?:client[_-]?)?secret|private[_-]?key)["']?\s*[:=]\s*["'][^"'\n]{8,}["']|\bBearer\s+[a-zA-Z0-9_.-]{20,}/i.test(
    text,
  );
}

export function diffRisk(file: ChangedFile) {
  const kind = pathPolicy(file.filename);
  if (kind === "ordinary" || kind === "protected") return kind;
  if (
    (typeof file.patch === "string" && sensitivePatch(file.patch)) ||
    file.previous_filename ||
    file.status === "removed" ||
    file.status === "deleted" ||
    file.status === "renamed"
  )
    return "protected";
  const { sha, patch, additions, deletions } = file;
  if (
    typeof sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !patch ||
    typeof patch !== "string" ||
    (file.status !== "modified" && file.status !== "added") ||
    typeof additions !== "number" ||
    typeof deletions !== "number" ||
    !Number.isSafeInteger(additions) ||
    !Number.isSafeInteger(deletions) ||
    additions + deletions < 1 ||
    (file.status === "added" && deletions !== 0) ||
    Buffer.byteLength(patch) > 300_000
  )
    return "incomplete";
  try {
    const groups = hunkChanges({ patch, additions, deletions });
    if (kind === "package" || kind === "manifest")
      return file.status === "modified" && metadataOnly(patch, kind) ? "screened" : "protected";
    if (
      kind !== "documentation" &&
      groups.some((g) => [...g.before, ...g.after].some((line) => riskyScript(file.filename, line)))
    )
      return "protected";
    return "screened";
  } catch {
    return "incomplete";
  }
}
