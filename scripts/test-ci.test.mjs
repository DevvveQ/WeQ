import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testSummary } from './test-summary.mjs';
import { fileCosts } from './test-timing-reporter.mjs';
import BalancedSequencer, {
  balancedShards,
  costOf,
} from '../apps/desktop/test/support/ci-sequencer.mjs';

const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
const libraryRequire = createRequire(builderRequire.resolve('app-builder-lib'));
const { load } = libraryRequire('js-yaml');
const workflow = load(
  readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
);
const releaseWorkflow = load(
  readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'),
);
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('安装依赖的 CI 与发布任务先检出文档子模块，匹配冻结锁文件', () => {
  for (const [name, config] of [
    ['CI', workflow],
    ['Release', releaseWorkflow],
  ]) {
    for (const [job, definition] of Object.entries(config.jobs)) {
      const steps = definition.steps ?? [];
      const install = steps.findIndex((step) => /pnpm install/.test(step.run ?? ''));
      if (install < 0) continue;
      const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'));
      assert.ok(checkout >= 0 && checkout < install, `${name}/${job} 先检出源码`);
      assert.equal(steps[checkout].with?.submodules, 'recursive', `${name}/${job}`);
    }
  }
});

test('文档门禁先验证主仓记录的提交可拉取，再初始化子模块', () => {
  const docs = load(
    readFileSync(new URL('../.github/workflows/docs.yml', import.meta.url), 'utf8'),
  );
  const steps = docs.jobs.pointer.steps;
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.notEqual(checkout.with?.submodules, 'recursive');
  const verify = steps.findIndex((step) => step.run === 'node scripts/check-docs-submodule.mjs');
  const initialize = steps.findIndex(
    (step) => step.run === 'git submodule update --init --recursive docs',
  );
  assert.ok(verify >= 0 && initialize > verify);
  const regression = workflow.jobs['test-suites'].steps.find(
    (step) => step.name === 'Check CI orchestration and reports',
  );
  assert.equal(regression.run, 'pnpm run test:ci-scripts');
  assert.match(scripts['test:ci-scripts'], /scripts\/check-docs-submodule\.test\.mjs/);
});

test('真实开发服务集成测试在三平台安装依赖后执行，不混入无依赖启动检查', () => {
  const steps = workflow.jobs['dev-bootstrap'].steps;
  const bootstrap = steps.findIndex(
    (step) => step.name === 'Test dependency-free development bootstrap',
  );
  const install = steps.findIndex((step) => /pnpm install/.test(step.run ?? ''));
  const integration = steps.findIndex(
    (step) => step.name === 'Test development server integration',
  );
  assert.ok(bootstrap >= 0 && install > bootstrap && integration > install);
  assert.equal(steps[bootstrap].run, 'pnpm run test:dev-bootstrap');
  assert.equal(steps[integration].run, 'pnpm run test:dev-integration');
  for (const file of [
    'scripts/dev-web.integration.test.mjs',
    'scripts/dev-electron.integration.test.mjs',
  ]) {
    assert.ok(!scripts['test:dev-bootstrap'].includes(file), `${file} 不属于无依赖检查`);
    assert.ok(scripts['test:dev-integration'].includes(file), `${file} 必须实际执行`);
  }
  assert.equal(steps[install].run, 'pnpm install --frozen-lockfile');
  assert.equal(workflow.jobs['dev-bootstrap'].env.ELECTRON_SKIP_BINARY_DOWNLOAD, '1');
});

