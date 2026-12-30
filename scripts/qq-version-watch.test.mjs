import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMPAT_TARGETS } from './compat-contract.mjs';
import { validateCheckerAnchor } from './run-compat-check.mjs';
import { classifySignList, diffSignLists } from './qq-version-report.mjs';
import { validateSignScanResult } from './scan-qq-sign-list.mjs';

const root = new URL('..', import.meta.url);
const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
const libraryRequire = createRequire(builderRequire.resolve('app-builder-lib'));
const { load } = libraryRequire('js-yaml');

function read(path) {
  return readFileSync(new URL(path, root), 'utf8');
}

test('qq-version-watch 保留刷新/五端矩阵/force/同版换包/通知，compat 无写仓、无密钥、无凭据', () => {
  const workflow = load(read('.github/workflows/qq-version-watch.yml'));
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['compat', 'notify', 'record', 'refresh']);
  assert.equal(workflow.env?.GH_TOKEN, undefined);
  assert.notEqual(workflow.permissions?.contents, 'write');
  assert.equal(workflow.on.workflow_dispatch.inputs.force_compat.type, 'boolean');
  assert.equal(workflow.on.schedule[0].cron, '0 16 * * *');
  assert.equal(workflow.jobs.refresh.permissions.contents, 'write');
  assert.equal(workflow.jobs.record.permissions.contents, 'write');
  assert.equal(workflow.jobs.record.permissions.actions, 'read');
  assert.equal(workflow.jobs.notify.permissions.contents, 'read');
  assert.match(workflow.jobs.refresh.steps[0].with.submodules, /recursive/);
  assert.match(
    workflow.jobs.compat.strategy.matrix.include,
    /fromJson\(needs\.refresh\.outputs\.compat_matrix\)/,
  );
  const plan = workflow.jobs.refresh.steps.find((step) => step.id === 'plan');
  assert.match(plan.run, /registerPending/);
  assert.match(plan.run, /windows-x64/);
  assert.match(plan.run, /macos-arm64/);
  assert.match(plan.run, /target: "win32-x64"/);
  assert.match(plan.run, /windows-x64[^\n]*runner: "windows-latest"/);
  assert.match(plan.run, /linux-arm64[^\n]*runner: "ubuntu-24\.04-arm"/);
  assert.match(plan.run, /macos-x64[^\n]*runner: "macos-15-intel"/);
  assert.match(plan.run, /macos-arm64[^\n]*runner: "macos-15"/);

  const compat = workflow.jobs.compat;
  assert.equal(compat.permissions.contents, 'read');
  assert.equal(compat.permissions.actions, undefined);
  assert.equal(compat.env, undefined);
  const compatText = JSON.stringify(compat);
  assert.doesNotMatch(
    compatText,
    /WEQ_RELEASE_SIGNING_KEY|NINEBIRD_DEV_LEASE|NINEBIRD_ROOT_PUBKEY_HEX/,
  );
  assert.doesNotMatch(
    compatText,
    /sign-host|build-compat-checker|sign-compat-checker|publish-compat-checker/,
  );
  assert.doesNotMatch(compatText, /gh release (?:upload|create)/);
  assert.doesNotMatch(
    compatText,
    /require\(process\.env\.NATIVE_MODULE\)|native\.checkSigner|checkSigner\s*\(/,
  );
  assert.doesNotMatch(compatText, /sampleSign|signLengths\.length/);

  const checkout = compat.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, 'main');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with.submodules, false);

  const ghTokenSteps = compat.steps.filter((step) => step.env?.GH_TOKEN !== undefined);
  assert.equal(ghTokenSteps.length, 2);
  assert.deepEqual(
    ghTokenSteps.map((step) => step.name),
    ['Fetch pinned nt_helper artifacts', 'Fetch signed compat checker'],
  );
  for (const step of ghTokenSteps)
    assert.match(step.env.GH_TOKEN, /\$\{\{\s*(?:github\.token|secrets\.GITHUB_TOKEN)\s*\}\}/);

  const preflight = compat.steps.find((step) => step.id === 'preflight');
  assert.equal(preflight.run, 'node scripts/run-compat-check.mjs --preflight');
  assert.match(preflight.env.OUTPUT_PATH, /runner\.temp/);
  assert.match(preflight.env.PIN_FILE, /native\/pinned\.json/);
  assert.match(preflight.env.ANCHOR_FILE, /compat\/checker\.json/);
  const fetchNative = compat.steps.find((step) => step.id === 'fetch_native');
  assert.match(fetchNative.run, /fetch_ok=false/);
  assert.match(fetchNative.run, /exit 0/);
  const verifyInputs = compat.steps.find((step) => step.id === 'verify_inputs');
  assert.equal(verifyInputs.run, 'node scripts/run-compat-check.mjs --verify-inputs');
  assert.match(verifyInputs.env.OUTPUT_PATH, /runner\.temp/);
  const preflightIndex = compat.steps.indexOf(preflight);
  const fetchNativeIndex = compat.steps.indexOf(fetchNative);
  const downloadIndex = compat.steps.findIndex((step) => step.id === 'download');
  const verifyIndex = compat.steps.indexOf(verifyInputs);
  assert.ok(preflightIndex < fetchNativeIndex && fetchNativeIndex < verifyIndex);
  assert.ok(verifyIndex < downloadIndex, '输入校验必须在下载 QQ 安装包之前');
  assert.equal(
    compat.steps.some((step) => /Resolve (?:native pin|compat checker anchor)/.test(step.name)),
    false,
  );

  const runCheck = compat.steps.find((step) => step.id === 'check');
  assert.equal(runCheck.run, 'node scripts/run-compat-check.mjs');
  assert.equal(runCheck.env.COMPAT_SKIP_CDN, undefined);
  assert.match(runCheck.env.TIMEOUT_MS, /^\d+$/);
  assert.match(runCheck.env.OUTPUT_PATH, /runner\.temp/);
  assert.match(runCheck.env.NATIVE_DIR, /runner\.temp/);
  assert.match(runCheck.env.CHECKER_DIR, /runner\.temp/);
  assert.match(runCheck.env.WORK_ROOT, /compat-run/);
  const scanSignList = compat.steps.find((step) => step.name === 'Extract signature list');
  assert.equal(scanSignList.run, 'node scripts/scan-qq-sign-list.mjs');
  assert.match(scanSignList.if, /!cancelled\(\)/);
  assert.match(scanSignList.if, /steps\.extract\.outputs\.wrapper/);
  assert.match(scanSignList.if, /steps\.extract_win\.outputs\.wrapper/);
  assert.match(scanSignList.env.TARGET, /^\$\{\{ matrix\.target \}\}$/);
  assert.match(scanSignList.env.WRAPPER_PATH, /steps\.extract/);
  assert.match(scanSignList.env.OUTPUT_PATH, /runner\.temp/);
  assert.match(scanSignList.env.NATIVE_DIR, /runner\.temp/);
  const scanIndex = compat.steps.indexOf(scanSignList);
  const summaryIndex = compat.steps.findIndex((step) => step.name === 'Append compat summary');
  assert.ok(compat.steps.indexOf(runCheck) < scanIndex);
  assert.ok(scanIndex < summaryIndex);
  assert.equal(
    compat.steps.find((step) => step.id === 'download').if,
    "steps.target.outputs.skip != 'true'",
  );
  const skip = compat.steps.find((step) => step.name === 'Mark skipped');
  assert.match(skip.if, /success\(\)/);
  assert.match(skip.if, /steps\.preflight\.outputs\.ready == 'true'/);
  assert.match(skip.if, /steps\.download\.outputs\.available != 'true'/);
  assert.equal(skip.env.COMPAT_SKIP_CDN, '1');
  assert.match(skip.run, /scripts\/run-compat-check\.mjs/);
  const winExtract = compat.steps.find((step) => step.id === 'extract_win');
  assert.match(winExtract.run, /Set-Location \$env:RUNNER_TEMP/);
  const unixExtract = compat.steps.find((step) => step.id === 'extract');
  assert.match(unixExtract['working-directory'], /^\$\{\{ runner\.temp \}\}$/);
  const upload = compat.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.if, 'always()');
  assert.match(upload.with.name, /^signcheck-\$\{\{ matrix\.platform \}\}$/);

  assert.match(workflow.jobs.record.if, /^success\(\)/);
  const merge = workflow.jobs.record.steps.find((step) => step.id === 'merge');
  assert.match(merge.env.EXPECTED_MATRIX, /^\$\{\{ needs\.refresh\.outputs\.compat_matrix \}\}$/);
  assert.match(merge.run, /scripts\/merge-version-reports\.mjs/);
  assert.match(workflow.jobs.notify.if, /!cancelled\(\)/);
  const reportStep = workflow.jobs.notify.steps.find((step) => step.id === 'report');
  assert.match(reportStep.env.RECORD_RESULT, /^\$\{\{ needs\.record\.result \}\}$/);
  assert.match(reportStep.env.COMPAT_RESULT, /^\$\{\{ needs\.compat\.result \}\}$/);
  assert.match(workflow.jobs.notify.if, /has_upgrade == 'true'/);
  const notifyCheckout = workflow.jobs.notify.steps.find((step) =>
    step.uses?.startsWith('actions/checkout@'),
  );
  assert.equal(notifyCheckout.with['persist-credentials'], false);
  assert.equal(notifyCheckout.with.submodules, 'recursive');
  const notifySend = workflow.jobs.notify.steps.find(
    (step) => step.name === 'Send QQ notification',
  );
  assert.match(notifySend.uses, /qq-notify-action/);
  assert.match(notifySend.with.appid, /secrets\.QQ_APPID/);
});

