import type { API } from "./github";
import type { Batch } from "./worker";
import type { TestProof } from "./recovery";
import { createHash } from "node:crypto";

export const blobLimit = 128 * 1024;

// Only normalize the three identifiers of a private, no-argument Bun test reset.
// Preserve comments, strings, whitespace, hook order, bodies and assertions.
async function normalizeReset(path: string, text: string) {
  if (/\\u|\beval\b|\bFunction\b/.test(text)) return;
  const { default: ts } = await import("typescript");
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if (
    (file as typeof file & { parseDiagnostics: unknown[] }).parseDiagnostics
      .length
  )
    return;
  const hooks = new Set<string>();
  for (const s of file.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.moduleSpecifier.text !== "bun:test" ||
      s.importClause?.isTypeOnly
    )
      continue;
    const names = s.importClause?.namedBindings;
    if (names && ts.isNamedImports(names))
      for (const n of names.elements)
        if (!n.propertyName && !n.isTypeOnly) hooks.add(n.name.text);
  }
  if (!hooks.has("beforeEach") || !hooks.has("afterEach")) return;
  for (const [i, fn] of file.statements.entries()) {
    if (
      !ts.isFunctionDeclaration(fn) ||
      !fn.name ||
      fn.modifiers ||
      fn.parameters.length ||
      fn.typeParameters ||
      fn.asteriskToken ||
      !fn.body
    )
      continue;
    const name = fn.name.text;
    if (
      !/^reset[A-Z][a-zA-Z0-9_]*$/.test(name) ||
      text.split(name).length !== 4
    )
      continue;
    const refs = [fn.name];
    for (const [j, hook] of ["beforeEach", "afterEach"].entries()) {
      const stmt = file.statements[i + j + 1];
      if (
        !stmt ||
        !ts.isExpressionStatement(stmt) ||
        !ts.isCallExpression(stmt.expression)
      )
        break;
      const call = stmt.expression,
        arg = call.arguments[0];
      if (
        !ts.isIdentifier(call.expression) ||
        call.expression.text !== hook ||
        call.arguments.length !== 1 ||
        !ts.isIdentifier(arg) ||
        arg.text !== name
      )
        break;
      refs.push(arg);
    }
    if (refs.length !== 3) continue;
    for (const ref of refs.reverse())
      text = text.slice(0, ref.getStart(file)) + "\0" + text.slice(ref.end);
    return text;
  }
}

export async function sameReset(path: string, source: string, base: string) {
  const a = await normalizeReset(path, source);
  return a !== undefined && a === (await normalizeReset(path, base));
}

async function regularFile(api: API, ref: string, path: string) {
  const tree = await api("git/trees/" + ref + "?recursive=1");
  if (tree.truncated) return;
  const entry = tree.tree.find((f: any) => f.path === path);
  if (
    entry?.type === "blob" &&
    entry.mode === "100644" &&
    /^[a-f0-9]{40}$/.test(entry.sha) &&
    entry.size <= blobLimit
  )
    return entry.sha as string;
}
export function blobHash(raw: Buffer) {
  return createHash("sha1")
    .update("blob " + raw.length + "\0")
    .update(raw)
    .digest("hex");
}
export async function readBlob(api: API, sha: string) {
  const blob = await api("git/blobs/" + sha);
  if (blob.encoding !== "base64" || blob.sha !== sha || blob.size > blobLimit)
    return;
  const raw = Buffer.from(blob.content, "base64");
  if (raw.length !== blob.size || raw.includes(0) || blobHash(raw) !== sha)
    return;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      raw,
    );
  } catch {
    return;
  }
}
export async function proveTest(
  b: Batch,
  path: string,
  api: API,
): Promise<TestProof | undefined> {
  const owners = b.items.filter((i) => i.paths.includes(path));
  if (
    owners.length !== 1 ||
    owners[0].paths.length < 2 ||
    !/^([\w.-]+\/)+[\w.-]+\.test\.tsx?$/.test(path) ||
    path.includes("..")
  )
    return;
  const source = await regularFile(api, owners[0].head_sha, path);
  if (!source) return;
  const base = await regularFile(api, b.base_sha, path);
  if (!base) return;
  if (source === base) return { path, source, base, kind: "identical" };
  const a = await readBlob(api, source),
    z = await readBlob(api, base);
  if (!a || !z) return;
  try {
    if (await sameReset(path, a, z))
      return { path, source, base, kind: "reset-rename" };
  } catch {
    return;
  }
}
