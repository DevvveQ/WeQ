import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildVitestArgs,
  evaluatePhase3Skip,
  groupStepsByPhase,
  isBiomeTarget,
  isTypecheckTarget,
  parseCliArgs,
  planFastChecks,
  resolveTestConcurrency,
  resolveVitestWorkers,
} from './ci-fast.mjs';

test('isBiomeTarget 只匹配主仓受支持文件，跳过子模块', () => {
  assert.equal(isBiomeTarget('apps/desktop/src/renderer/src/App.tsx'), true);
  assert.equal(isBiomeTarget('scripts/ci-fast.mjs'), true);
  assert.equal(isBiomeTarget('docs/guide/settings.md'), false);
  assert.equal(isBiomeTarget('vendor/weqbot/packages/control/src/index.ts'), false);
  assert.equal(isBiomeTarget('CHANGELOG.md'), false);
});

test('改动设置注册表与桌面渲染层时精准路由文档契约、desktop-web 类型与单测', () => {
  const steps = planFastChecks(
    [
      'packages/service/src/common/settings_catalog/index.ts',
      'apps/desktop/src/renderer/src/components/settings/SettingsView.tsx',
    ],
    { baseRef: 'origin/dev' },
  );
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('biome'));
  assert.ok(ids.includes('settings-docs'));
  assert.ok(ids.includes('typecheck-packages'));
  assert.ok(ids.includes('typecheck-desktop-web'));
  assert.ok(ids.includes('test-desktop-changed'));
  assert.ok(ids.includes('test-pkg-service'));
});

test('仅改动桌面渲染层时不触发 packages、desktop-node 与 web 类型检查', () => {
  const steps = planFastChecks(['apps/desktop/src/renderer/src/components/chat/ChatPane.tsx'], {
    baseRef: 'origin/dev',
  });
  const ids = steps.map((step) => step.id);
  assert.deepEqual(ids, ['biome', 'typecheck-desktop-web', 'test-desktop-changed']);
});

test('改动子模块指针与 native 版本锚时路由子模块校验与装扮清单校验', () => {
  const steps = planFastChecks(['vendor/weqbot', 'native/pinned.json'], {
    mode: 'push',
    skipTests: true,
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('submodules'));
  assert.ok(ids.includes('feature-docs'));
  assert.ok(ids.includes('dress-manifest'));
  const subStep = steps.find((step) => step.id === 'submodules');
  assert.deepEqual(subStep.args, [
    'scripts/check-submodules.mjs',
    'HEAD',
    '--only',
    'vendor/weqbot',
  ]);
});

test('push 模式下工作区有未提交源码时跳过 vitest --changed 以免误扫在途任务', () => {
  const steps = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'push',
    baseRef: 'origin/dev',
    hasDirtyTrackedSource: true,
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('biome'));
  assert.ok(ids.includes('typecheck-desktop-web'));
  assert.ok(!ids.includes('test-desktop-changed'));
});

