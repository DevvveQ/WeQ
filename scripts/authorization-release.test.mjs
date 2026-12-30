import { signedFixtureEnv, writeSignedManifest } from './test-signed-manifest.mjs';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  AUTHORIZATION_INTERFACE,
  AUTHORIZATION_PROTOCOL,
  AUTHORIZATION_TARGETS,
  authorizationExecutable,
} from '../packages/native/authorization.mjs';
import {
  installedNativeManifest,
  packagedAuthorizationPath,
  verifyAuthorizationHelper,
  verifyPackagedAuthorization,
} from './check-authorization-helper.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const platform = `${process.platform}-${process.arch}`;
const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
const libraryRequire = createRequire(builderRequire.resolve('app-builder-lib'));
const { load } = libraryRequire('js-yaml');
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'weq-authorization-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const assets = join(directory, 'assets');
  const install = join(directory, 'install');
  await mkdir(assets);
  await mkdir(install);
  const buildTime = Math.floor(Date.now() / 1000) - 10;
  const bytes = Buffer.from('synthetic artifact, not executable code');
  const meta = { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
  const info = {
    protocol: AUTHORIZATION_PROTOCOL,
    interface: AUTHORIZATION_INTERFACE,
    target: AUTHORIZATION_TARGETS[platform],
    buildTime,
    expireTime: buildTime + 3600,
    validitySecs: 3600,
    isDev: false,
    capabilities: ['attach', 'key-scan', 'capture'],
  };
  const asset = `weq-authorization-helper-${platform}${process.platform === 'win32' ? '.exe' : ''}`;
  const manifest = {
    tag: 'nt-helper-fixture',
    commit: 'a'.repeat(40),
    buildTime: new Date(buildTime * 1000).toISOString(),
    expiresAt: new Date(info.expireTime * 1000).toISOString(),
    platforms: { [platform]: { ...meta, asset: `nt_helper-${platform}.node` } },
    authorization: { [platform]: { ...meta, ...info, asset } },
  };
  await writeFile(join(assets, asset), bytes);
  await writeFile(join(assets, `nt_helper-${platform}.node`), bytes);
  await writeSignedManifest(assets, manifest);
  return { assets, install, manifest, asset, bytes };
}
function fetch(data, extra = []) {
  return spawnSync(
    process.execPath,
    [
      join(root, 'scripts/fetch-native.mjs'),
      '--from-dir',
      data.assets,
      '--root',
      data.install,
      '--platform',
      platform,
      '--no-dress',
      ...extra,
    ],
    { encoding: 'utf8', timeout: 15000, env: signedFixtureEnv },
  );
}

test('离线整套校验后安装，并记录助手元数据与执行权限', async (t) => {
  const data = await fixture(t);
  const result = fetch(data, ['--require-authorization']);
  assert.equal(result.status, 0, result.stderr);
  const marker = JSON.parse(await readFile(join(data.install, 'native/.installed.json'), 'utf8'));
  assert.equal(marker.authorization[platform].protocol, AUTHORIZATION_PROTOCOL);
  assert.equal(marker.authorization[platform].interface, AUTHORIZATION_INTERFACE);
  const helper = join(
    data.install,
    'native',
    ...platform.split('-'),
    authorizationExecutable(platform),
  );
  assert.deepEqual(await readFile(helper), data.bytes);
  const pin = { tag: data.manifest.tag };
  await writeFile(join(data.install, 'native/pinned.json'), JSON.stringify(pin));
  assert.equal(fetch(data, ['--require-authorization', '--check']).status, 0);
  assert.notEqual(fetch(data, ['--require-authorization', '--check', '--verify']).status, 0);
  marker.files = marker.files.filter((entry) => !entry.path.includes('weq-authorization-helper'));
  await writeFile(join(data.install, 'native/.installed.json'), JSON.stringify(marker));
  assert.notEqual(fetch(data, ['--require-authorization', '--check']).status, 0);
});