test('类型检查合并到单个 runner 顺序覆盖每个包和桌面端两个配置，保留稳定门禁名', () => {
  const typecheck = workflow.jobs.typecheck;
  assert.ok(typecheck);
  assert.equal(workflow.jobs['typecheck-suites'], undefined);
  assert.equal(typecheck['runs-on'], 'ubuntu-latest');
  const checks = typecheck.steps.filter((step) => step.name?.startsWith('Type-check '));
  assert.equal(checks.length, 4);
  assert.deepEqual(
    checks.map((step) => step.run),
    [
      'pnpm --filter @weq/desktop typecheck:node',
      'pnpm --filter @weq/desktop typecheck:web',
      'pnpm --filter @weq/web typecheck',
      "pnpm -r --filter './packages/*' --no-bail typecheck",
    ],
  );
  for (const directory of ['apps', 'packages']) {
    for (const name of readdirSync(new URL(`../${directory}/`, import.meta.url))) {
      let manifest;
      try {
        manifest = JSON.parse(
          readFileSync(new URL(`../${directory}/${name}/package.json`, import.meta.url)),
        );
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
        throw error;
      }
      if (!manifest.scripts?.typecheck) continue;
      if (directory === 'apps') assert.ok(['desktop', 'web'].includes(name), `${name} 未分组`);
      else assert.equal(manifest.scripts.typecheck, 'tsc --noEmit');
    }
  }
});

test('类型缓存按平台和编译配置区分，命中缓存也不能跳过检查', () => {
  const steps = workflow.jobs.typecheck.steps;
  const cache = steps.find((step) => step.uses?.startsWith('actions/cache@'));
  assert.ok(cache);
  const paths = cache.with.path.trim().split('\n');
  assert.deepEqual(paths, ['apps/web/*.tsbuildinfo', 'packages/*/*.tsbuildinfo']);
  const prefix = cache.with['restore-keys'].trim();
  assert.equal(cache.with.key, `${prefix}\${{ github.sha }}`);
  for (const field of ['runner.os', 'runner.arch']) {
    assert.ok(prefix.includes(`\${{ ${field} }}`));
  }
  for (const input of [
    '.node-version',
    'pnpm-lock.yaml',
    'package.json',
    'tsconfig.base.json',
    'apps/*/tsconfig*.json',
    'packages/*/tsconfig*.json',
    'apps/*/package.json',
    'packages/*/package.json',
  ])
    assert.ok(prefix.includes(`'${input}'`), `${input} 必须参与缓存失效`);
  for (const step of steps.filter((step) => step.name?.startsWith('Type-check '))) {
    assert.doesNotMatch(step.if ?? '', /cache|hash|changed/);
  }
});

test('实际 tsc 增量信息不会掩盖依赖修改、删除或编译选项引入的错误', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'weq-typecheck-cache-'));
  try {
    const config = {
      compilerOptions: {
        strict: true,
        incremental: true,
        noEmit: true,
        types: [],
        tsBuildInfoFile: './cache.tsbuildinfo',
      },
      include: ['*.ts'],
    };
    writeFileSync(resolve(root, 'tsconfig.json'), JSON.stringify(config));
    writeFileSync(resolve(root, 'dependency.ts'), 'export const value = 1;');
    writeFileSync(
      resolve(root, 'consumer.ts'),
      "import { value } from './dependency';\nconst n: number = value;",
    );
    const tscBin = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
    const compile = () =>
      spawnSync(process.execPath, [tscBin, '-p', root], {
        encoding: 'utf8',
      });
    assert.equal(compile().status, 0);
    const cached = readFileSync(resolve(root, 'cache.tsbuildinfo'));
    assert.equal(compile().status, 0);
    assert.deepEqual(readFileSync(resolve(root, 'cache.tsbuildinfo')), cached);
    writeFileSync(resolve(root, 'dependency.ts'), 'export const value = "wrong";');
    const changed = compile();
    assert.equal(changed.status, 2);
    assert.match(changed.stdout, /TS2322/);
    rmSync(resolve(root, 'dependency.ts'));
    const deleted = compile();
    assert.equal(deleted.status, 2);
    assert.match(deleted.stdout, /TS2307/);
    writeFileSync(resolve(root, 'dependency.ts'), 'export const value = 1;');
    assert.equal(compile().status, 0);
    config.compilerOptions.noUnusedLocals = true;
    writeFileSync(resolve(root, 'tsconfig.json'), JSON.stringify(config));
    const stricter = compile();
    assert.equal(stricter.status, 2);
    assert.match(stricter.stdout, /TS6133/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装中的 Vitest 与桌面成本分片器覆盖全部真实测试文件且每文件恰好一次', async () => {
  const { BaseSequencer } = await import(desktopRequire.resolve('vitest/node'));
  for (const [directory, count] of [
    ['apps/desktop', 4],
    ['packages/service', 2],
  ]) {
    const root = fileURLToPath(new URL(`../${directory}/`, import.meta.url));
    const files = readdirSync(resolve(root, 'test'), { recursive: true })
      .filter((name) => name.endsWith('.test.ts'))
      .map((name) => ({ moduleId: resolve(root, 'test', name) }));
    assert.ok(files.length > count);
    const assigned = [];
    for (let index = 1; index <= count; index++) {
      const Sequencer = directory === 'apps/desktop' ? BalancedSequencer : BaseSequencer;
      const sequencer = new Sequencer({ config: { root, shard: { index, count } } });
      const shard = await sequencer.shard(files);
      assert.ok(shard.length > 0);
      assigned.push(...shard.map((file) => file.moduleId));
    }
    assert.equal(new Set(assigned).size, assigned.length, `${directory} 不能重复分配`);
    assert.deepEqual(assigned.sort(), files.map((file) => file.moduleId).sort());
  }
});

