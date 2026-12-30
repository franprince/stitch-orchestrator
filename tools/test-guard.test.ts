import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";

const root = join(import.meta.dir, "..");
const scan = (pattern: string) =>
  ["src", "tools"].flatMap((dir) =>
    [...new Bun.Glob(dir + pattern).scanSync({ cwd: root })].map((path) =>
      path.replaceAll("\\", "/"),
    ),
  );
const testDirs = [".", ...new Set(scan("/**/*.test.ts").map((path) => dirname(path)))].sort();

// Fixtures run in a copy of the guard and its configuration, away from the
// repository's .env. The .env here holds dummies only.
const dummies = [
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "SPOTY_STATS_OPUS_ROUTINE_ID",
  "SPOTY_STATS_OPUS_ROUTINE_TOKEN",
];
let sandbox: string;
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "test-guard-"));
  for (const path of ["tools/test-guard.ts", ...testDirs.map((dir) => join(dir, "bunfig.toml"))]) {
    mkdirSync(dirname(join(sandbox, path)), { recursive: true });
    cpSync(join(root, path), join(sandbox, path));
  }
  for (const dir of testDirs)
    writeFileSync(join(sandbox, dir, ".env"), dummies.map((name) => name + "=dummy\n").join(""));
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

function run(body: string, dir = ".", env: Record<string, string> = {}) {
  const file = join(sandbox, dir, "fixture.test.ts");
  writeFileSync(
    file,
    `import { afterAll, expect, test } from "bun:test";\ntest("fixture", async () => {${body}});\n`,
  );
  try {
    const proc = Bun.spawnSync([process.execPath, "test", file], {
      cwd: join(sandbox, dir),
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = Bun.stripANSI(proc.stdout.toString() + proc.stderr.toString());
    return { code: proc.exitCode, output };
  } finally {
    rmSync(file);
  }
}

// The .invalid domain never resolves, so a broken guard still reaches nobody.
const outside = "https://outside.invalid/private-path";

test.each(testDirs)(
  "bun test started in %s blocks outside fetches and drops .env credentials",
  (dir) => {
    const failing = run(`await fetch("${outside}");`, dir);
    expect(failing.code).not.toBe(0);
    expect(failing.output).toContain(
      "Blocked outside request from a test: https://outside.invalid\n",
    );
    const passing = run(
      `expect(${JSON.stringify(dummies)}.filter((name) => name in process.env)).toEqual([]);`,
      dir,
    );
    expect(passing.output).toContain("1 pass");
    expect(passing.code).toBe(0);
  },
);

test("the error is readable when colors are forced", () => {
  const { code, output } = run(`await fetch("${outside}");`, ".", { FORCE_COLOR: "1" });
  expect(code).not.toBe(0);
  expect(output).toContain("Blocked outside request from a test: https://outside.invalid\n");
});

test("an outside fetch fails the test even when the caller swallows the error", () => {
  const { code, output } = run(`await fetch("${outside}").catch(() => {});`);
  expect(code).not.toBe(0);
  expect(output).toContain("Blocked: https://outside.invalid");
});

test("an outside fetch started after the test still fails the run", () => {
  const { code, output } = run(`afterAll(() => { fetch("${outside}").catch(() => {}); });`);
  expect(code).not.toBe(0);
  expect(output).toContain("Blocked: https://outside.invalid");
});

test("local requests still work", () => {
  const { code, output } = run(`
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      expect(await (await fetch("http://127.0.0.1:" + server.port)).text()).toBe("ok");
    } finally {
      server.stop(true);
    }`);
  expect(output).toContain("1 pass");
  expect(code).toBe(0);
});

// Bun.fetch is read-only, so the guard cannot wrap it. Report every way to get
// it, from the Bun global or the "bun" module, so code uses the global fetch.
function bunFetches(path: string, text: string) {
  if (!text.includes("fetch") || !/\bBun\b|["'`]bun["'`]/.test(text)) return [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const aliases = new Set(["Bun"]);
  const found: string[] = [];
  const isText = (node: ts.Node | undefined, value: string) =>
    !!node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === value;
  const unwrap = (node: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAwaitExpression(node)
      ? unwrap(node.expression)
      : node;
  const isBun = (raw: ts.Expression): boolean => {
    const node = unwrap(raw);
    if (ts.isIdentifier(node)) return aliases.has(node.text);
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "Bun";
    if (ts.isElementAccessExpression(node)) return isText(node.argumentExpression, "Bun");
    return (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        isText(node.expression, "require")) &&
      isText(node.arguments[0], "bun")
    );
  };
  const report = (node: ts.Node) =>
    found.push(path + ":" + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1));
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isText(node.moduleSpecifier, "bun")) {
      const clause = node.importClause;
      if (clause?.name) aliases.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) aliases.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings))
        for (const item of bindings.elements)
          if (isText(item.propertyName ?? item.name, "fetch")) report(item);
    } else if (ts.isExportDeclaration(node) && isText(node.moduleSpecifier, "bun")) {
      const clause = node.exportClause;
      if (!clause || !ts.isNamedExports(clause)) report(node);
      else
        for (const item of clause.elements)
          if (isText(item.propertyName ?? item.name, "fetch")) report(item);
    } else if (ts.isVariableDeclaration(node) && node.initializer && isBun(node.initializer)) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      else
        for (const item of node.name.elements)
          if (ts.isBindingElement(item) && isText(item.propertyName ?? item.name, "fetch"))
            report(item);
    } else if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "fetch" && isBun(node.expression)) report(node);
    } else if (ts.isElementAccessExpression(node)) {
      if (isText(node.argumentExpression, "fetch") && isBun(node.expression)) report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test.each([
  "Bun.fetch(url);",
  'Bun["fetch"](url);',
  "globalThis.Bun.fetch(url);",
  "(Bun as any).fetch(url);",
  "const { fetch: request } = Bun;",
  "const runtime = Bun; runtime.fetch(url);",
  'import { fetch } from "bun";',
  'import { fetch as request } from "bun";',
  'import * as bun from "bun"; bun.fetch(url);',
  'export { fetch } from "bun";',
  '(await import("bun")).fetch(url);',
  'const { fetch } = require("bun");',
])("the static check reports %s", (code) => {
  expect(bunFetches("sample.ts", code)).toEqual(["sample.ts:1"]);
});

test("the static check allows the global fetch and Bun.serve handlers", () => {
  const code = 'import { spawn } from "bun"; fetch(url); Bun.serve({ fetch: () => reply });';
  expect(bunFetches("sample.ts", code)).toEqual([]);
});

test("repository code uses only the global fetch", () => {
  const files = ["preview.ts", ...scan("/**/*.ts")];
  expect(files.length).toBeGreaterThan(100);
  expect(files.flatMap((path) => bunFetches(path, readFileSync(join(root, path), "utf8")))).toEqual(
    [],
  );
});