test('打包只使用已签名的助手元数据，拒绝损坏或缺失的凭证', async (t) => {
  const data = await fixture(t);
  assert.equal(fetch(data, ['--require-authorization']).status, 0);
  const file = join(data.install, 'native/.installed.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  const pin = signedFixtureEnv.NINEBIRD_ROOT_PUBKEY_HEX;
  assert.equal(
    installedNativeManifest(join(data.assets, 'manifest.json'), pin).tag,
    data.manifest.tag,
  );
  record.authorization = {};
  await writeFile(file, JSON.stringify(record));
  assert.deepEqual(installedNativeManifest(file, pin).authorization, data.manifest.authorization);
  record.releaseProof.manifest = Buffer.from('{}').toString('base64');
  await writeFile(file, JSON.stringify(record));
  assert.throws(() => installedNativeManifest(file, pin), /签名/);
  delete record.releaseProof;
  await writeFile(file, JSON.stringify(record));
  assert.throws(() => installedNativeManifest(file, pin));
});

test('助手损坏时不先替换 .node；验证失败不写版本锚点', async (t) => {
  const data = await fixture(t);
  const native = join(data.install, 'native', ...platform.split('-'));
  await mkdir(native, { recursive: true });
  const addon = join(native, 'nt_helper.node');
  await writeFile(addon, 'keep original');
  await writeFile(join(data.assets, data.asset), Buffer.alloc(data.bytes.length, 0));
  assert.notEqual(fetch(data, ['--require-authorization']).status, 0);
  assert.equal(await readFile(addon, 'utf8'), 'keep original');
  await writeFile(join(data.assets, data.asset), data.bytes);
  assert.notEqual(fetch(data, ['--require-authorization', '--verify', '--write-pin']).status, 0);
  await assert.rejects(readFile(join(data.install, 'native/pinned.json')));
});

test('发布清单缺少 interface 时仍能通过 release 校验，字段出现则须一致', async (t) => {
  const data = await fixture(t);
  delete data.manifest.authorization[platform].interface;
  await writeSignedManifest(data.assets, data.manifest);
  const result = fetch(data, ['--require-authorization']);
  assert.equal(result.status, 0, result.stderr);
  data.manifest.authorization[platform].interface = AUTHORIZATION_INTERFACE + 1;
  await writeSignedManifest(data.assets, data.manifest);
  assert.notEqual(fetch(data, ['--require-authorization']).status, 0);
});

test('旧清单兼容开发，但不能通过桌面 release；Web 可不取助手', async (t) => {
  const data = await fixture(t);
  delete data.manifest.authorization;
  await writeSignedManifest(data.assets, data.manifest);
  assert.equal(fetch(data).status, 0);
  assert.notEqual(fetch(data, ['--require-authorization']).status, 0);
  assert.equal(fetch(data, ['--no-authorization']).status, 0);
  assert.notEqual(fetch(data, ['--require-authorization', '--no-authorization']).status, 0);
});

test('打包位置覆盖五平台，缺件、链接及无执行权限在运行前拒绝', async (t) => {
  for (const name of Object.keys(AUTHORIZATION_TARGETS)) {
    const [os, arch] = name.split('-');
    const expected = join(
      '/fixture',
      ...(os === 'darwin' ? ['Contents', 'Resources'] : []),
      'native',
      os,
      arch,
      authorizationExecutable(name),
    );
    assert.equal(packagedAuthorizationPath('/fixture', name), expected);
  }
  const data = await fixture(t);
  assert.throws(() =>
    verifyPackagedAuthorization(data.install, platform, {
      required: true,
      manifest: data.manifest,
    }),
  );
  const ordinary = join(data.install, 'not-executable');
  await writeFile(ordinary, data.bytes);
  if (process.platform !== 'win32') {
    await chmod(ordinary, 0o600);
    assert.throws(() => verifyAuthorizationHelper(ordinary, platform));
    const link = join(data.install, 'linked-helper');
    await symlink(ordinary, link);
    assert.throws(() => verifyAuthorizationHelper(link, platform));
  }
});

test('桌面五个平台强制助手，Web 不取助手，打包前后均有门禁', async () => {
  const workflow = await readFile(join(root, '.github/workflows/release.yml'), 'utf8');
  const { jobs } = load(workflow);
  for (const name of ['windows', 'linux-x64', 'linux-arm64', 'macos-x64', 'macos-arm64']) {
    assert.ok(jobs[name], `缺少正式打包任务 ${name}`);
    assert.equal(
      jobs[name].steps.filter((step) =>
        step.run?.includes('fetch-native.mjs --require-fresh --require-authorization --verify'),
      ).length,
      1,
      name,
    );
  }
  assert.equal(
    jobs.web.steps.filter((step) =>
      step.run?.includes('fetch-native.mjs --require-fresh --no-authorization --verify'),
    ).length,
    1,
  );
  assert.match(workflow, /WEQ_REQUIRE_AUTHORIZATION_HELPER: '1'/);
  assert.match(
    await readFile(join(root, 'scripts/trim-desktop-package.mjs'), 'utf8'),
    /verifyDesktopAuthorization\(context, true\)/,
  );
  assert.match(
    await readFile(join(root, 'apps/desktop/electron-builder.yml'), 'utf8'),
    /afterSign: \.\/build\/hooks\/after-sign\.mjs/,
  );
  assert.match(
    await readFile(join(root, 'apps/desktop/build/hooks/after-sign.mjs'), 'utf8'),
    /verify-desktop-authorization\.mjs/,
  );
  assert.match(
    await readFile(join(root, 'scripts/verify-desktop-authorization.mjs'), 'utf8'),
    /verifyDesktopAuthorization\(context\)/,
  );
  assert.doesNotMatch(await readFile(join(root, 'scripts/sign-macos.mjs'), 'utf8'), /options.arch/);
});

test('正式 Web 和桌面宿主先完成打包与签名，再进行验收和分发', async () => {
  const workflow = load(await readFile(join(root, '.github/workflows/release.yml'), 'utf8'));
  for (const job of ['windows', 'linux-x64', 'linux-arm64']) {
    const { steps } = workflow.jobs[job];
    const at = (text) => steps.findIndex((s) => s.run?.includes(text));
    const build = at('--dir --publish never');
    const sign = at('sign-host.mjs desktop');
    const publish = at('--prepackaged');
    assert(build >= 0 && build < sign && sign < publish, job);
    assert.equal(steps[build].env?.WEQ_RELEASE_SIGNING_KEY, undefined);
    assert.match(steps[sign].env.WEQ_RELEASE_SIGNING_KEY, /secrets\.WEQ_RELEASE_SIGNING_KEY/);
  }
  for (const job of ['web', 'macos-x64', 'macos-arm64']) {
    const { steps } = workflow.jobs[job];
    const at = (text) => steps.findIndex((s) => s.run?.includes(text));
    const build = at('build-host.mjs');
    const sign = at('sign-host.mjs web');
    const pack = at('pack:release');
    const smokeIdx = at('test:dist');
    const upload = steps.findIndex(
      (s) => s.run?.includes('gh release upload') && s.run?.includes('apps/web/release/*.tar.gz'),
    );
    assert(build >= 0 && build < sign && sign < pack, job);
    assert(pack < smokeIdx && smokeIdx < upload, job);
    assert.equal(steps[build].env?.WEQ_RELEASE_SIGNING_KEY, undefined, job);
    assert.match(steps[sign].env.WEQ_RELEASE_SIGNING_KEY, /secrets\.WEQ_RELEASE_SIGNING_KEY/, job);
    const smoke = steps[smokeIdx];
    if (job === 'web') assert.ok(smoke.run.includes('dest=$(cygpath -u "$dest")'));
    assert.ok(smoke.run.includes('tar -xzf apps/web/release/*.tar.gz -C "$dest"'), job);
    assert.match(smoke.env.WEQ_WEB_DIST, /runner\.temp/, job);
  }
  const webServerBuild = await readFile(join(root, 'apps/web/scripts/build-server.mjs'), 'utf8');
  assert.match(webServerBuild, /weq-authorization-helper/);
});

test('手动全平台预检启动真实桌面宿主和 Web 包，所有发布操作只在标签推送时执行', async () => {
  const { on, jobs } = load(await readFile(join(root, '.github/workflows/release.yml'), 'utf8'));
  assert.equal(on.workflow_dispatch.inputs.all_platforms.default, false);
  for (const name of ['gate', 'prepare', 'mac-merge-update-info', 'notes', 'publish']) {
    assert.equal(jobs[name].if, "github.event_name == 'push'", name);
  }
  for (const name of ['windows', 'linux-x64', 'linux-arm64', 'macos-x64', 'macos-arm64', 'web']) {
    const job = jobs[name];
    const candidate = jobs[`candidate-${name}`];
    assert.match(candidate.if, /inputs\.package_candidate && inputs\.all_platforms/);
    assert.equal(candidate.needs, undefined);
    assert.equal(candidate.permissions ?? 'read', 'read');
    assert.equal(candidate.steps, job.steps);
    if (name === 'windows') assert.match(job.if, /!inputs\.all_platforms/);
    else {
      assert.equal(job.if, "github.event_name == 'push'");
    }
    assert.deepEqual(job.needs, ['prepare', 'checks']);
    const probes =
      name === 'web'
        ? ['test:dist']
        : name.startsWith('macos-')
          ? ['verify-desktop-host.mjs', 'test:dist']
          : ['verify-desktop-host.mjs'];
    for (const probe of probes) {
      assert.ok(
        job.steps.some((step) => step.run?.includes(probe) && !step.if),
        `${name}:${probe}`,
      );
    }
    for (const step of job.steps) {
      const run = step.run ?? '';
      if (/gh release |--publish always|upload-enhancement-engines|set-version\.mjs/.test(run))
        assert.equal(step.if, "github.event_name == 'push'", step.name);
      if (run.includes('electron-builder --') && step.if !== "github.event_name == 'push'")
        assert.match(
          run,
          /--publish (?:never|\$\{\{ github.event_name == 'push' && 'always' \|\| 'never' \}\})/,
          name,
        );
    }
  }
});

test('发布预检和普通推送的 CI 独立排队，同一分支的新提交不会取消预检', async () => {
  const ci = load(await readFile(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const release = load(await readFile(join(root, '.github/workflows/release.yml'), 'utf8'));
  assert.notEqual(ci.name, release.name);
  assert.equal(release.jobs.checks.uses, './.github/workflows/ci.yml');
  assert.match(ci.concurrency.group, /github\.workflow.*github\.ref/);
});

test('macOS 与桌面打包的签名私钥仅出现在独立受控签名步骤', async () => {
  const workflow = load(await readFile(join(root, '.github/workflows/release.yml'), 'utf8'));
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const run = step.run ?? '';
      if (run.includes('electron-builder'))
        assert.equal(
          step.env?.WEQ_RELEASE_SIGNING_KEY,
          undefined,
          `${name} 打包步骤不得持有签名私钥`,
        );
      if (run.includes('verify-desktop-host.mjs') || run.includes('smoke'))
        assert.equal(
          step.env?.WEQ_RELEASE_SIGNING_KEY,
          undefined,
          `${name} smoke 不得持有签名私钥`,
        );
    }
  }
  for (const arch of ['x64', 'arm64']) {
    const steps = workflow.jobs[`macos-${arch}`].steps;
    const sign = steps.find((step) => step.run?.includes('sign-macos-weqbot-host.mjs'));
    assert.ok(sign, `macos-${arch} 缺少独立 Bot 签名步骤`);
    assert.match(sign.env.WEQ_RELEASE_SIGNING_KEY, /secrets\.WEQ_RELEASE_SIGNING_KEY/);
    assert.ok(!(sign.run ?? '').includes('electron-builder'));
    assert.ok(steps.some((step) => step.run?.includes('build-weqbot-host.mjs')));
    assert.ok(
      steps.some((step) => step.env?.WEQ_WEQBOT_HOST_PREBUILT === '1'),
      '打包钩子应复用预构建固定宿主',
    );
  }
  assert.doesNotMatch(
    await readFile(join(root, 'scripts/sign-macos.mjs'), 'utf8'),
    /WEQ_RELEASE_SIGNING_KEY/,
  );
  assert.match(
    await readFile(join(root, 'scripts/sign-macos-weqbot-host.mjs'), 'utf8'),
    /verifyHostBindingFiles/,
  );
  for (const name of ['windows', 'linux-x64', 'linux-arm64', 'macos-x64', 'macos-arm64']) {
    const steps = workflow.jobs[name].steps;
    const host = steps.findIndex((step) => step.run?.includes('build-weqbot-host.mjs'));
    assert.ok(host > 0, `${name} 缺少固定宿主预构建步骤`);
    assert.equal(steps[host].env?.WEQ_RELEASE_SIGNING_KEY, undefined);
    assert.match(steps[host].run ?? '', /SOURCE_COMMIT=\$\(git rev-parse HEAD\)/);
    assert.match(steps[host].run ?? '', /--source-commit "\$SOURCE_COMMIT"/);
    assert.doesNotMatch(steps[host].run ?? '', /--allow-unsealed-test-host/);
    const setup = steps
      .slice(0, host)
      .reverse()
      .find((step) => String(step.uses ?? '').startsWith('actions/setup-node@'));
    assert.equal(setup?.with?.['node-version'], '26.13.1', `${name} 应使用固定 SEA Node 26.13.1`);
    if (name.startsWith('macos')) {
      const sign = steps.find((step) => step.run?.includes('sign-macos-weqbot-host.mjs'));
      assert.match(sign.run ?? '', /--source-commit "\$\{\{ env\.SOURCE_COMMIT \}\}"/);
    } else {
      const sign = steps.find((step) => step.run?.includes('sign-host.mjs desktop'));
      assert.match(sign.env?.WEQ_WEQBOT_BINDING ?? '', /steps\.weqbot_host\.outputs\.binding_file/);
      assert.match(
        sign.env?.WEQ_WEQBOT_BINDING_SHA256 ?? '',
        /steps\.weqbot_host\.outputs\.binding_sha256/,
      );
      assert.match(sign.env?.WEQ_SOURCE_COMMIT ?? '', /env\.SOURCE_COMMIT/);
    }
  }
  assert.doesNotMatch(
    await readFile(join(root, '.github/workflows/release.yml'), 'utf8'),
    /allow-unsealed-test-host/,
  );
});