test('分片稳定、与输入顺序和 checkout 路径无关，新文件及失效权重也完整覆盖', async () => {
  const timings = { a: 10, b: 9, c: 8, d: 7, e: 6, f: 0, g: -1, h: null };
  const files = Object.keys(timings).concat('new');
  const cost = (file) => costOf(file, timings);
  const shards = balancedShards(files, 3, cost, (file) => file);
  assert.deepEqual(
    balancedShards([...files].reverse(), 3, cost, (file) => file),
    shards,
  );
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  assert.equal(new Set(shards.flat()).size, files.length);
  for (const file of ['f', 'g', 'h', 'new']) assert.equal(cost(file), 8);
  assert.equal(costOf('new', {}), 1);
  const loads = shards.map((shard) => shard.reduce((sum, file) => sum + cost(file), 0));
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 10);
  assert.throws(() => balancedShards(files, 0, cost, (file) => file), /正整数/);
  for (const count of [1, 2, 6, 12]) {
    const groups = balancedShards(files, count, cost, (file) => file);
    assert.equal(groups.length, count);
    assert.deepEqual(groups.flat().sort(), [...files].sort());
  }
  const assignments = [];
  for (const root of ['/checkout/a', '/another/checkout']) {
    const sequencer = new BalancedSequencer({ config: { root, shard: { index: 1, count: 6 } } });
    assignments.push(
      (await sequencer.shard(files.map((file) => ({ moduleId: `${root}/${file}` })))).map((file) =>
        sequencer.key(file),
      ),
    );
  }
  assert.deepEqual(...assignments);
  const invalid = new BalancedSequencer({
    config: { root: '/project', shard: { index: 0, count: 6 } },
  });
  await assert.rejects(invalid.shard([]), /越界/);
  assert.deepEqual(
    balancedShards([], 2, cost, (file) => file),
    [[], []],
  );
  const { BaseSequencer } = await import(desktopRequire.resolve('vitest/node'));
  const ctx = {
    config: { root: '/project' },
    cache: {
      getFileTestResults: () => undefined,
      getTestSpecificationResult: () => undefined,
      getFileStats: (key) => ({ size: key.includes('large') ? 20 : 10 }),
    },
  };
  const localFiles = ['small', 'large'].map((name) => ({
    moduleId: `/project/${name}`,
    project: { name: '', config: { sequence: {} } },
  }));
  assert.deepEqual(
    await new BalancedSequencer(ctx).sort(localFiles),
    await new BaseSequencer(ctx).sort(localFiles),
  );
});