test('compat checker 受控构建工作流隔离构建/签名/发布，且只允许 main 手动触发', () => {
  const workflow = load(read('.github/workflows/compat-checker.yml'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.permissions?.contents, undefined);
  assert.equal(workflow.on.push, undefined);
  assert.equal(workflow.on.pull_request, undefined);
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['build', 'publish', 'sign']);
  assert.equal(workflow.jobs.build.permissions.contents, 'read');
  assert.equal(workflow.jobs.sign.permissions.contents, 'read');
  assert.equal(workflow.jobs.publish.permissions.contents, 'write');
  for (const job of Object.values(workflow.jobs))
    assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);

  const build = workflow.jobs.build;
  assert.doesNotMatch(JSON.stringify(build), /WEQ_RELEASE_SIGNING_KEY/);
  const buildStep = build.steps.find((step) => step.name === 'Build fixed checker');
  assert.equal(buildStep.env.WEQ_RELEASE_SIGNING_KEY, undefined);
  assert.match(buildStep.run, /scripts\/build-compat-checker\.mjs/);
  const buildCheckout = build.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.match(buildCheckout.with.ref, /^\$\{\{ github\.sha \}\}$/);
  assert.equal(buildCheckout.with['persist-credentials'], false);
  assert.match(buildStep.env.SOURCE_COMMIT, /^\$\{\{ github\.sha \}\}$/);

  const sign = workflow.jobs.sign;
  const signText = JSON.stringify(sign);
  assert.doesNotMatch(signText, /curl|extract-qq-wrapper|QQ\.exe|\.deb|\.dmg|build-compat-checker/);
  const signStep = sign.steps.find((step) => step.name === 'Sign final artifact');
  assert.match(signStep.env.WEQ_RELEASE_SIGNING_KEY, /secrets\.WEQ_RELEASE_SIGNING_KEY/);
  assert.match(signStep.run, /scripts\/sign-compat-checker\.mjs/);
  assert.equal(
    sign.steps.filter((step) => step.env?.WEQ_RELEASE_SIGNING_KEY !== undefined).length,
    1,
  );

  const signCheckout = sign.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.match(signCheckout.with.ref, /^\$\{\{ github\.sha \}\}$/);
  assert.match(signStep.env.SOURCE_COMMIT, /^\$\{\{ github\.sha \}\}$/);

  const publish = workflow.jobs.publish;
  assert.doesNotMatch(JSON.stringify(publish), /WEQ_RELEASE_SIGNING_KEY/);
  const publishStep = publish.steps.find(
    (step) => step.name === 'Publish versioned release assets',
  );
  assert.match(publishStep.env.GH_TOKEN, /github\.token/);
  assert.match(publishStep.env.SOURCE_COMMIT, /^\$\{\{ github\.sha \}\}$/);
  assert.match(publishStep.run, /scripts\/publish-compat-checker\.mjs/);
  const publishCheckout = publish.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.match(publishCheckout.with.ref, /^\$\{\{ github\.sha \}\}$/);
  assert.doesNotMatch(JSON.stringify(publish), /--clobber/);

  const buildScript = read('scripts/build-compat-checker.mjs');
  assert.match(buildScript, /构建步骤不得注入 WEQ_RELEASE_SIGNING_KEY/);
  assert.match(buildScript, /--build-sea/);
  const signScript = read('scripts/sign-compat-checker.mjs');
  assert.doesNotMatch(signScript, /node:child_process|spawn\(|execFile|execSync/);
  assert.match(buildScript, /scripts\/compat-checker-entry\.mjs/);
  assert.match(signScript, /signHost\(/);
  assert.match(signScript, /verifyHost\(/);
  assert.match(signScript, /SOURCE_COMMIT/);
  assert.match(buildScript, /sourceCommit/);
  const publishScript = read('scripts/publish-compat-checker.mjs');
  assert.doesNotMatch(publishScript, /--clobber/);
  assert.match(publishScript, /prerelease: true/);
  assert.match(publishScript, /make_latest: 'false'/);
  assert.match(publishScript, /draft: true/);
  assert.match(publishScript, /target_commitish/);
  assert.match(publishScript, /DELETE/);
});

test('compat checker 版本锚按声明状态校验，pending 与 released 双状态都可复核', () => {
  const anchor = JSON.parse(read('compat/checker.json'));
  assert.equal(anchor.schemaVersion, 1);
  assert.equal(typeof anchor.checkerVersion, 'string');
  assert.equal(anchor.compatibility.hostApiVersion, 1);
  assert.equal(anchor.compatibility.role, 'compat');
  assert.equal(anchor.compatibility.selfCheckCapability, 'compat.selfcheck');
  assert.equal(anchor.compatibility.checkSignerRepeat, 3);
  assert.equal(anchor.compatibility.requiredSucceeded, 3);
  assert.equal(anchor.compatibility.requiredFailures, 0);
  assert.deepEqual(Object.keys(anchor.release.targets).sort(), [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ]);
  assert.ok(['pending-controlled-release', 'released'].includes(anchor.status));
  for (const [target, entry] of Object.entries(anchor.release.targets)) {
    assert.equal(entry.asset, COMPAT_TARGETS[target].releaseAsset);
    assert.equal(entry.proofAsset, COMPAT_TARGETS[target].proofAsset);
  }
  if (anchor.status === 'pending-controlled-release') {
    for (const [target, entry] of Object.entries(anchor.release.targets)) {
      assert.equal(entry.sha256, null, target);
      assert.equal(entry.proofSha256, null, target);
      assert.throws(
        () => validateCheckerAnchor(anchor, target),
        (error) => error.code === 'MISSING_ARTIFACT',
      );
    }
    assert.equal(
      validateCheckerAnchor(anchor, 'linux-x64', { requireReleased: false }).pending,
      true,
    );
  } else {
    for (const [target, entry] of Object.entries(anchor.release.targets)) {
      assert.match(entry.sha256, /^[a-f0-9]{64}$/i, target);
      assert.match(entry.proofSha256, /^[a-f0-9]{64}$/i, target);
      assert.equal(validateCheckerAnchor(anchor, target).pending, false);
    }
  }

  // 显式 pending 夹具：要求完整五端资产名且摘要必须为空，未发布时按缺产物处理。
  const makeFixture = (status) => ({
    schemaVersion: 1,
    checkerVersion: '0.1.0',
    status,
    compatibility: {
      hostApiVersion: 1,
      role: 'compat',
      selfCheckCapability: 'compat.selfcheck',
      checkSignerRepeat: 3,
      requiredSucceeded: 3,
      requiredFailures: 0,
    },
    release: {
      repository: 'DevvveQ/WeQ',
      tag: 'compat-checker-v0.1.0',
      targets: Object.fromEntries(
        Object.entries(COMPAT_TARGETS).map(([target, spec]) => [
          target,
          {
            asset: spec.releaseAsset,
            proofAsset: spec.proofAsset,
            sha256: status === 'released' ? 'a'.repeat(64) : null,
            proofSha256: status === 'released' ? 'b'.repeat(64) : null,
          },
        ]),
      ),
    },
  });
  const pending = makeFixture('pending-controlled-release');
  assert.throws(
    () => validateCheckerAnchor(pending, 'linux-x64'),
    (error) => error.code === 'MISSING_ARTIFACT',
  );
  const released = makeFixture('released');
  assert.equal(validateCheckerAnchor(released, 'linux-x64').checkerVersion, '0.1.0');
  const unfilled = makeFixture('released');
  unfilled.release.targets['darwin-arm64'].sha256 = null;
  assert.throws(
    () => validateCheckerAnchor(unfilled, 'linux-x64'),
    (error) => error.code === 'MISSING_ARTIFACT',
  );
  const wrongTag = makeFixture('released');
  wrongTag.release.tag = 'compat-checker-v9.9.9';
  assert.throws(
    () => validateCheckerAnchor(wrongTag, 'linux-x64'),
    (error) => error.code === 'HOST_CONTRACT_MISMATCH',
  );
  const pendingWithDigest = makeFixture('pending-controlled-release');
  pendingWithDigest.release.targets['linux-x64'].sha256 = 'a'.repeat(64);
  assert.throws(
    () => validateCheckerAnchor(pendingWithDigest, 'linux-x64', { requireReleased: false }),
    (error) => error.code === 'HOST_CONTRACT_MISMATCH',
  );
});

test('test:ci-scripts 包含兼容性报告与工作流测试', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts['test:ci-scripts'], /scripts\/compat-checker\.test\.mjs/);
  assert.match(pkg.scripts['test:ci-scripts'], /scripts\/qq-version-watch\.test\.mjs/);
  assert.match(pkg.scripts['test:ci-scripts'], /scripts\/publish-compat-checker\.test\.mjs/);
  assert.equal(
    fileURLToPath(new URL('compat/checker.json', root)).endsWith('/compat/checker.json'),
    true,
  );
});

