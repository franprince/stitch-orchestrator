import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import ts from "typescript";

const repoRoot = resolve(import.meta.dir, "..");

// Exported return type of exported `dashboardRelease(x: Release): DashboardRelease`.
const allowedUnusedExports = new Set(["src/dashboard.ts:DashboardRelease"]);

function toPosix(filePath: string) {
  return filePath.split(sep).join(posix.sep);
}

function collectTsFiles(dir: string, out: string[]) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(toPosix(relative(repoRoot, full)));
    }
  }
}

function bindingNames(name: ts.BindingName, out: string[]) {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) bindingNames(el.name, out);
  }
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind) {
  return (
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((mod) => mod.kind === kind) ?? false)
  );
}

function collectDeclaredExports(sf: ts.SourceFile): string[] {
  const names: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) {
      names.push("default");
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) names.push(el.name.text);
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        names.push(stmt.exportClause.name.text);
      }
      continue;
    }
    if (!hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
      names.push("default");
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) bindingNames(decl.name, names);
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt) ||
        ts.isModuleDeclaration(stmt)) &&
      stmt.name
    ) {
      names.push(stmt.name.text);
    }
  }
  return names;
}

function resolveRelativeModule(
  fromFile: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  const stripped = base.replace(/\.(?:[cm]?js|[cm]?ts)$/, "");
  const candidates = [
    base,
    `${stripped}.ts`,
    `${stripped}.d.ts`,
    `${stripped}/index.ts`,
    `${stripped}/index.d.ts`,
  ];
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return undefined;
}

function leftmostIdentifier(name: ts.EntityName): string {
  let current: ts.EntityName = name;
  while (ts.isQualifiedName(current)) current = current.left;
  return current.text;
}

function findUnusedExports(
  files: ReadonlyMap<string, string>,
  allowlist: ReadonlySet<string> = new Set(),
): string[] {
  const knownFiles = new Set(files.keys());
  const exportsByFile = new Map<string, Set<string>>();
  const usedByFile = new Map<string, Set<string>>();

  const markUsed = (target: string, symbol: string) => {
    let used = usedByFile.get(target);
    if (!used) {
      used = new Set();
      usedByFile.set(target, used);
    }
    used.add(symbol);
  };

  for (const [file, content] of files) {
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    const isProdSrc =
      file.startsWith("src/") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts");
    if (isProdSrc) {
      exportsByFile.set(file, new Set(collectDeclaredExports(sf)));
    }

    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveRelativeModule(file, node.moduleSpecifier.text, knownFiles);
        if (target && target !== file && node.importClause) {
          if (node.importClause.name) markUsed(target, "default");
          const bindings = node.importClause.namedBindings;
          if (bindings) {
            if (ts.isNamespaceImport(bindings)) {
              markUsed(target, "*");
            } else if (ts.isNamedImports(bindings)) {
              for (const el of bindings.elements) {
                markUsed(target, (el.propertyName ?? el.name).text);
              }
            }
          }
        }
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const target = resolveRelativeModule(file, node.moduleSpecifier.text, knownFiles);
        if (target && target !== file) {
          if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
            markUsed(target, "*");
          } else if (ts.isNamedExports(node.exportClause)) {
            for (const el of node.exportClause.elements) {
              markUsed(target, (el.propertyName ?? el.name).text);
            }
          }
        }
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        const target = resolveRelativeModule(file, node.argument.literal.text, knownFiles);
        if (target && target !== file) {
          markUsed(target, node.qualifier ? leftmostIdentifier(node.qualifier) : "*");
        }
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const target = resolveRelativeModule(file, node.arguments[0].text, knownFiles);
        if (target && target !== file) markUsed(target, "*");
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        const target = resolveRelativeModule(
          file,
          node.moduleReference.expression.text,
          knownFiles,
        );
        if (target && target !== file) markUsed(target, "*");
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const unused: string[] = [];
  for (const [file, names] of exportsByFile) {
    const used = usedByFile.get(file);
    if (used?.has("*")) continue;
    for (const name of names) {
      const entry = `${file}:${name}`;
      if (!used?.has(name) && !allowlist.has(entry)) unused.push(entry);
    }
  }
  return unused.sort();
}

function loadRepositoryTsFiles(): Map<string, string> {
  const paths: string[] = ["preview.ts"];
  collectTsFiles(resolve(repoRoot, "src"), paths);
  collectTsFiles(resolve(repoRoot, "tools"), paths);
  const files = new Map<string, string>();
  for (const file of paths) {
    files.set(file, readFileSync(resolve(repoRoot, file), "utf8"));
  }
  return files;
}