test('实测成本基线有效且均衡后最大分片成本不高于原生分片', async (t) => {
  const baseline = JSON.parse(
    readFileSync(new URL('../apps/desktop/test/ci-timings.json', import.meta.url)),
  );
  assert.equal(baseline.version, 1);
  assert.ok(Object.keys(baseline.files).length > 0);
  for (const [file, cost] of Object.entries(baseline.files)) {
    assert.match(file, /^test\/.*\.test\.ts$/);
    assert.ok(Number.isFinite(cost) && cost > 0);
  }
  const { BaseSequencer } = await import(desktopRequire.resolve('vitest/node'));
  const root = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
  const files = readdirSync(resolve(root, 'test'), { recursive: true })
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => ({ moduleId: resolve(root, 'test', name) }));
  const costs = [[], []];
  for (let index = 1; index <= 4; index++) {
    for (const [kind, Sequencer] of [BaseSequencer, BalancedSequencer].entries()) {
      const sequencer = new Sequencer({ config: { root, shard: { index, count: 4 } } });
      const assigned = await sequencer.shard(files);
      costs[kind].push(
        assigned.reduce(
          (sum, file) => sum + costOf(file.moduleId.slice(root.length).replaceAll('\\', '/')),
          0,
        ),
      );
    }
  }
  assert.ok(Math.max(...costs[1]) <= Math.max(...costs[0]));
  t.diagnostic(`文件成本之和（毫秒，非墙钟）：原生 ${costs[0]}；均衡 ${costs[1]}`);
});

test('耗时权重包含模块收集、环境、准备和执行，不将并行文件总成本称为墙钟', () => {
  assert.deepEqual(
    fileCosts('/project', [
      {
        filepath: '/project/test/a.test.ts',
        prepareDuration: 10,
        environmentLoad: 20,
        collectDuration: 30,
        setupDuration: 5,
        result: { duration: 7 },
      },
      {
        filepath: '/project/test/b.test.ts',
        collectDuration: Number.NaN,
        result: { duration: -1 },
      },
      {
        moduleId: '/project/test/c.test.ts',
        diagnostic: () => ({
          prepareDuration: 11,
          environmentSetupDuration: 22,
          collectDuration: 33,
          setupDuration: 4,
          duration: 8,
        }),
      },
    ]),
    { 'test/a.test.ts': 72, 'test/b.test.ts': 1, 'test/c.test.ts': 78 },
  );
});