test('改动开发脚本与工作流时触发对应脚本单测', () => {
  const steps = planFastChecks(['scripts/dev.mjs', '.github/workflows/ci.yml'], {
    baseRef: 'origin/dev',
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('test-ci-scripts'));
  assert.ok(ids.includes('test-dev-bootstrap'));
});

test('改动普通脚本只运行同名单测，编排与发布脚本才运行整组 test:ci-scripts', () => {
  const scriptTestFiles = new Set([
    'scripts/refresh-qq-client-builds.test.mjs',
    'scripts/publish-aur.test.mjs',
  ]);

  const targeted = planFastChecks(['scripts/refresh-qq-client-builds.mjs'], {
    baseRef: 'origin/dev',
    scriptTestFiles,
  });
  assert.ok(!targeted.some((step) => step.id === 'test-ci-scripts'));
  const targetedStep = targeted.find((step) => step.id === 'test-scripts-targeted');
  assert.ok(targetedStep);
  assert.deepEqual(targetedStep.args, ['--test', 'scripts/refresh-qq-client-builds.test.mjs']);
  assert.deepEqual(
    groupStepsByPhase(targeted).typechecks.map((s) => s.id),
    ['test-scripts-targeted'],
  );

  const testOnly = planFastChecks(['scripts/publish-aur.test.mjs'], {
    baseRef: 'origin/dev',
    scriptTestFiles,
  });
  assert.deepEqual(testOnly.find((step) => step.id === 'test-scripts-targeted')?.args, [
    '--test',
    'scripts/publish-aur.test.mjs',
  ]);

  const noTest = planFastChecks(['scripts/sso_send.ts'], {
    baseRef: 'origin/dev',
    scriptTestFiles,
  });
  assert.ok(!noTest.some((step) => step.id === 'test-ci-scripts'));
  assert.ok(!noTest.some((step) => step.id === 'test-scripts-targeted'));

  for (const fullFile of [
    'scripts/ci-fast.mjs',
    'scripts/affected-tests.mjs',
    'scripts/check-submodules.mjs',
    'scripts/release-control.mjs',
    '.github/workflows/ci.yml',
  ]) {
    const fullSteps = planFastChecks([fullFile], { baseRef: 'origin/dev', scriptTestFiles });
    assert.ok(
      fullSteps.some((step) => step.id === 'test-ci-scripts'),
      `${fullFile} 应触发整组 test-ci-scripts`,
    );
    assert.ok(!fullSteps.some((step) => step.id === 'test-scripts-targeted'));
  }
});

test('push 阶段设置 submodulesVerified 时跳过重复子模块校验但保留其余门禁', () => {
  const pushSteps = planFastChecks(['vendor/weqbot', 'native/pinned.json', 'scripts/ci-fast.mjs'], {
    mode: 'push',
    skipTests: true,
    submodulesVerified: true,
  });
  const pushIds = pushSteps.map((step) => step.id);
  assert.ok(!pushIds.includes('submodules'));
  assert.ok(pushIds.includes('biome'));
  assert.ok(pushIds.includes('feature-docs'));
  assert.ok(pushIds.includes('dress-manifest'));

  const workingSteps = planFastChecks(['vendor/weqbot'], {
    mode: 'working',
    skipTests: true,
    submodulesVerified: true,
  });
  assert.ok(workingSteps.some((step) => step.id === 'submodules'));

  const stagedSteps = planFastChecks(['docs', 'vendor/weqbot', 'scripts/ci-fast.mjs'], {
    mode: 'staged',
    skipTests: true,
  });
  const stagedIds = stagedSteps.map((step) => step.id);
  assert.ok(!stagedIds.includes('submodules'));
  assert.ok(stagedIds.includes('biome'));
  assert.ok(stagedIds.includes('feature-docs'));
});

test('仅改动 packages/* 时检查 web 类型但不连带触发 @weq/web 离线单测', () => {
  const steps = planFastChecks(['packages/network/src/mirrors.mjs'], {
    baseRef: 'origin/dev',
  });
  const ids = steps.map((step) => step.id);
  assert.ok(ids.includes('typecheck-packages'));
  assert.ok(ids.includes('typecheck-web'));
  assert.ok(!ids.includes('test-web'));

  const webSteps = planFastChecks(['apps/web/src/server/http.ts'], {
    baseRef: 'origin/dev',
  });
  const webIds = webSteps.map((step) => step.id);
  assert.ok(webIds.includes('typecheck-web'));
  assert.ok(webIds.includes('test-web'));
});

test('parseCliArgs 支持 --quiet / -q 与组合参数', () => {
  assert.equal(parseCliArgs(['--push', '--skip-tests', '--quiet']).quiet, true);
  assert.equal(parseCliArgs(['--staged', '--skip-typecheck', '--skip-tests']).skipTypecheck, true);
  assert.equal(parseCliArgs(['-q']).quiet, true);
  assert.equal(parseCliArgs(['--push']).quiet, false);
});

test('设置与功能参考页间接依赖文件及 docs 子模块指针变更均能触发对应文档校验', () => {
  for (const file of [
    'packages/service/src/common/contact_card.ts',
    'packages/service/src/common/notification_settings.ts',
    'packages/service/src/common/intent_context.ts',
    'packages/service/src/common/client_preferences.ts',
    'docs',
  ]) {
    const ids = planFastChecks([file], { skipTypecheck: true, skipTests: true }).map((s) => s.id);
    assert.ok(ids.includes('settings-docs'), `${file} 应触发 settings-docs`);
  }

  for (const file of [
    'apps/desktop/src/main/mcp/tools.ts',
    'apps/desktop/src/main/mcp/frontend_capabilities.ts',
    'docs',
  ]) {
    const ids = planFastChecks([file], { skipTypecheck: true, skipTests: true }).map((s) => s.id);
    assert.ok(ids.includes('feature-docs'), `${file} 应触发 feature-docs`);
  }
});

test('--skip-tests 保留增量类型检查，--skip-typecheck 才跳过类型检查', () => {
  const pushSteps = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'push',
    skipTests: true,
  }).map((s) => s.id);
  assert.deepEqual(pushSteps, ['biome', 'typecheck-desktop-web']);

  const commitSteps = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'staged',
    skipTypecheck: true,
    skipTests: true,
  }).map((s) => s.id);
  assert.deepEqual(commitSteps, ['biome']);
});

