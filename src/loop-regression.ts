import type { Database } from "bun:sqlite";
import type ts from "typescript";
import { fingerprint } from "./loop-effects";
import type { Patch } from "./review-patch";

export type Regression = {
  head: string;
  reason: string;
  path?: string;
  baseline: string[];
  reminded?: boolean;
};

export type RegressionContext = Pick<Regression, "head" | "reason" | "path"> & { checks: string[] };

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
  "Agregá o reforzá una prueba de regresión con una aserción, una regla de lint o una validación estática automatizada en las rutas permitidas. Comprobá que detecte el fallo original y pase con la corrección. Usá los controles habituales del proyecto, sin debilitarlos. Una explicación en texto no alcanza.";

const tests =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|_test\.py$/;
const validators = /(?:^|\/)(?:check|validate|verify|lint)(?:[._-]|[A-Z])/;
const lint = /(?:^|\/)(?:biome\.jsonc?|\.eslintrc(?:\.json)?)$/;

async function checks(path: string, text: string) {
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
    found.push(printer.printNode(syntax.EmitHint.Unspecified, check, file));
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

export async function regressionChecks(files: Patch[]) {
  const before = new Set<string>();
  const after = new Map<string, string>();
  const key = (value: string) => fingerprint(value.replace(/\s+/g, ""));
  for (const { filename, patch } of files) {
    // Keep hunk context for multiline assertions, but never join code
    // across gaps, use target-branch edits or count a moved assertion.
    for (const hunk of patch.split(/^@@ .*$/m)) {
      const lines = hunk.split("\n");
      const side = (sign: string) =>
        lines
          .filter((s) => s[0] === sign || s[0] === " ")
          .map((s) => s.slice(1))
          .join("\n");
      for (const check of await checks(filename, side("-"))) before.add(key(check));
      for (const check of await checks(filename, side("+"))) after.set(key(check), filename);
    }
  }
  return [...after].filter(([hash]) => !before.has(hash)).map(([hash, path]) => ({ hash, path }));
}

// Only the reviewer can establish relevance to the reported behavior.
// Supply candidate paths and the original diagnosis, never the stored hashes.
export async function regressionReview(files: Patch[], head: string, prior?: Regression) {
  const candidates = prior ? await regressionChecks(files) : undefined;
  const baseline = new Set(prior?.baseline);
  const paths = candidates?.filter((c) => !baseline.has(c.hash)).map((c) => c.path);
  const context: RegressionContext | undefined = prior && {
    head: prior.head,
    reason: prior.reason,
    path: prior.path,
    checks: [...new Set(paths)],
  };
  const defect = async (reason: string, path?: string): Promise<Regression> => {
    for (const check of candidates ?? (await regressionChecks(files))) baseline.add(check.hash);
    return { head, reason, path, baseline: [...baseline] };
  };
  return { context, defect };
}