test('通知脚本按工作流 env 区分失败/超时/CDN 跳过，不把未登记说成可用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-watch-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reports = join(dir, 'reports');
  mkdirSync(join(reports, 'signcheck-windows-x64'), { recursive: true });
  mkdirSync(join(reports, 'signcheck-linux-x64'), { recursive: true });
  writeFileSync(
    join(reports, 'signcheck-windows-x64', 'result.json'),
    JSON.stringify({ skipped: 'cdn-not-ready', platform: 'windows-x64', version: '9.9.38' }),
  );
  writeFileSync(
    join(reports, 'signcheck-linux-x64', 'result.json'),
    JSON.stringify({
      ok: false,
      classification: 'timeout',
      error: 'compat checker 执行超时',
      platform: 'linux-x64',
      version: '3.2.36',
    }),
  );
  const outputFile = join(dir, 'github-output.txt');
  const summaryFile = join(dir, 'summary.md');
  const result = spawnSync(process.execPath, ['scripts/qq-version-report.mjs'], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
    env: {
      ...process.env,
      CHANGES: JSON.stringify([
        { key: 'windows-x64', from: '9.9.37', to: '9.9.38', kind: 'upgrade' },
      ]),
      UNVERIFIED: JSON.stringify(['windows-x64', 'linux-x64']),
      VERSIONS: JSON.stringify({
        'windows-x64': { version: '9.9.38' },
        'linux-x64': { version: '3.2.36' },
      }),
      COMPAT_RESULT: 'failure',
      REPORTS_DIR: reports,
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = readFileSync(outputFile, 'utf8');
  assert.match(output, /QQ 客户端新版本验证失败/);
  assert.match(output, /⏳ CDN 暂未放出该版本/);
  assert.match(output, /❌ 执行超时/);
  assert.doesNotMatch(output, /## ✅ QQ 客户端新版本可用/);
  assert.match(readFileSync(summaryFile, 'utf8'), /执行超时/);
});

test('通知接 record 实际结果：自检通过但登记失败/跳过/取消不得宣布新版可用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-watch-record-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reports = join(dir, 'reports');
  mkdirSync(join(reports, 'signcheck-linux-x64'), { recursive: true });
  writeFileSync(
    join(reports, 'signcheck-linux-x64', 'result.json'),
    JSON.stringify({
      target: 'linux-x64',
      ok: true,
      report: { pathUsed: 'vm' },
      signList: {
        ok: true,
        target: 'linux-x64',
        mode2: [],
        mode3: [],
      },
    }),
  );
  const render = (extraEnv = {}) => {
    const output = join(dir, `out-${Math.random().toString(16).slice(2)}.txt`);
    const result = spawnSync(process.execPath, ['scripts/qq-version-report.mjs'], {
      cwd: fileURLToPath(root),
      encoding: 'utf8',
      env: {
        ...process.env,
        CHANGES: JSON.stringify([{ kind: 'upgrade', key: 'linux-x64', from: '1.0', to: '1.1' }]),
        UNVERIFIED: JSON.stringify(['linux-x64']),
        COMPAT_RESULT: 'success',
        REPORTS_DIR: reports,
        GITHUB_OUTPUT: output,
        ...extraEnv,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return { stdout: result.stdout, output: readFileSync(output, 'utf8') };
  };

  const ok = render({ RECORD_RESULT: 'success' });
  assert.match(ok.stdout.split('\n')[0], /^## ✅ QQ 客户端新版本可用$/);
  assert.doesNotMatch(ok.output, /版本登记/);

  for (const state of ['failure', 'skipped', 'cancelled']) {
    const rendered = render({ RECORD_RESULT: state });
    const firstLine = rendered.stdout.split('\n')[0];
    assert.doesNotMatch(firstLine, /可用/, state);
    assert.match(firstLine, /登记|未完成/, state);
    assert.match(rendered.output, /Linux x64：✅ 通过（VM 入口）/, state);
    assert.match(rendered.output, /版本登记/, state);
    assert.match(rendered.output, /未完成/, state);
    assert.match(rendered.output, /人工复核或重跑/, state);
  }
});

test('通知保留 CDN pending、单端失败、同版本重试语义且不误报可用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-watch-states-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reports = join(dir, 'reports');
  mkdirSync(join(reports, 'signcheck-windows-x64'), { recursive: true });
  mkdirSync(join(reports, 'signcheck-linux-x64'), { recursive: true });
  const render = (env) => {
    const output = join(dir, `out-${Math.random().toString(16).slice(2)}.txt`);
    const result = spawnSync(process.execPath, ['scripts/qq-version-report.mjs'], {
      cwd: fileURLToPath(root),
      encoding: 'utf8',
      env: {
        ...process.env,
        REPORTS_DIR: reports,
        GITHUB_OUTPUT: output,
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return { stdout: result.stdout, output: readFileSync(output, 'utf8') };
  };

  // CDN pending + record 成功：仍是待验证，不宣布可用。
  writeFileSync(
    join(reports, 'signcheck-windows-x64', 'result.json'),
    JSON.stringify({ skipped: 'cdn-not-ready' }),
  );
  let rendered = render({
    CHANGES: JSON.stringify([{ kind: 'upgrade', key: 'windows-x64', from: '1.0', to: '1.1' }]),
    UNVERIFIED: JSON.stringify(['windows-x64']),
    COMPAT_RESULT: 'success',
    RECORD_RESULT: 'success',
  });
  assert.match(rendered.stdout.split('\n')[0], /待验证/);
  assert.doesNotMatch(rendered.stdout.split('\n')[0], /可用/);
  assert.match(rendered.output, /CDN 暂未放出该版本/);

  // 单端失败（compat job 失败 → record skipped）：保留各端真实判定，不写可用。
  writeFileSync(
    join(reports, 'signcheck-windows-x64', 'result.json'),
    JSON.stringify({ ok: false, classification: 'rejected', error: 'HOST_ROLE_DENIED' }),
  );
  writeFileSync(
    join(reports, 'signcheck-linux-x64', 'result.json'),
    JSON.stringify({
      target: 'linux-x64',
      ok: true,
      report: { pathUsed: 'sign-core' },
      signList: {
        ok: true,
        target: 'linux-x64',
        mode2: [],
        mode3: [],
      },
    }),
  );
  rendered = render({
    CHANGES: JSON.stringify([
      { kind: 'upgrade', key: 'windows-x64', from: '1.0', to: '1.1' },
      { kind: 'upgrade', key: 'linux-x64', from: '1.0', to: '1.1' },
    ]),
    UNVERIFIED: JSON.stringify(['windows-x64', 'linux-x64']),
    COMPAT_RESULT: 'failure',
    RECORD_RESULT: 'skipped',
  });
  assert.match(rendered.stdout.split('\n')[0], /验证失败/);
  assert.match(rendered.output, /Windows x64：❌ 被拒绝/);
  assert.match(rendered.output, /Linux x64：✅ 通过（签名函数降级）/);
  assert.match(rendered.output, /版本登记/);
  assert.match(rendered.output, /未完成/);

  // 同版本换包重试：重试平台保留原有展示，不误报可用。
  writeFileSync(
    join(reports, 'signcheck-windows-x64', 'result.json'),
    JSON.stringify({ skipped: 'cdn-not-ready' }),
  );
  rendered = render({
    CHANGES: '[]',
    UNVERIFIED: JSON.stringify(['windows-x64']),
    VERSIONS: JSON.stringify({ 'windows-x64': { version: '9.9.38' } }),
    COMPAT_RESULT: 'success',
    RECORD_RESULT: 'success',
  });
  assert.match(rendered.output, /重试 `9\.9\.38`/);
  assert.match(rendered.stdout.split('\n')[0], /待验证/);
  assert.doesNotMatch(rendered.stdout.split('\n')[0], /可用/);

  // 无升级（无变化、无 pending）不发“可用”新版通知正文。
  rendered = render({
    CHANGES: '[]',
    UNVERIFIED: '[]',
    COMPAT_RESULT: 'success',
    RECORD_RESULT: 'success',
  });
  assert.match(rendered.stdout, /本轮没有探测到新版本/);
  assert.doesNotMatch(rendered.stdout, /可用/);
});

test('签名列表校验拒绝未排序/重复/自检失败/摘要不符，diff 与通知展示更新和失败', (t) => {
  const base = {
    schemaVersion: 1,
    target: 'linux-x64',
    wrapperSha256: '5a8a031ed53f591c7a4a9f5adc52f6cc5eff70f3d5dea83e94f30da9c8789513',
    mode2: [],
    mode3: ['OidbSvc.0xcd5', 'trpc.test.Cmd'],
    scannerVersion: '1',
    selfCheck: true,
    elapsedMs: 12,
  };
  const valid = validateSignScanResult(base, {
    target: 'linux-x64',
    wrapperSha256: base.wrapperSha256.toUpperCase(),
    declaredScannerVersion: '1',
  });
  assert.deepEqual(valid.mode3, base.mode3);
  assert.equal(valid.wrapperSha256, base.wrapperSha256);
  assert.throws(() => validateSignScanResult({ ...base, selfCheck: false }), /selfCheck/);
  assert.throws(() => validateSignScanResult({ ...base, mode3: ['b', 'a'] }), /升序/);
  assert.throws(() => validateSignScanResult({ ...base, mode3: ['a', 'a'] }), /重复/);
  assert.throws(() => validateSignScanResult({ ...base, mode2: ['x'] }), /mode2 必须为空/);
  assert.throws(
    () => validateSignScanResult({ ...base, mode2: ['x'], mode3: ['x'] }),
    /冲突|mode2/,
  );
  assert.throws(
    () => validateSignScanResult(base, { wrapperSha256: 'f'.repeat(64) }),
    /wrapperSha256/,
  );
  assert.throws(
    () => validateSignScanResult(base, { declaredScannerVersion: '2' }),
    /scannerVersion/,
  );

  const builtin = { mode2: [], mode3: ['OidbSvc.0xcd5', 'Old.Cmd'] };
  const diff = diffSignLists(base, builtin);
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.mode3.added, ['trpc.test.Cmd']);
  assert.deepEqual(diff.mode3.removed, ['Old.Cmd']);
  assert.equal(
    classifySignList({ ok: true, signList: { ok: true, ...base } }, builtin).text,
    '🔄 有更新（mode3 +1/-1）',
  );
  assert.equal(
    classifySignList({ ok: true, signList: { ok: true, ...base, mode3: builtin.mode3 } }, builtin)
      .text,
    '✅ 无更新（与仓库内置表一致）',
  );
  assert.match(
    classifySignList({ ok: true, signList: { ok: false, error: '解析失败' } }, builtin).text,
    /提取失败.*解析失败/,
  );

  const dir = mkdtempSync(join(tmpdir(), 'weq-watch-sign-list-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tables = join(dir, 'tables.mjs');
  writeFileSync(
    tables,
    `export const BUILTIN_SIGN_TABLE_SOURCES = ${JSON.stringify({ 'linux-x64': builtin })};\n`,
  );
  const reports = join(dir, 'reports');
  mkdirSync(join(reports, 'signcheck-linux-x64'), { recursive: true });
  const reportFile = join(reports, 'signcheck-linux-x64', 'result.json');
  const render = (report) => {
    const output = join(dir, `out-${Math.random().toString(16).slice(2)}.txt`);
    writeFileSync(reportFile, JSON.stringify(report));
    const result = spawnSync(process.execPath, ['scripts/qq-version-report.mjs'], {
      cwd: fileURLToPath(root),
      encoding: 'utf8',
      env: {
        ...process.env,
        CHANGES: JSON.stringify([
          { kind: 'upgrade', key: 'linux-x64', from: '3.2.35', to: '3.2.36' },
        ]),
        UNVERIFIED: JSON.stringify(['linux-x64']),
        COMPAT_RESULT: 'success',
        RECORD_RESULT: 'success',
        REPORTS_DIR: reports,
        SIGN_BUILTIN_TABLES: tables,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, 'utf8');
  };
  const updated = render({
    target: 'linux-x64',
    ok: true,
    report: { pathUsed: 'vm' },
    signList: { ok: true, ...base },
  });
  assert.match(updated, /\*\*签名列表\*\*/);
  assert.match(updated, /Linux x64：🔄 有更新（mode3 \+1\/-1）/);
  const failed = render({
    target: 'linux-x64',
    ok: true,
    report: { pathUsed: 'vm' },
    signList: { ok: false, target: 'linux-x64', error: '解析失败' },
  });
  assert.match(failed, /## ❌ QQ 客户端新版本验证失败/);
  assert.match(failed, /Linux x64：❌ 提取失败：解析失败/);
});
