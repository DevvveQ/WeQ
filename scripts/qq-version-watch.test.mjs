import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateCheckerAnchor } from './run-compat-check.mjs';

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

  const runCheck = compat.steps.find((step) => step.id === 'check');
  assert.equal(runCheck.run, 'node scripts/run-compat-check.mjs');
  assert.equal(runCheck.env.COMPAT_SKIP_CDN, undefined);
  assert.match(runCheck.env.TIMEOUT_MS, /^\d+$/);
  assert.match(runCheck.env.OUTPUT_PATH, /runner\.temp/);
  assert.match(runCheck.env.NATIVE_DIR, /runner\.temp/);
  assert.match(runCheck.env.CHECKER_DIR, /runner\.temp/);
  assert.equal(
    compat.steps.find((step) => step.id === 'download').if,
    "steps.target.outputs.skip != 'true'",
  );
  const skip = compat.steps.find((step) => step.name === 'Mark skipped');
  assert.equal(skip.if, "steps.download.outputs.available != 'true'");
  assert.equal(skip.env.COMPAT_SKIP_CDN, '1');
  assert.match(skip.run, /scripts\/run-compat-check\.mjs/);
  const winExtract = compat.steps.find((step) => step.id === 'extract_win');
  assert.match(winExtract.run, /Set-Location \$env:RUNNER_TEMP/);
  const unixExtract = compat.steps.find((step) => step.id === 'extract');
  assert.match(unixExtract['working-directory'], /^\$\{\{ runner\.temp \}\}$/);
  const upload = compat.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.if, 'always()');
  assert.match(upload.with.name, /^signcheck-\$\{\{ matrix\.platform \}\}$/);

  const merge = workflow.jobs.record.steps.find((step) => step.id === 'merge');
  assert.match(merge.env.EXPECTED_MATRIX, /^\$\{\{ needs\.refresh\.outputs\.compat_matrix \}\}$/);
  assert.match(merge.run, /scripts\/merge-version-reports\.mjs/);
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
  assert.equal(buildCheckout.with.ref, 'main');
  assert.equal(buildCheckout.with['persist-credentials'], false);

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

  const publish = workflow.jobs.publish;
  assert.doesNotMatch(JSON.stringify(publish), /WEQ_RELEASE_SIGNING_KEY/);
  const publishStep = publish.steps.find(
    (step) => step.name === 'Publish versioned release assets',
  );
  assert.match(publishStep.env.GH_TOKEN, /github\.token/);
  assert.match(publishStep.run, /scripts\/publish-compat-checker\.mjs/);

  const buildScript = read('scripts/build-compat-checker.mjs');
  assert.match(buildScript, /构建步骤不得注入 WEQ_RELEASE_SIGNING_KEY/);
  assert.match(buildScript, /--build-sea/);
  const signScript = read('scripts/sign-compat-checker.mjs');
  assert.doesNotMatch(signScript, /node:child_process|spawn\(|execFile|execSync/);
  assert.match(buildScript, /scripts\/compat-checker-entry\.mjs/);
  assert.match(signScript, /signHost\(/);
  assert.match(signScript, /verifyHost\(/);
});

test('compat checker 版本锚固定五端但未伪造正式摘要，未发布时按缺产物处理', () => {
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
  for (const [target, entry] of Object.entries(anchor.release.targets)) {
    assert.equal(entry.sha256, null, target);
    assert.equal(entry.proofSha256, null, target);
    assert.match(entry.asset, /^weq-compat-/);
    assert.match(entry.proofAsset, /\.sig$/);
    assert.throws(
      () => validateCheckerAnchor(anchor, target),
      (error) => error.code === 'MISSING_ARTIFACT',
    );
  }
  assert.equal(anchor.status, 'pending-controlled-release');
});

test('test:ci-scripts 包含兼容性报告与工作流测试', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts['test:ci-scripts'], /scripts\/compat-checker\.test\.mjs/);
  assert.match(pkg.scripts['test:ci-scripts'], /scripts\/qq-version-watch\.test\.mjs/);
  assert.equal(
    fileURLToPath(new URL('compat/checker.json', root)).endsWith('/compat/checker.json'),
    true,
  );
});