test('大包分片连续无缺口，其他包和 Web 仍完整运行，全部结果汇总到稳定门禁', () => {
  const suites = workflow.jobs['test-suites'];
  assert.equal(suites.strategy['fail-fast'], false);
  const matrix = suites.strategy.matrix.include;
  assert.equal(matrix.length, 6);
  assert.deepEqual(
    matrix.filter((entry) => entry.suite === 'desktop').map((entry) => entry.shard),
    Array.from({ length: 4 }, (_, index) => `${index + 1}/4`),
  );
  assert.deepEqual(
    matrix.filter((entry) => entry.suite === 'service'),
    [{ suite: 'service', shard: 'all' }],
  );
  assert.deepEqual(
    matrix.filter((entry) => entry.suite === 'core'),
    [{ suite: 'core', shard: 'all' }],
  );
  const core = suites.steps.find((step) => step.if === "matrix.suite == 'core'");
  assert.match(core.run, /--filter '!@weq\/desktop' --filter '!@weq\/service'/);
  assert.match(core.run, /--no-sort --no-bail --workspace-concurrency=2 test/);
  const desktopShard = suites.steps.find((step) => step.name === 'Run desktop shard');
  assert.match(desktopShard.run, /--shard=\$\{\{ matrix.shard \}\}/);
  assert.doesNotMatch(desktopShard.run, /--bail|--changed|--passWithNoTests|--no-isolate|--retry/);
  assert.match(desktopShard.run, /--reporter=\.\.\/\.\.\/scripts\/test-timing-reporter\.mjs/);
  assert.equal(desktopShard.env.WEQ_TEST_TIMINGS, `\${{ runner.temp }}/test-timings.json`);
  const serviceSuite = suites.steps.find((step) => step.name === 'Run service suite');
  assert.match(serviceSuite.run, /pnpm --filter @weq\/service test/);
  assert.doesNotMatch(
    serviceSuite.run,
    /--shard=|--bail|--changed|--passWithNoTests|--no-isolate|--retry/,
  );
  const artifact = suites.steps.find((step) => step.name === 'Preserve test results');
  assert.match(artifact.with.path, /test-timings\.json/);
  const desktopConfig = readFileSync(
    new URL('../apps/desktop/vitest.config.ts', import.meta.url),
    'utf8',
  );
  assert.match(desktopConfig, /sequence: \{ sequencer: BalancedSequencer \}/);
  assert.match(workflow.jobs.test.if, /always\(\)/);
  assert.deepEqual(workflow.jobs.test.needs, ['test-suites', 'dev-bootstrap']);
  const bootstrap = workflow.jobs['dev-bootstrap'];
  assert.match(bootstrap.strategy.matrix.os, /ubuntu-latest/);
  assert.match(bootstrap.strategy.matrix.os, /windows-latest/);
  assert.match(bootstrap.strategy.matrix.os, /"macos"/);
  assert.match(bootstrap.strategy.matrix.os, /refs\/heads\/main/);
  assert.doesNotMatch(bootstrap.strategy.matrix.os, /github\.run_attempt/);
  assert.match(bootstrap['runs-on'], /macos-15/);
  assert.match(bootstrap['runs-on'], /macos-26/);
  assert.match(bootstrap['runs-on'], /github\.run_attempt/);
  for (const [jobName, altRe] of [
    ['macos-x64', /macos-15-intel.*macos-26-intel/],
    ['macos-arm64', /macos-15.*macos-26/],
    ['candidate-macos-x64', /macos-15-intel.*macos-26-intel/],
    ['candidate-macos-arm64', /macos-15.*macos-26/],
  ]) {
    assert.match(releaseWorkflow.jobs[jobName]['runs-on'], /github\.run_attempt/, jobName);
    assert.match(releaseWorkflow.jobs[jobName]['runs-on'], altRe, jobName);
    assert.ok(
      releaseWorkflow.jobs[jobName].steps.some((step) =>
        step.run?.includes('pnpm --filter @weq/web pack:release'),
      ),
      `${jobName} 应复用同架构 macOS runner 产出独立 Web 包`,
    );
  }
  for (const jobName of ['web', 'candidate-web']) {
    const runners = releaseWorkflow.jobs[jobName].strategy.matrix.include.map(
      (item) => item['runs-on'],
    );
    assert.ok(
      runners.every((runner) => !String(runner).includes('macos')),
      `${jobName} 不应再单独申请 macOS runner`,
    );
    assert.equal(releaseWorkflow.jobs[jobName]['runs-on'], `\${{ matrix.runs-on }}`, jobName);
  }
  assert.deepEqual(scripts['test:dev-bootstrap'].trim().split(/\s+/), [
    'node',
    '--test',
    'scripts/dev.test.mjs',
    'scripts/dev-web.test.mjs',
    'scripts/dev-native.test.mjs',
    'scripts/prepare-remote-network.test.mjs',
    'scripts/prepare-dev-electron.test.mjs',
  ]);
  assert.equal(workflow.jobs.test.steps[0].env.DEV_RESULT, `\${{ needs.dev-bootstrap.result }}`);
  assert.equal(
    workflow.jobs.test.steps[0].run,
    'test "$RESULT" = success && test "$DEV_RESULT" = success',
  );
});