test('改动发布控制脚本或发布配置时在 push/working 触发秒级 release-gate 校验，staged 与普通改动不触发', () => {
  for (const file of [
    'scripts/release-control.mjs',
    'scripts/set-version.mjs',
    '.github/workflows/release.yml',
    'apps/desktop/electron-builder.yml',
  ]) {
    const pushIds = planFastChecks([file], { mode: 'push', skipTests: true }).map((s) => s.id);
    assert.ok(pushIds.includes('release-gate'), `${file} 在 push 应触发 release-gate`);

    const stagedIds = planFastChecks([file], {
      mode: 'staged',
      skipTypecheck: true,
      skipTests: true,
    }).map((s) => s.id);
    assert.ok(!stagedIds.includes('release-gate'), `${file} 在 staged 不应触发 release-gate`);
  }

  const normalIds = planFastChecks(['apps/desktop/src/renderer/src/App.tsx'], {
    mode: 'push',
    skipTests: true,
  }).map((s) => s.id);
  assert.ok(!normalIds.includes('release-gate'));
});

test('纯样式或图片改动不触发费时的 TypeScript 类型检查，仅保留 Biome 与增量单测', () => {
  assert.equal(isTypecheckTarget('apps/desktop/src/renderer/src/styles/app.css'), false);
  assert.equal(isTypecheckTarget('apps/desktop/src/renderer/src/App.tsx'), true);
  assert.equal(isTypecheckTarget('apps/desktop/tsconfig.web.json'), true);

  const steps = planFastChecks(['apps/desktop/src/renderer/src/styles/app.css'], {
    baseRef: 'origin/dev',
  });
  assert.deepEqual(
    steps.map((s) => s.id),
    ['biome', 'test-desktop-changed'],
  );
});

test('resolveVitestWorkers 与 resolveTestConcurrency 按核数与环境变量动态分配并发', () => {
  assert.equal(resolveVitestWorkers('desktop', {}, 10), 6);
  assert.equal(resolveVitestWorkers('desktop', {}, 8), 4);
  assert.equal(resolveVitestWorkers('service', {}, 10), 6);
  assert.equal(resolveVitestWorkers('desktop', {}, 2), 2);
  assert.equal(resolveVitestWorkers('service', { WEQ_CI_FAST_WORKERS: '3' }, 10), 3);

  assert.equal(resolveTestConcurrency(10), 2);
  assert.equal(resolveTestConcurrency(4), 1);
});

test('groupStepsByPhase 将前置检查、下游类型检查与包单测分阶段并发编排', () => {
  const steps = planFastChecks(
    [
      'packages/service/src/common/settings_catalog/index.ts',
      'apps/desktop/src/main/index.ts',
      'apps/desktop/src/renderer/src/App.tsx',
      'scripts/ci-fast.mjs',
    ],
    { baseRef: 'origin/dev' },
  );
  const phases = groupStepsByPhase(steps);
  assert.deepEqual(
    phases.preflight.map((s) => s.id),
    ['biome', 'settings-docs', 'typecheck-packages'],
  );
  assert.deepEqual(
    phases.typechecks.map((s) => s.id),
    ['typecheck-desktop-node', 'typecheck-desktop-web', 'typecheck-web', 'test-ci-scripts'],
  );
  assert.deepEqual(
    phases.tests.map((s) => s.id),
    ['test-desktop-changed', 'test-pkg-service'],
  );
});

