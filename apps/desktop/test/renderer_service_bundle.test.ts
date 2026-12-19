// @vitest-environment node
import { expect, it } from 'vitest';
import { buildSync } from 'esbuild';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript-ast';

it('渲染层不从服务端总入口导入运行时值，助手默认参数可独立打入浏览器', () => {
  const root = fileURLToPath(new URL('../src/renderer/src', import.meta.url));
  const violations: string[] = [];
  function visit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.tsx?$/.test(path)) {
        const source = ts.createSourceFile(
          path,
          readFileSync(path, 'utf8'),
          ts.ScriptTarget.Latest,
        );
        for (const node of source.statements) {
          if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
          if (node.moduleSpecifier.text !== '@weq/service') continue;
          const clause = node.importClause;
          if (clause?.isTypeOnly) continue;
          const bindings = clause?.namedBindings;
          if (
            !clause?.name &&
            bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.every((item) => item.isTypeOnly)
          )
            continue;
          violations.push(path.slice(root.length + 1));
        }
      }
    }
  }
  visit(root);
  expect(violations).toEqual([]);
  const result = buildSync({
    stdin: {
      contents: "export { DEFAULT_ASSISTANT_SEND_MODE } from '@weq/service/assistant-config';",
      resolveDir: root,
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    metafile: true,
  });
  expect(Object.keys(result.metafile!.inputs).filter((path) => path !== '<stdin>')).toEqual([
    expect.stringContaining('account/assistant_config.ts'),
  ]);
});

it('识别优先级默认值可独立打入浏览器，不引入服务端总入口', () => {
  const root = fileURLToPath(new URL('../src/renderer/src', import.meta.url));
  const result = buildSync({
    stdin: {
      contents:
        "export { DEFAULT_RECOGNITION_PRIORITIES } from '@weq/service/recognition-priority';",
      resolveDir: root,
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    metafile: true,
  });
  expect(Object.keys(result.metafile!.inputs).filter((path) => path !== '<stdin>')).toEqual([
    expect.stringContaining('common/recognition_priority.ts'),
  ]);
});

it('AI 隐私策略可独立打入浏览器，不引入服务端总入口', () => {
  const root = fileURLToPath(new URL('../src/renderer/src', import.meta.url));
  const result = buildSync({
    stdin: {
      contents: "export { resolveAiDisplayName } from '@weq/service/ai-privacy';",
      resolveDir: root,
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    metafile: true,
  });
  expect(Object.keys(result.metafile!.inputs).filter((path) => path !== '<stdin>')).toEqual([
    expect.stringContaining('common/ai_privacy.ts'),
  ]);
});
