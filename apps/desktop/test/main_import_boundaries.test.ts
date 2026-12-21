// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript-ast';
import { expect, it } from 'vitest';

const root = resolve(__dirname, '../src/main');
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}
const imports = files(root).flatMap((path) => {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const result: Array<{ source: string; target: string; dynamic: boolean }> = [];
  const add = (specifier: ts.Expression, dynamic: boolean) => {
    if (ts.isStringLiteral(specifier) && specifier.text.startsWith('.'))
      result.push({
        source: path,
        target: resolve(dirname(path), specifier.text).replace(/\.ts$/, ''),
        dynamic,
      });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const onlyTypes =
        clause?.isTypeOnly ||
        (!clause?.name &&
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.every((element) => element.isTypeOnly));
      if (!onlyTypes) add(node.moduleSpecifier, false);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      add(node.moduleSpecifier, false);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0]
    ) {
      add(node.arguments[0], true);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return result;
});

it.each([
  { name: 'voice', dynamic: true, dynamicSources: [] },
  { name: 'mcp/openai_tools', dynamic: false, dynamicSources: [] },
  { name: 'capture_session', dynamic: false, dynamicSources: [] },
  { name: 'online_transcribe', dynamic: false, dynamicSources: [] },
  { name: 'media_protocol', dynamic: false, dynamicSources: [] },
  { name: 'protocol_asset_url', dynamic: false, dynamicSources: [] },
])('主进程 $name 统一加载方式，不再产生无效动态导入', ({ name, dynamic, dynamicSources }) => {
  const consumers = imports.filter((entry) => entry.target === resolve(root, name));
  expect(consumers.length).toBeGreaterThan(0);
  const exceptions = new Set(dynamicSources.map((source) => resolve(root, source)));
  for (const source of exceptions) {
    expect(consumers.filter((entry) => entry.source === source && entry.dynamic)).toHaveLength(1);
  }
  if (exceptions.size > 0) expect(consumers.some((entry) => !entry.dynamic)).toBe(true);
  expect(
    consumers.filter((entry) => entry.dynamic !== (exceptions.has(entry.source) || dynamic)),
  ).toEqual([]);
});