test('parseCliArgs 支持 --deep、--fail-fast / --bail 与 --continue 参数', () => {
  assert.equal(parseCliArgs(['--deep']).deep, true);
  assert.equal(parseCliArgs([]).deep, false);
  assert.equal(parseCliArgs(['--fail-fast']).failFast, true);
  assert.equal(parseCliArgs(['--bail']).failFast, true);
  assert.equal(parseCliArgs(['--continue']).continueOnError, true);
  assert.equal(parseCliArgs(['--no-bail']).continueOnError, true);
});

test('evaluatePhase3Skip 在前置检查或类型检查失败时默认跳过单测，--continue 放行', () => {
  const biomeFail = [{ step: { id: 'biome', name: 'Biome 增量检查' }, result: { ok: false } }];
  const okTypecheck = [
    { step: { id: 'typecheck-desktop-web', name: 'TS web' }, result: { ok: true } },
  ];
  const failTypecheck = [
    { step: { id: 'typecheck-desktop-web', name: 'TS web' }, result: { ok: false } },
  ];

  assert.equal(evaluatePhase3Skip(biomeFail, okTypecheck), '前置检查未通过（Biome 增量检查）');
  assert.equal(evaluatePhase3Skip(biomeFail, okTypecheck, { continueOnError: true }), null);
  assert.equal(evaluatePhase3Skip([], failTypecheck), '类型检查未通过');
  assert.equal(evaluatePhase3Skip([], failTypecheck, { continueOnError: true }), null);
  assert.equal(evaluatePhase3Skip([], okTypecheck), null);
});

test('buildVitestArgs 在非 TTY 下默认追加 --reporter=dot，TTY 下保持默认输出', () => {
  assert.deepEqual(
    buildVitestArgs('/path/vitest.mjs', { files: ['test/a.test.ts'], workers: 6, isTTY: false }),
    [
      '/path/vitest.mjs',
      'run',
      'test/a.test.ts',
      '--maxWorkers=6',
      '--minWorkers=1',
      '--bail=1',
      '--reporter=dot',
    ],
  );
  assert.deepEqual(
    buildVitestArgs('/path/vitest.mjs', { files: ['test/a.test.ts'], workers: 6, isTTY: true }),
    ['/path/vitest.mjs', 'run', 'test/a.test.ts', '--maxWorkers=6', '--minWorkers=1', '--bail=1'],
  );
});

test('packages 类型检查仅在共享配置或 weqbot 变更时扩大至全包，桌面端复用统一 tsconfig', () => {
  const serviceSteps = planFastChecks(['packages/service/src/index.ts'], { skipTests: true });
  const pkgStep = serviceSteps.find((s) => s.id === 'typecheck-packages');
  assert.equal(pkgStep.kind, 'typecheck-packages');
  assert.deepEqual(pkgStep.touchedPackages, ['service']);
  assert.equal(pkgStep.fullPackagesTypecheck, false);

  const webStep = serviceSteps.find((s) => s.id === 'typecheck-desktop-web');
  assert.equal(webStep.kind, 'typecheck-tsc');
  assert.equal(webStep.project, 'apps/desktop/tsconfig.web.json');

  const nodeStep = serviceSteps.find((s) => s.id === 'typecheck-desktop-node');
  assert.equal(nodeStep.kind, 'typecheck-tsc');
  assert.equal(nodeStep.project, 'apps/desktop/tsconfig.node.json');

  const sharedSteps = planFastChecks(['tsconfig.base.json'], { skipTests: true });
  assert.equal(sharedSteps.find((s) => s.id === 'typecheck-packages').fullPackagesTypecheck, true);

  const weqbotSteps = planFastChecks(['vendor/weqbot'], { skipTests: true });
  assert.equal(weqbotSteps.find((s) => s.id === 'typecheck-packages').fullPackagesTypecheck, true);
});