test('CI 与 Docs 跳过同仓 dev/main PR 重复触发并过滤纯文档与版本清单改动', () => {
  for (const event of ['push', 'pull_request']) {
    assert.ok(workflow.on[event]['paths-ignore'].includes('docs'));
    assert.ok(workflow.on[event]['paths-ignore'].includes('versions/**'));
  }
  for (const job of Object.values(workflow.jobs)) {
    assert.match(job.if ?? '', /github\.head_ref == 'dev'/);
  }
  const docs = load(
    readFileSync(new URL('../.github/workflows/docs.yml', import.meta.url), 'utf8'),
  );
  assert.ok(docs.on.push.paths.includes('docs'));
  assert.match(docs.jobs.pointer.if, /github\.head_ref == 'dev'/);

  const watch = load(
    readFileSync(new URL('../.github/workflows/qq-version-watch.yml', import.meta.url), 'utf8'),
  );
  assert.match(
    watch.jobs.compat.strategy.matrix.include,
    /fromJson\(needs\.refresh\.outputs\.compat_matrix\)/,
  );
});

test('报告保留失败、跳过和慢文件信息，不把用例时间当 CI 墙钟时间', () => {
  const report = {
    numPassedTests: 3,
    numFailedTests: 1,
    numPendingTests: 2,
    testResults: [
      { name: '/runner/fast.test.ts', startTime: 0, endTime: 10, status: 'passed' },
      { name: '/runner/slow|test.ts', startTime: 0, endTime: 1200, status: 'failed' },
    ],
  };
  const summary = testSummary(report);
  assert.match(summary, /通过 3，失败 1，待运行\/跳过 2/);
  assert.ok(summary.indexOf('slow test.ts') < summary.indexOf('fast.test.ts'));
  assert.match(summary, /1.20s \| failed/);
  assert.match(summary, /### 失败文件/);
  assert.match(summary, /不包含完整的依赖收集与环境初始化/);
  assert.equal(report.testResults[0].name, '/runner/fast.test.ts');
  assert.throws(() => testSummary({}), /缺少 testResults/);
});

test('云端 autofix 工作流检出子模块、防循环触发并优雅降级跨仓凭据', () => {
  const autofix = load(
    readFileSync(new URL('../.github/workflows/autofix.yml', import.meta.url), 'utf8'),
  );
  assert.deepEqual(autofix.on.push.branches, ['dev']);
  assert.equal(autofix.permissions.contents, 'write');
  const job = autofix.jobs.autofix;
  assert.match(job.if, /chore\(autofix\):/);
  const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.submodules, 'recursive');
  assert.match(checkout.with.token, /secrets\.WEQ_AUTOFIX_TOKEN \|\| github\.token/);
});

test('所有 Vitest 包经 run-vitest.mjs 拦截误传 -- 并保留 vitest 标识', () => {
  const vitestPackages = [
    'apps/desktop',
    'packages/agentlab',
    'packages/bot',
    'packages/codec',
    'packages/db',
    'packages/native',
    'packages/network',
    'packages/platform',
    'packages/service',
  ];
  for (const pkgDir of vitestPackages) {
    const manifest = JSON.parse(
      readFileSync(new URL(`../${pkgDir}/package.json`, import.meta.url), 'utf8'),
    );
    assert.equal(
      manifest.scripts.test,
      'node ../../scripts/run-vitest.mjs',
      `${pkgDir} 应使用 scripts/run-vitest.mjs`,
    );
  }
  const scriptPath = fileURLToPath(new URL('./run-vitest.mjs', import.meta.url));
  const blocked = spawnSync(process.execPath, [scriptPath, '--', 'test/a.test.ts'], {
    encoding: 'utf8',
    env: { ...process.env, npm_package_name: '@weq/desktop' },
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /已阻止/);
  assert.match(blocked.stderr, /pnpm --filter @weq\/desktop exec vitest run test\/a\.test\.ts/);
});
