import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  extractRuntimeSpecifiers,
  resolveAffectedPackageDirs,
  selectAffectedTests,
} from './affected-tests.mjs';

function writeFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

test('extractRuntimeSpecifiers 保留运行时与多行导入，跳过纯类型导入与独立注释', () => {
  const source = [
    '// import { ghost } from "./commented";',
    "import type { Foo } from './type-only';",
    "export type { Bar } from './export-type-only';",
    "import { type OnlyA, type OnlyB } from './all-type-named';",
    'import {',
    '  type MixedType,',
    '  realValue,',
    "} from './mixed-multiline';",
    "export { default as baz } from './reexport';",
    "export * from './star';",
    "import './side-effect.css';",
    'const loaded = await import(',
    "  './dynamic'",
    ');',
    'vi.mock(',
    "  './mocked',",
    '  () => ({}),',
    ');',
    "type Lazy = typeof import('./type-query').Foo;",
    "const glob = 'src/*'; /* keep */ const x = 1;",
    "import { afterGlob } from './after-glob';",
  ].join('\n');

  const specs = new Set(extractRuntimeSpecifiers(source));
  assert.deepEqual(
    [...specs].sort(),
    [
      './after-glob',
      './dynamic',
      './mixed-multiline',
      './mocked',
      './reexport',
      './side-effect.css',
      './star',
    ].sort(),
  );
});