const removedInternalExports: readonly string[] = [
  "src/candidate.ts:InspectSourceOptions",
  "src/concurrency.ts:OrderedOutcome",
  "src/config.ts:LEGACY_REPO_ALIASES",
  "src/dashboard.ts:DashboardOptions",
  "src/equivalence.ts:blobLimit",
  "src/lifecycle.ts:PeriodicTaskHandle",
  "src/lifecycle.ts:PeriodicTaskOptions",
  "src/loop-api.ts:MAX_ETAG_CACHE",
  "src/loop-api.ts:STITCH_MAX_PAGES",
  "src/loop-effects.ts:Receipt",
  "src/loop-routine.ts:RoutineKey",
  "src/loop-targets.ts:LoopCoordinationOptions",
  "src/policy.ts:SyncPoliciesOptions",
  "src/queue.ts:OpenDatabaseOptions",
  "src/stitch.ts:MAX_STITCH_BACKOFF_MS",
  "src/stitch.ts:StitchAuthMode",
  "src/stitch.ts:StitchContextResult",
  "src/stitch.ts:StitchHeaderOptions",
  "src/sync.ts:RefreshResult",
  "src/sync.ts:SyncOptions",
  "src/sync.ts:SyncResult",
  "src/ui/frame.ts:UiFile",
  "src/ui/frame.ts:VersionedAsset",
];

function statementDeclaredNames(stmt: ts.Statement): string[] {
  const names: string[] = [];
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) bindingNames(decl.name, names);
  } else if (
    (ts.isFunctionDeclaration(stmt) ||
      ts.isClassDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt) ||
      ts.isModuleDeclaration(stmt)) &&
    stmt.name
  ) {
    names.push(stmt.name.text);
  }
  return names;
}

function restoreExportsInMemory(
  files: ReadonlyMap<string, string>,
  entries: readonly string[],
): Map<string, string> {
  const targetsByFile = new Map<string, Set<string>>();
  for (const entry of entries) {
    const colon = entry.indexOf(":");
    const file = entry.slice(0, colon);
    const symbol = entry.slice(colon + 1);
    let symbols = targetsByFile.get(file);
    if (!symbols) {
      symbols = new Set();
      targetsByFile.set(file, symbols);
    }
    symbols.add(symbol);
  }

  const restored = new Map(files);
  for (const [file, symbols] of targetsByFile) {
    const content = restored.get(file);
    if (content === undefined) throw new Error(`Missing repository file: ${file}`);
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    const inserts: number[] = [];
    const matched = new Set<string>();

    for (const stmt of sf.statements) {
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
      const declared = statementDeclaredNames(stmt);
      const hit = declared.filter((name) => symbols.has(name));
      if (hit.length > 0) {
        inserts.push(stmt.getStart(sf));
        for (const name of hit) matched.add(name);
      }
    }

    for (const symbol of symbols) {
      if (!matched.has(symbol)) {
        throw new Error(`Expected non-exported declaration ${file}:${symbol}`);
      }
    }

    let updated = content;
    for (const offset of inserts.sort((a, b) => b - a)) {
      updated = `${updated.slice(0, offset)}export ${updated.slice(offset)}`;
    }
    restored.set(file, updated);
  }
  return restored;
}

test("production modules under src/ have no unused exports", () => {
  const unused = findUnusedExports(loadRepositoryTsFiles(), allowedUnusedExports);
  expect(unused).toEqual([]);
});

test("restoring the 23 removed internal exports in memory is caught by findUnusedExports", () => {
  const cleanFiles = loadRepositoryTsFiles();
  expect(findUnusedExports(cleanFiles, allowedUnusedExports)).toEqual([]);

  const restoredFiles = restoreExportsInMemory(cleanFiles, removedInternalExports);
  expect(findUnusedExports(restoredFiles, allowedUnusedExports)).toEqual(
    [...removedInternalExports].sort(),
  );
});

test("findUnusedExports detects unused type, interface, and constant exports", () => {
  const sample = new Map<string, string>([
    [
      "src/example.ts",
      [
        "export type UsedType = { id: string };",
        "export type UnusedOptions = { limit: number };",
        "export interface UnusedHandle { stop(): void }",
        "export const UNUSED_LIMIT = 42;",
        "export function usedFn(x: UsedType) { return x.id; }",
      ].join("\n"),
    ],
    [
      "src/consumer.ts",
      'import { type UsedType, usedFn } from "./example";\nexport const run = (x: UsedType) => usedFn(x);\n',
    ],
    ["src/consumer.test.ts", 'import { run } from "./consumer";\nvoid run({ id: "1" });\n'],
  ]);

  expect(findUnusedExports(sample)).toEqual([
    "src/example.ts:UNUSED_LIMIT",
    "src/example.ts:UnusedHandle",
    "src/example.ts:UnusedOptions",
  ]);
});
