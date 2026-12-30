import type { Database } from "bun:sqlite";
import type ts from "typescript";
import { fingerprint } from "./review/receipts";
import type { Patch } from "./review-patch";

export type Regression = {
  head: string;
  reason: string;
  path?: string;
  baseline: string[];
  pythonEvidence?: true | 2;
  inlineEvidence?: true;
  interactionEvidence?: true;
  reminded?: boolean;
};

export type RegressionContext = Pick<Regression, "head" | "reason" | "path"> & {
  checks: string[];
  withdrawnTests?: string[];
};

// The repair survives restarts and changes of base. Keep the prior snapshot
// available for a refused send on the same head, without storing source code.
export class LoopRegressions {
  private read;
  private save;
  constructor(db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS loop_regressions(
      subject TEXT NOT NULL, sha TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(subject,sha))`);
    this.read = db.query<{ data: string }, [string, string]>(
      "SELECT data FROM loop_regressions WHERE subject=? AND sha!=? ORDER BY rowid DESC LIMIT 1",
    );
    this.save = db.query("INSERT OR IGNORE INTO loop_regressions VALUES(?,?,?)");
  }
  prior(subject: string, sha: string) {
    const row = this.read.get(subject, sha);
    return row ? (JSON.parse(row.data) as Regression) : undefined;
  }
  remember(subject: string, sha: string, regression: Regression) {
    this.save.run(subject, sha, JSON.stringify(regression));
  }
}

export const regressionRequest =
  "Agregá o reforzá una prueba de regresión con una aserción, una regla de lint o una validación estática automatizada en las rutas permitidas. Comprobá que detecte el fallo original y pase con la corrección. Usá los controles habituales del proyecto, sin debilitarlos. Si tenés que retirar cambios ajenos en pruebas, restaurá los controles de develop y cubrí el comportamiento de la tarea original. Evitá pruebas que solo inspeccionan tiempos límite. Una explicación en texto no alcanza.";

const tests =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|_test\.py$/;
const validators = /(?:^|\/)(?:check|validate|verify|lint)(?:[._-]|[A-Z])/;
const lint = /(?:^|\/)(?:biome\.jsonc?|\.eslintrc(?:\.json)?)$/;

// Only inspect complete statements visible together in one hunk. Keep the
// old assert hashes intact so stored diagnoses remain comparable.
function pythonEvidence(text: string) {
  const code = text
    .replace(/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/g, "\n")
    .replace(/#.*$/gm, "");
  const found = new Set<string>();
  const sets = new Map<string, string[]>();
  for (const [, name, body] of code.matchAll(/^(EXPECTED_\w+)\s*=\s*\{([^{}]*)\}[ \t]*$/gm)) {
    const values = body
      .trim()
      .replace(/,$/, "")
      .split(",")
      .map((s) => s.trim());
    if (values.every((s) => /^(?:"\w+"|'\w+')$/.test(s)))
      sets.set(
        name,
        values.map((s) => s.slice(1, -1)),
      );
  }
  // Fingerprint each required member so order, duplicates and removals
  // cannot masquerade as additional coverage.
  const seen = new Set<string>();
  for (const [, actual, name] of code.matchAll(
    /^[ \t]+assert[ \t]+(\w+)[ \t]*==[ \t]*(EXPECTED_\w+)[ \t]*$/gm,
  )) {
    if (actual === name || seen.has(name)) continue;
    seen.add(name);
    for (const member of sets.get(name) ?? []) found.add("python-set:" + name + ":" + member);
  }

  let testBody = false;
  let decorated = false;
  const lines = code.split("\n").filter((line) => line.trim());
  for (const [i, line] of lines.entries()) {
    if (/^\S/.test(line)) {
      testBody = !decorated && /^def test_\w+\(/.test(line);
      decorated = line.startsWith("@");
    }
    if (!testBody) continue;
    // Never interpret a pattern from a PR. Only plain text and escaped
    // periods can supply a literal message for the same exception and call.
    const match =
      /^([ \t]+)with\s+pytest\.raises\(\s*([\w.]+)\s*(?:,\s*match\s*=\s*r?(["'])([\w -]+(?:\\\.[\w -]+)*)\3\s*)?\)\s*:\s*$/.exec(
        line,
      );
    const next = lines[i + 1];
    if (!match || !next?.startsWith(match[1]) || next.search(/\S/) <= match[1].length) continue;
    const call = next.trim();
    if (!/^[a-zA-Z_]\w*(?:\.\w+)*\([\w., \t]*\)$/.test(call)) continue;
    const key = "pytest-raises:" + match[2] + ":" + call;
    found.add(key);
    if (match[4]?.trim()) found.add(key + ":match:" + fingerprint(match[4]));
  }
  return found;
}

// An enabled table test may exercise a new input without changing the
// expectation. Match only an explicit action on the object later asserted
// in the same straight-line callback. Never evaluate the test or its data.
function interactionInputs(
  syntax: typeof ts,
  check: ts.Node,
  actual: ts.Expression,
  assertion: string,
  record: (key: string) => void,
) {
  if (!syntax.isIdentifier(actual) || !syntax.isExpressionStatement(check.parent)) return;
  const block = check.parent.parent;
  if (!syntax.isBlock(block) || block.statements.length > 100) return;
  const callback = block.parent;
  if (!syntax.isArrowFunction(callback) && !syntax.isFunctionExpression(callback)) return;
  const test = callback.parent;
  if (
    !syntax.isCallExpression(test) ||
    test.arguments.length !== 2 ||
    test.arguments[1] !== callback ||
    !syntax.isStringLiteralLike(test.arguments[0]) ||
    !syntax.isExpressionStatement(test.parent) ||
    !test.getText().trimEnd().endsWith(")") ||
    !block.getText().trimEnd().endsWith("}") ||
    callback.parameters.length !== 1
  )
    return;
  const parameter = callback.parameters[0];
  const table = test.expression;
  if (
    !syntax.isIdentifier(parameter.name) ||
    parameter.initializer ||
    parameter.dotDotDotToken ||
    !syntax.isCallExpression(table) ||
    !/^(it|test)\.each$/.test(table.expression.getText()) ||
    table.arguments.length !== 1
  )
    return;
  const input = table.arguments[0];
  const rows = syntax.isAsExpression(input) ? input.expression : input;
  if (
    !syntax.isArrayLiteralExpression(rows) ||
    rows.elements.length > 32 ||
    !rows.elements.every(syntax.isStringLiteral)
  )
    return;
  const param = parameter.name.text;
  if (param === actual.text) return;
  const actions: string[] = [];
  for (const statement of block.statements) {
    if (statement === check.parent) break;
    if (syntax.isVariableStatement(statement)) continue;
    if (!syntax.isExpressionStatement(statement)) return;
    const call = statement.expression;
    if (
      !syntax.isCallExpression(call) ||
      !syntax.isIdentifier(call.expression) ||
      call.arguments.length < 2 ||
      call.arguments[0].getText() !== actual.text
    )
      continue;
    const args = call.arguments.slice(1);
    if (
      !args.some((a) => syntax.isIdentifier(a) && a.text === param) ||
      !args.every(
        (a) => syntax.isLiteralExpression(a) || (syntax.isIdentifier(a) && a.text === param),
      )
    )
      continue;
    actions.push(
      fingerprint(
        call.expression.text,
        args.map((a) => (syntax.isIdentifier(a) ? null : a.getText())),
      ),
    );
  }
  for (const action of actions)
    for (const row of rows.elements)
      record(fingerprint("interaction", action, row.text, assertion.replace(/\s+/g, "")));
}

async function checks(path: string, text: string, interaction: (hash: string) => void) {
  if (lint.test(path))
    return [...text.matchAll(/^\s*"([\w@/.-]+)"\s*:\s*(?:"error"|2)\s*,?\s*$/gm)].map(
      (match) => match[1],
    );
  const validator = validators.test(path);
  if (!validator && !tests.test(path)) return [];
  if (path.endsWith(".py"))
    return text
      .split("\n")
      .map((s) => s.split("#", 1)[0].trim())
      .filter((s) => /^(?:assert\s+(?!True$)\S|self\.assert\w+\s*\()/.test(s));
  if (!/\.[cm]?[jt]sx?$/.test(path) || !text.trim()) return [];

  // Parse only the screened patch. Never load or execute project modules.
  const { default: syntax } = await import("typescript");
  const file = syntax.createSourceFile(path, text, syntax.ScriptTarget.Latest, true);
  const printer = syntax.createPrinter({ removeComments: true });
  const found: string[] = [];
  function capture(check: ts.Node, actual?: ts.Expression) {
    if (
      !actual ||
      syntax.isLiteralExpression(actual) ||
      actual.kind === syntax.SyntaxKind.TrueKeyword ||
      actual.kind === syntax.SyntaxKind.FalseKeyword ||
      actual.kind === syntax.SyntaxKind.NullKeyword
    )
      return;
    const assertion = printer.printNode(syntax.EmitHint.Unspecified, check, file);
    found.push(assertion);
    if (tests.test(path) && syntax.isCallExpression(check) && assertion.startsWith("expect("))
      interactionInputs(syntax, check, actual, assertion, interaction);
  }
  function visit(node: ts.Node) {
    let failure = syntax.isThrowStatement(node);
    if (syntax.isCallExpression(node)) {
      let target = node.expression;
      const name = target.getText(file);
      if (/^(?:x(?:it|test|describe)|(?:test|it|describe)\.(?:skip|todo|only|fixme))\b/.test(name))
        return;
      if (/^assert(?:\.\w+)?$/.test(name)) capture(node, node.arguments[0]);
      if (syntax.isPropertyAccessExpression(target) && target.name.text.startsWith("to")) {
        while (syntax.isPropertyAccessExpression(target)) target = target.expression;
        if (
          syntax.isCallExpression(target) &&
          /^expect(?:TypeOf)?$/.test(target.expression.getText(file))
        )
          capture(node, target.arguments[0]);
      }
      failure = name === "process.exit" && node.arguments[0]?.getText(file) === "1";
    }
    if (validator && failure) {
      const branch = syntax.findAncestor(node, syntax.isIfStatement);
      if (branch) capture(branch.expression, branch.expression);
    }
    syntax.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

// Only the first line of the file can establish this candidate. A rule
// in a later hunk could be quoted text. Keep imports separate so an edit
// that merely removes or reorders restrictions cannot earn credit.
function inlineImports(line: string) {
  const options = /^\/\*\s*eslint\s+no-restricted-imports:\s*(\[.*\])\s*\*\/\s*$/.exec(line)?.[1];
  if (!options) return [];
  try {
    const rule = JSON.parse(options);
    if (!Array.isArray(rule) || rule.length !== 2 || rule[0] !== "error") return [];
    const paths = rule[1]?.paths;
    if (
      !Array.isArray(paths) ||
      Object.keys(rule[1]).length !== 1 ||
      !paths.every((p) => typeof p === "string" && /^[a-zA-Z0-9@._:/-]+$/.test(p))
    )
      return [];
    if (JSON.stringify(rule) !== options.replace(/\s/g, "")) return [];
    return paths.map((p: string) => "eslint:no-restricted-imports:" + p);
  } catch {
    return [];
  }
}

export async function regressionChecks(files: Patch[]) {
  const before = new Set<string>();
  const after = new Map<string, string>();
  const expanded = new Set<string>();
  const inline = new Set<string>();
  const interactions = new Set<string>();
  const key = (value: string) => fingerprint(value.replace(/\s+/g, ""));
  for (const { filename, patch } of files) {
    if (tests.test(filename) && /\.[cm]?[jt]sx?$/.test(filename)) {
      const first = /^@@ -\d+(?:,\d+)? \+1(?:,\d+)? @@[^\n]*\n(?:-[^\n]*\n)*\+([^\n]+)/.exec(patch);
      for (const removed of patch.matchAll(/^-(.*eslint.*)$/gm))
        for (const check of inlineImports(removed[1].trim())) before.add(key(check));
      if (first && !/^[+ ].*eslint-disable/m.test(patch)) {
        for (const check of inlineImports(first[1])) {
          const hash = key(check);
          inline.add(hash);
          after.set(hash, filename);
        }
      }
    }
    // Keep hunk context for multiline assertions, but never join code
    // across gaps, use target-branch edits or count a moved assertion.
    for (const hunk of patch.split(/^@@ .*$/m)) {
      const lines = hunk.split("\n");
      const side = (sign: string) =>
        lines
          .filter((s) => s[0] === sign || s[0] === " ")
          .map((s) => s.slice(1))
          .join("\n");
      const removed = side("-");
      const added = side("+");
      for (const check of await checks(filename, removed, (hash) => before.add(hash)))
        before.add(key(check));
      const additions = await checks(filename, added, (hash) => {
        after.set(hash, filename);
        interactions.add(hash);
      });
      for (const check of additions) after.set(key(check), filename);
      if (tests.test(filename) && filename.endsWith(".py")) {
        for (const check of pythonEvidence(removed)) before.add(key(check));
        for (const check of pythonEvidence(added)) {
          const hash = key(check);
          after.set(hash, filename);
          expanded.add(hash);
        }
      }
    }
  }
  return [...after]
    .filter(([hash]) => !before.has(hash))
    .map(([hash, path]) => ({
      hash,
      path,
      expanded: expanded.has(hash),
      inline: inline.has(hash),
      interaction: interactions.has(hash),
    }));
}

export const originalCoverage =
  "La edición de la prueba ya se retiró. Conservá los controles de develop y agregá o reforzá una prueba funcional del comportamiento solicitado en la tarea original.";

export async function withdrawnTests(
  files: Pick<Patch, "filename" | "previous_filename">[],
  head: string,
  context: Pick<Regression, "path" | "head">,
  rejectedFiles?: (sha: string, kind: "python" | "inline") => Promise<Patch[]>,
) {
  // The reviewer cannot see a test edit that disappeared from the proposal.
  // Only report screened modifications from the diagnosed revision. They
  // never count towards checks, the baseline or an inline-rule recheck.
  if (
    context?.path &&
    context.head !== head &&
    tests.test(context.path) &&
    /\.(?:py|[cm]?[jt]sx?)$/.test(context.path) &&
    rejectedFiles
  ) {
    const touched = new Set(files.flatMap((f) => [f.filename, f.previous_filename]));
    if (!touched.has(context.path)) {
      const old = await rejectedFiles(
        context.head,
        context.path.endsWith(".py") ? "python" : "inline",
      );
      const withdrawn = old
        .filter(
          (f) =>
            f.status === "modified" &&
            !f.previous_filename &&
            tests.test(f.filename) &&
            !touched.has(f.filename) &&
            f.additions + f.deletions > 0,
        )
        .map((f) => f.filename);
      if (withdrawn.includes(context.path)) return withdrawn;
    }
  }
}

// Only the reviewer can establish relevance to the reported behavior.
// Supply candidate paths and the original diagnosis, never the stored hashes.
export async function regressionReview(
  files: Patch[],
  head: string,
  prior?: Regression,
  rejectedFiles?: (sha: string, kind: "python" | "inline") => Promise<Patch[]>,
) {
  const candidates = prior ? await regressionChecks(files) : undefined;
  const baseline = new Set(prior?.baseline);
  // The first Python detector missed raises(..., match=...). Reconstruct
  // the missing fingerprints from the original diagnosis, never a reminder.
  let upgraded = !prior || prior.pythonEvidence === 2;
  if (prior && !upgraded && rejectedFiles && candidates?.some((c) => c.expanded)) {
    const old = await regressionChecks(await rejectedFiles(prior.head, "python"));
    for (const c of old) if (c.expanded) baseline.add(c.hash);
    upgraded = true;
  }
  let inlineReady = !prior || !!prior.inlineEvidence;
  let interactionsReady = !prior || !!prior.interactionEvidence;
  if (
    prior &&
    rejectedFiles &&
    candidates?.some((c) => (c.inline && !inlineReady) || (c.interaction && !interactionsReady))
  ) {
    const old = await regressionChecks(await rejectedFiles(prior.head, "inline"));
    for (const c of old) if (c.inline || c.interaction) baseline.add(c.hash);
    inlineReady = true;
    interactionsReady = true;
  }
  const added = candidates?.filter(
    (c) =>
      (!c.expanded || upgraded) &&
      (!c.inline || inlineReady) &&
      (!c.interaction || interactionsReady) &&
      !baseline.has(c.hash),
  );
  // A same-commit recheck is narrower than a review of a new commit.
  // The evidence must be a kind the old detector missed, in the diagnosed
  // test itself or in the sibling test for the diagnosed component.
  const component = (path: string) => path.replace(/(?:\.(?:test|spec))?\.[cm]?[jt]sx?$/, "");
  const missedEvidence = added?.some((c) =>
    c.inline
      ? !prior?.inlineEvidence && c.path === prior?.path
      : c.interaction &&
        !prior?.interactionEvidence &&
        prior?.path &&
        (c.path === prior.path ||
          (/\.[cm]?[jt]sx?$/.test(prior.path) &&
            /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(c.path) &&
            component(c.path) === component(prior.path))),
  );
  const paths = added?.map((c) => c.path);
  const context: RegressionContext | undefined = prior && {
    head: prior.head,
    reason: prior.reason,
    path: prior.path,
    checks: [...new Set(paths)],
  };
  if (context) {
    const withdrawn = await withdrawnTests(files, head, context, rejectedFiles);
    if (withdrawn) context.withdrawnTests = withdrawn;
  }
  const defect = async (reason: string, path?: string): Promise<Regression> => {
    for (const check of candidates ?? (await regressionChecks(files))) baseline.add(check.hash);
    return {
      head,
      reason,
      path,
      baseline: [...baseline],
      ...(upgraded && { pythonEvidence: 2 as const }),
      ...(inlineReady && { inlineEvidence: true }),
      ...(interactionsReady && { interactionEvidence: true }),
    };
  };
  return { context, defect, missedEvidence };
}
