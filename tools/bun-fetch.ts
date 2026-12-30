import type ts from "typescript";

// Cheap filter: the "bun" module, or Bun used for anything except a member other than fetch.
const candidate = /["'`]bun["'`]|\bBun\b(?!\s*\.\s*(?!fetch\b)[A-Za-z$])/;

// Bun.fetch is read-only, so the test guard cannot wrap it. Report every way to
// get it, from the Bun global or the "bun" module, so code uses the global fetch.
export function bunFetches(path: string, text: string) {
  if (!text.includes("fetch") || !candidate.test(text)) return [];
  // Load the compiler only for the few files that need parsing.
  const ts = require("typescript") as typeof import("typescript");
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
