import ts from "typescript";
import { readFileSync } from "node:fs";

function property(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
}

function isEnvironment(node: ts.Expression): boolean {
  return ts.isIdentifier(node) ? node.text === "env" : property(node) === "env";
}

export function environmentReads(source: string, fileName: string): Set<string> {
  const names = new Set<string>();
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false);
  function visit(node: ts.Node): void {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        isEnvironment(node.expression)) {
      const name = property(node);
      if (name !== undefined) names.add(name);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && isEnvironment(node.initializer) &&
        ts.isObjectBindingPattern(node.name)) {
      for (const item of node.name.elements) {
        if (item.dotDotDotToken) continue;
        const name = item.propertyName ?? item.name;
        if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) names.add(name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const helper = ts.isIdentifier(node.expression) ? node.expression.text : property(node.expression);
      const key = node.arguments[0];
      if (helper && /env/i.test(helper) && key && ts.isStringLiteralLike(key)) names.add(key.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return names;
}

if (import.meta.main) {
  const names = new Set<string>();
  for (const file of Bun.argv.slice(2)) {
    for (const name of environmentReads(readFileSync(file, "utf8"), file)) names.add(name);
  }
  console.log(JSON.stringify([...names].sort()));
}