test('resolveAffectedPackageDirs 沿依赖链扩展受影响的 packages/* 并跳过无 typecheck 包', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-affected-pkgs-'));
  try {
    writeFiles(root, {
      'packages/db/package.json': JSON.stringify({
        name: '@weq/db',
        scripts: { typecheck: 'tsc --noEmit' },
      }),
      'packages/service/package.json': JSON.stringify({
        name: '@weq/service',
        dependencies: { '@weq/db': 'workspace:*' },
        scripts: { typecheck: 'tsc --noEmit' },
      }),
      'packages/bot/package.json': JSON.stringify({
        name: '@weq/bot',
        dependencies: { '@weq/service': 'workspace:*' },
        scripts: { typecheck: 'tsc --noEmit' },
      }),
      'packages/codec/package.json': JSON.stringify({
        name: '@weq/codec',
        scripts: { typecheck: 'tsc --noEmit' },
      }),
      'packages/web-runtime/package.json': JSON.stringify({
        name: '@weq/web-runtime',
        dependencies: { '@weq/service': 'workspace:*' },
      }),
    });

    assert.deepEqual(resolveAffectedPackageDirs(root, ['service']), [
      'packages/bot',
      'packages/service',
    ]);
    assert.deepEqual(resolveAffectedPackageDirs(root, ['db']), [
      'packages/bot',
      'packages/db',
      'packages/service',
    ]);
    assert.deepEqual(resolveAffectedPackageDirs(root, ['web-runtime']), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('selectAffectedTests 支持别名、子路径 exports、仅改 exports 与纯样式/删改文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-affected-tests-'));
  try {
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'fixture', private: true }),
      'packages/service/package.json': JSON.stringify({
        name: '@weq/service',
        exports: {
          '.': './src/index.ts',
          './alpha': './src/alpha.ts',
        },
        scripts: { test: 'vitest run' },
      }),
      'packages/service/src/index.ts': "export * from './alpha';\n",
      'packages/service/src/alpha.ts': 'export const alpha = 1;\n',
      'packages/service/src/beta.ts': 'export const beta = 2;\n',
      'packages/service/test/alpha.test.ts': "import { alpha } from '../src/alpha';\n",
      'packages/service/test/beta.test.ts': "import { beta } from '../src/beta';\n",
      'packages/service/test/gamma.test.ts': 'export const gamma = 3;\n',
      'apps/desktop/package.json': JSON.stringify({
        name: '@weq/desktop',
        dependencies: { '@weq/service': 'workspace:*' },
        scripts: { test: 'vitest run' },
      }),
      'apps/desktop/src/renderer/src/lib/helper.ts':
        "import { alpha } from '@weq/service/alpha';\nexport const h = alpha;\n",
      'apps/desktop/src/renderer/src/main.ts': "export { h } from '@renderer/lib/helper';\n",
      'apps/desktop/test/main.test.ts': "import { h } from '../src/renderer/src/main';\n",
      'apps/desktop/test/other.test.ts': 'export const other = 1;\n',
    });

    execFileSync('git', ['-C', root, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com'], {
      stdio: 'ignore',
    });
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-m', 'init'], { stdio: 'ignore' });

    // 1. 仅改动 unimported CSS 文件 -> 0 个受影响测试。
    const cssRes = selectAffectedTests(
      root,
      ['apps/desktop/src/renderer/src/styles/a.css'],
      ['apps/desktop'],
    );
    assert.deepEqual(cssRes.get('apps/desktop'), { mode: 'files', files: [], totalCount: 2 });

    // 2. 改动 packages/service/src/alpha.ts -> 精确命中 alpha.test.ts 和经 @renderer + @weq/service/alpha 依赖的 main.test.ts。
    const alphaRes = selectAffectedTests(
      root,
      ['packages/service/src/alpha.ts'],
      ['apps/desktop', 'packages/service'],
    );
    assert.deepEqual(alphaRes.get('apps/desktop').files, ['test/main.test.ts']);
    assert.deepEqual(alphaRes.get('packages/service').files, ['test/alpha.test.ts']);

    // 3. 仅在 packages/service/package.json 新增 exports 条目 -> 不误触发全包重跑。
    writeFiles(root, {
      'packages/service/package.json': JSON.stringify({
        name: '@weq/service',
        exports: {
          '.': './src/index.ts',
          './alpha': './src/alpha.ts',
          './beta': './src/beta.ts',
        },
        scripts: { test: 'vitest run' },
      }),
    });
    const exportsOnlyRes = selectAffectedTests(
      root,
      ['packages/service/package.json'],
      ['apps/desktop', 'packages/service'],
      { baseRef: 'HEAD' },
    );
    assert.equal(exportsOnlyRes.get('apps/desktop').mode, 'files');
    assert.deepEqual(exportsOnlyRes.get('apps/desktop').files, []);
    assert.deepEqual(exportsOnlyRes.get('packages/service').files, ['test/beta.test.ts']);

    // 4. 修改依赖字段 -> 安全回退为全包运行。
    writeFiles(root, {
      'packages/service/package.json': JSON.stringify({
        name: '@weq/service',
        dependencies: { zod: '3.0.0' },
        exports: {
          '.': './src/index.ts',
          './alpha': './src/alpha.ts',
          './beta': './src/beta.ts',
        },
        scripts: { test: 'vitest run' },
      }),
    });
    const depsChangedRes = selectAffectedTests(
      root,
      ['packages/service/package.json'],
      ['apps/desktop', 'packages/service'],
      { baseRef: 'HEAD' },
    );
    assert.equal(depsChangedRes.get('apps/desktop').mode, 'all');
    assert.equal(depsChangedRes.get('packages/service').mode, 'all');

    // 5. 仅改根 package.json scripts 不触发全量重跑；改依赖则全部回退全包。
    writeFiles(root, {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        scripts: { check: 'echo ok' },
      }),
    });
    const rootScriptsRes = selectAffectedTests(root, ['package.json'], ['apps/desktop'], {
      baseRef: 'HEAD',
    });
    assert.deepEqual(rootScriptsRes.get('apps/desktop'), {
      mode: 'files',
      files: [],
      totalCount: 2,
    });

    writeFiles(root, {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        dependencies: { ajv: '8.0.0' },
      }),
    });
    const rootDepsRes = selectAffectedTests(root, ['package.json'], ['apps/desktop'], {
      baseRef: 'HEAD',
    });
    assert.equal(rootDepsRes.get('apps/desktop').mode, 'all');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
