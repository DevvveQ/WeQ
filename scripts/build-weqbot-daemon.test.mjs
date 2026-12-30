import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertNoNativeBinary,
  buildWeqbotDaemon,
  buildWeqbotHost,
} from './build-weqbot-daemon.mjs';
import { releaseDesktopManifest } from './prepare-electron-builder-manifest.mjs';

test('桌面打包清单只保留外部运行依赖，不追到工作区的 WeqBot 源码', async () => {
  const pkg = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url)));
  const { dependencies } = releaseDesktopManifest(pkg);
  assert.equal(pkg.dependencies['@weqbot/control'], 'workspace:*');
  assert.equal(dependencies['@weqbot/control'], undefined);
  assert.equal(dependencies['@weqbot/protocol'], undefined);
  assert.equal(dependencies['@trpc/server'], pkg.dependencies['@trpc/server']);
});

test('打包 daemon 入口在带空格的目录中仍执行参数校验', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-daemon-'));
  try {
    const output = join(dir, '含空格的安装目录 sample', 'weqbot-daemon.mjs');
    await buildWeqbotDaemon(output);
    await assertNoNativeBinary(output);
    assert.throws(
      () => execFileSync(process.execPath, [output], { stdio: 'pipe', timeout: 5000 }),
      (error) => error.status === 2 && String(error.stderr).includes('--account'),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('桌面打包构建固定 Bot 宿主并覆盖外部文件清单与共享 native', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-bot-host-'));
  try {
    const platform = process.platform;
    const arch = process.arch;
    const nativeDir = join(dir, 'native', platform, arch);
    await mkdir(nativeDir, { recursive: true });
    await writeFile(join(nativeDir, 'nt_helper.node'), Buffer.alloc(512, 0x4d5a));
    const marker = join(dir, 'native', '.installed.json');
    const pin = join(dir, 'native', 'pinned.json');
    await writeFile(marker, '{"tag":"fixture"}\n');
    await writeFile(pin, '{"tag":"fixture"}\n');
    const stageDir = join(dir, 'resources', 'weqbot');
    const result = await buildWeqbotHost({
      platform,
      arch,
      version: '0.0.0-test',
      stageDir,
      nativeDir,
      markerFile: marker,
      pinFile: pin,
      skipExecutable: true,
    });
    const hostName = platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
    assert.equal(result.outfile, join(stageDir, hostName));
    assert.equal(existsSync(result.outfile), false);
    assert.ok(await readFile(join(stageDir, 'packages/node/config.example.json')));
    // 桌面布局不复制第二份 native；宿主清单直接引用安装根的 native 文件。
    const hostPrefix = platform === 'darwin' ? 'resources/weqbot' : 'resources/resources/weqbot';
    assert.equal(
      Object.keys(result.files).includes(`${hostPrefix}/packages/node/src/cli.mjs`),
      true,
    );
    assert.equal(
      result.files[`native/${platform}/${arch}/nt_helper.node`],
      (await import('node:crypto'))
        .createHash('sha256')
        .update(Buffer.alloc(512, 0x4d5a))
        .digest('hex'),
    );
    assert.equal(result.hostPath, result.outfile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('按真实 electron-builder 配置推导五端固定宿主与共享 native 路径', async () => {
  const { deriveAllWeqbotLayouts } = await import('./weqbot-layout.mjs');
  const { assertSeaNodeVersion } = await import('../vendor/weqbot/scripts/sea-runtime.mjs');
  const { createHostBinding, verifyHostBindingFiles } = await import('./weqbot-host-binding.mjs');
  const layouts = deriveAllWeqbotLayouts();
  const byTarget = Object.fromEntries(layouts.map((item) => [item.target, item]));
  for (const target of ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) {
    const [platform, arch] = target.split('-');
    const layout = byTarget[target];
    assert.ok(layout);
    assert.equal(
      layout.hostRoot,
      platform === 'darwin' ? 'Contents/Resources/resources/weqbot' : 'resources/resources/weqbot',
    );
    assert.equal(layout.base, platform === 'darwin' ? '../..' : '../../..');
    assert.equal(
      layout.hostPrefix,
      platform === 'darwin' ? 'resources/weqbot' : 'resources/resources/weqbot',
    );
    assert.equal(
      layout.marker,
      platform === 'darwin'
        ? 'Contents/Resources/native/.installed.json'
        : 'native/.installed.json',
    );
    assert.equal(
      layout.pin,
      platform === 'darwin' ? 'Contents/Resources/native/pinned.json' : 'native/pinned.json',
    );
    assert.equal(
      layout.nativeAddon,
      `${platform === 'darwin' ? 'Contents/Resources/' : ''}native/${platform}/${arch}/nt_helper.node`,
    );
  }
  for (const version of ['22.23.5', '24.22.3', '25.9.0', '26.13.0', '27.0.0']) {
    assert.throws(() => assertSeaNodeVersion(version), /Node 26\.13\.1/);
  }
  assert.doesNotThrow(() => assertSeaNodeVersion('26.13.1'));
  assert.doesNotThrow(() => assertSeaNodeVersion('26.15.1'));
  assert.equal(typeof createHostBinding, 'function');
  assert.equal(typeof verifyHostBindingFiles, 'function');
});

async function makeHostFixture({
  base,
  platform = process.platform,
  arch = process.arch,
  version = '1.2.3',
  sourceCommit = 'c'.repeat(40),
}) {
  const { createHash } = await import('node:crypto');
  const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = join(base, 'repo');
  const stageDir = join(root, 'resources', 'weqbot');
  const hostPrefix = platform === 'darwin' ? 'resources/weqbot' : 'resources/resources/weqbot';
  const hostBase = platform === 'darwin' ? '../..' : '../../..';
  const hostName = platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
  const magic =
    platform === 'win32'
      ? Buffer.from('MZ', 'ascii')
      : platform === 'darwin'
        ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
        : Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
  const files = new Map();
  function writeStage(rel, bytes, mode = 0o644) {
    const file = join(stageDir, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, bytes);
    if (process.platform !== 'win32') chmodSync(file, mode);
    files.set(rel, createHash('sha256').update(bytes).digest('hex'));
  }
  writeStage('bot-entry.cjs', 'module.exports = (target) => import(target);\n');
  writeStage('packages/node/config.example.json', '{}\n');
  writeStage('packages/node/src/cli.mjs', '// cli\n');
  writeStage('packages/node/src/daemon.mjs', '// daemon\n');
  const hostPath = join(stageDir, hostName);
  const nativeDir = `native/${platform}/${arch}`;
  const nativeFile = join(root, 'native', platform, arch, 'nt_helper.node');
  mkdirSync(join(nativeFile, '..'), { recursive: true });
  writeFileSync(
    nativeFile,
    platform === 'darwin'
      ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
      : Buffer.from(`synthetic native ${platform}-${arch}\n`),
  );
  const marker = join(root, 'native', '.installed.json');
  const pin = join(root, 'native', 'pinned.json');
  writeFileSync(marker, '{"tag":"fixture"}\n');
  writeFileSync(pin, '{"tag":"fixture"}\n');
  const manifest = {
    schemaVersion: 1,
    role: 'bot',
    version,
    platform,
    arch,
    base: hostBase,
    hostPrefix,
    nativeDir,
    buildNodeVersion: '26.13.1',
    files: {
      ...Object.fromEntries([...files].map(([rel, digest]) => [`${hostPrefix}/${rel}`, digest])),
      [`${nativeDir}/nt_helper.node`]: createHash('sha256')
        .update(await readFile(nativeFile))
        .digest('hex'),
      'native/.installed.json': createHash('sha256')
        .update(await readFile(marker))
        .digest('hex'),
      'native/pinned.json': createHash('sha256')
        .update(await readFile(pin))
        .digest('hex'),
    },
  };
  // 合成夹具仅用于绑定/签名校验：把 manifest 原始字节放进假宿主，模拟 SEA 嵌入清单。
  const hostBytes = Buffer.concat([
    magic,
    Buffer.from(`synthetic host fixture ${platform}-${arch}\n`),
    Buffer.from(JSON.stringify(manifest)),
  ]);
  writeFileSync(hostPath, hostBytes);
  if (process.platform !== 'win32') chmodSync(hostPath, 0o755);
  const { createHostBinding } = await import('./weqbot-host-binding.mjs');
  const binding = createHostBinding({
    stageDir,
    platform,
    arch,
    version,
    sourceCommit,
    manifest,
  });
  return {
    root,
    stageDir,
    hostPrefix,
    hostName,
    hostPath,
    hostBytes,
    manifest,
    binding,
    sourceCommit,
    version,
    platform,
    arch,
    nativeFile,
    marker,
    pin,
  };
}

async function materializeFixtureApp(fixture, base, name = 'app') {
  const { chmodSync, cpSync, mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const appRoot = join(base, name);
  mkdirSync(appRoot, { recursive: true });
  const resourceBase =
    fixture.platform === 'darwin' ? join(appRoot, 'Contents', 'Resources') : appRoot;
  mkdirSync(resourceBase, { recursive: true });
  for (const key of Object.keys(fixture.manifest.files)) {
    const prefix = `${fixture.hostPrefix}/`;
    const source = key.startsWith(prefix)
      ? join(fixture.stageDir, key.slice(prefix.length))
      : join(fixture.root, key);
    const target = join(resourceBase, key);
    mkdirSync(join(target, '..'), { recursive: true });
    cpSync(source, target);
  }
  const hostPrefix = fixture.hostPrefix === '.' ? '' : fixture.hostPrefix;
  const hostTarget = join(resourceBase, hostPrefix, fixture.hostName);
  mkdirSync(join(hostTarget, '..'), { recursive: true });
  cpSync(fixture.hostPath, hostTarget);
  if (process.platform !== 'win32') chmodSync(hostTarget, 0o755);
  return appRoot;
}

test('真正调用 beforePack 钩子：预构建复用并核对绑定，缺件/缺绑定拒绝', async () => {
  const { default: prepareDesktopPackage } = await import('./prepare-desktop-package.mjs');
  const { createRequire } = await import('node:module');
  const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
  const { Arch } = requireDesktop('electron-builder');
  const context = { electronPlatformName: 'win32', arch: Arch.x64 };
  const calls = [];
  const deps = {
    buildWeqbotHost: async (options) => {
      calls.push(options);
      if (process.env.WEQ_WEQBOT_HOST_PREBUILT === '1') throw new Error('预构建模式不应重建');
    },
    prepareRemoteNetwork: (ctx) => calls.push({ remote: ctx.electronPlatformName }),
    prepareEnhancementEngines: async (options) => calls.push({ engines: options }),
  };
  const saved = process.env.WEQ_WEQBOT_HOST_PREBUILT;
  const dir = await mkdtemp(join(tmpdir(), 'weq-prebuilt-hook-'));
  try {
    delete process.env.WEQ_WEQBOT_HOST_PREBUILT;
    await prepareDesktopPackage(context, { ...deps, root: dir });
    assert.deepEqual(calls[0], { platform: 'win32', arch: 'x64' });
    assert.deepEqual(calls[1], { remote: 'win32' });

    calls.length = 0;
    process.env.WEQ_WEQBOT_HOST_PREBUILT = '1';
    await assert.rejects(
      () => prepareDesktopPackage(context, { ...deps, root: dir }),
      /缺少预构建固定宿主/,
    );
    assert.equal(calls.length, 0);
  } finally {
    if (saved === undefined) delete process.env.WEQ_WEQBOT_HOST_PREBUILT;
    else process.env.WEQ_WEQBOT_HOST_PREBUILT = saved;
    await rm(dir, { recursive: true, force: true });
  }

  // 预构建成功：复用 Node 26 构建产物，校验绑定和全部外部文件后再进入打包。
  const platform = process.platform;
  const arch = process.arch;
  const fixtureDir = await mkdtemp(join(tmpdir(), 'weq-prebuilt-pass-'));
  try {
    const fixture = await makeHostFixture({ base: fixtureDir, platform, arch });
    const target = `${platform}-${arch}`;
    const { bindingPathFor } = await import('./weqbot-host-binding.mjs');
    const { mkdir, writeFile } = await import('node:fs/promises');
    const bindingFile = bindingPathFor(fixture.root, target);
    await mkdir(join(bindingFile, '..'), { recursive: true });
    await writeFile(bindingFile, `${JSON.stringify(fixture.binding, null, 2)}\n`);
    const platformName = platform === 'win32' ? 'win' : platform;
    const hookContext = { electronPlatformName: platformName, arch: Arch[arch] };
    calls.length = 0;
    process.env.WEQ_WEQBOT_HOST_PREBUILT = '1';
    await prepareDesktopPackage(hookContext, {
      root: fixture.root,
      buildWeqbotHost: deps.buildWeqbotHost,
      prepareRemoteNetwork: deps.prepareRemoteNetwork,
      prepareEnhancementEngines: deps.prepareEnhancementEngines,
    });
    assert.equal(
      calls.some((item) => item?.platform),
      false,
      '预构建模式不得重建宿主',
    );
    assert.ok(calls.some((item) => item?.remote === platform));
    // 缺件/摘要篡改/缺绑定都必须在 beforePack 失败
    const cliFile = join(fixture.stageDir, 'packages/node/src/cli.mjs');
    const original = await readFile(cliFile);
    await writeFile(cliFile, 'tampered\n');
    await assert.rejects(
      () =>
        prepareDesktopPackage(hookContext, {
          root: fixture.root,
          prepareRemoteNetwork: deps.prepareRemoteNetwork,
          prepareEnhancementEngines: deps.prepareEnhancementEngines,
        }),
      /摘要不符/,
    );
    await writeFile(cliFile, original);
    await rm(bindingFile);
    await assert.rejects(
      () =>
        prepareDesktopPackage(hookContext, {
          root: fixture.root,
          prepareRemoteNetwork: deps.prepareRemoteNetwork,
          prepareEnhancementEngines: deps.prepareEnhancementEngines,
        }),
      /缺少预构建固定宿主绑定/,
    );
  } finally {
    if (saved === undefined) delete process.env.WEQ_WEQBOT_HOST_PREBUILT;
    else process.env.WEQ_WEQBOT_HOST_PREBUILT = saved;
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

test('宿主绑定：外部文件清单与可执行最终摘要分开，缺件/自引用/错误目标/摘要不符拒绝', async () => {
  const base = await mkdtemp(join(tmpdir(), 'weq-binding-'));
  try {
    const fixture = await makeHostFixture({ base });
    const { createHostBinding, verifyHostBindingFiles, loadHostBindingFile, sha256File } =
      await import('./weqbot-host-binding.mjs');
    assert.equal(
      Object.hasOwn(fixture.binding.manifest.files, `${fixture.hostPrefix}/${fixture.hostName}`),
      false,
    );
    assert.equal(fixture.binding.host.sha256, sha256File(fixture.hostPath));
    assert.equal(fixture.binding.host.buildSha256, fixture.binding.host.sha256);
    assert.equal(
      fixture.binding.native.path,
      `native/${fixture.platform}/${fixture.arch}/nt_helper.node`,
    );
    assert.equal(
      fixture.binding.native.sha256,
      fixture.binding.manifest.files[fixture.binding.native.path],
    );
    assert.equal(fixture.binding.native.protected, true);
    const appRoot = await materializeFixtureApp(fixture, base);
    const verified = verifyHostBindingFiles({
      appRoot,
      platform: fixture.platform,
      binding: fixture.binding,
      expected: { version: fixture.version, sourceCommit: fixture.sourceCommit },
    });
    assert.equal(verified.hostSha256, fixture.binding.host.sha256);

    // 缺件、摘要篡改、错误目标、错误版本/源码提交
    const cliKey = `${fixture.hostPrefix}/packages/node/src/cli.mjs`;
    const cliFile = join(
      fixture.platform === 'darwin' ? join(appRoot, 'Contents', 'Resources') : appRoot,
      cliKey,
    );
    const originalCli = await readFile(cliFile);
    await writeFile(cliFile, 'tampered\n');
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot,
          platform: fixture.platform,
          binding: fixture.binding,
          expected: { version: fixture.version, sourceCommit: fixture.sourceCommit },
        }),
      /摘要不符/,
    );
    await rm(cliFile);
    assert.throws(
      () =>
        verifyHostBindingFiles({ appRoot, platform: fixture.platform, binding: fixture.binding }),
      /缺件/,
    );
    await writeFile(cliFile, originalCli);
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot,
          platform: fixture.platform,
          binding: fixture.binding,
          expected: { sourceCommit: 'd'.repeat(40) },
        }),
      /sourceCommit 不符/,
    );
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot,
          platform: fixture.platform,
          binding: fixture.binding,
          expected: { version: '9.9.9' },
        }),
      /version 不符/,
    );
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot,
          platform: fixture.platform === 'darwin' ? 'linux' : 'darwin',
          binding: fixture.binding,
        }),
      /目标不符/,
    );
    const hostFile = join(
      fixture.platform === 'darwin'
        ? join(appRoot, 'Contents', 'Resources', fixture.hostPrefix, fixture.hostName)
        : join(appRoot, fixture.hostPrefix, fixture.hostName),
    );
    const originalHost = await readFile(hostFile);
    await writeFile(hostFile, Buffer.concat([originalHost, Buffer.from('x')]));
    assert.throws(
      () =>
        verifyHostBindingFiles({ appRoot, platform: fixture.platform, binding: fixture.binding }),
      /摘要不符/,
    );
    await writeFile(hostFile, originalHost);

    // 构造绑定阶段拒绝：缺关键文件、自引用、stage 缺件/多余文件、错误平台魔数
    const { clone } = { clone: (value) => JSON.parse(JSON.stringify(value)) };
    const missingManifest = clone(fixture.manifest);
    delete missingManifest.files[`${fixture.hostPrefix}/packages/node/src/cli.mjs`];
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: fixture.sourceCommit,
          manifest: missingManifest,
        }),
      /缺少关键外部文件/,
    );
    const selfRef = clone(fixture.manifest);
    selfRef.files[`${fixture.hostPrefix}/${fixture.hostName}`] = sha256File(fixture.hostPath);
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: fixture.sourceCommit,
          manifest: selfRef,
        }),
      /自引用/,
    );
    const wrongTarget = clone(fixture.manifest);
    wrongTarget.platform = fixture.platform === 'darwin' ? 'linux' : 'darwin';
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: fixture.sourceCommit,
          manifest: wrongTarget,
        }),
      /目标不符/,
    );
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: '9.9.9',
          sourceCommit: fixture.sourceCommit,
          manifest: fixture.manifest,
        }),
      /版本/,
    );
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: 'not-a-commit',
          manifest: fixture.manifest,
        }),
      /40 位/,
    );
    const extra = join(fixture.stageDir, 'unbound.txt');
    await writeFile(extra, 'extra\n');
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: fixture.sourceCommit,
          manifest: fixture.manifest,
        }),
      /未绑定外部文件/,
    );
    await rm(extra);
    await writeFile(cliFile, originalCli);
    const stageCli = join(fixture.stageDir, 'packages/node/src/cli.mjs');
    const savedCli = await readFile(stageCli);
    await rm(stageCli);
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: fixture.sourceCommit,
          manifest: fixture.manifest,
        }),
      /缺少清单外部文件/,
    );
    await writeFile(stageCli, savedCli);
    const hostMagic = Buffer.from(originalHost);
    hostMagic[0] ^= 0xff;
    await writeFile(fixture.hostPath, hostMagic);
    assert.throws(
      () =>
        createHostBinding({
          stageDir: fixture.stageDir,
          platform: fixture.platform,
          arch: fixture.arch,
          version: fixture.version,
          sourceCommit: fixture.sourceCommit,
          manifest: fixture.manifest,
        }),
      /平台魔数/,
    );
    // 绑定文件缺失/摘要不符/缺 hash
    const bindingFile = join(base, 'binding.json');
    const bindingBytes = Buffer.from(`${JSON.stringify(fixture.binding)}\n`);
    await writeFile(bindingFile, bindingBytes);
    const bindingSha = (await import('node:crypto'))
      .createHash('sha256')
      .update(bindingBytes)
      .digest('hex');
    assert.equal(loadHostBindingFile(bindingFile, bindingSha).sha256, bindingSha);
    assert.throws(() => loadHostBindingFile(bindingFile), /缺少宿主绑定文件 SHA-256/);
    assert.throws(() => loadHostBindingFile(bindingFile, '0'.repeat(64)), /摘要与受控审核值不符/);
    assert.throws(
      () => loadHostBindingFile(join(base, 'missing.json'), bindingSha),
      /缺少宿主绑定文件/,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('macOS 受控签名核对 codesign 前后绑定与最终实际字节，记录准确摘要并拒绝篡改', async () => {
  const { createHash, generateKeyPairSync, createPublicKey } = await import('node:crypto');
  const { existsSync } = await import('node:fs');
  const { chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { verifyHost } = await import('../vendor/weqbot/scripts/host-proof.mjs');
  const { signMacosWeqbotHost } = await import('./sign-macos-weqbot-host.mjs');
  const { sha256File, verifyHostBindingFiles, bindingPathFor } = await import(
    './weqbot-host-binding.mjs'
  );
  const base = await mkdtemp(join(tmpdir(), 'weq-mac-binding-'));
  try {
    const fixture = await makeHostFixture({
      base,
      platform: 'darwin',
      arch: 'x64',
      version: '1.2.3',
      sourceCommit: 'c'.repeat(40),
    });
    const app = await materializeFixtureApp(fixture, base, 'weQ.app');
    const hostRoot = join(app, 'Contents', 'Resources', 'resources', 'weqbot');
    const hostPath = join(hostRoot, fixture.hostName);
    if (process.platform !== 'win32') chmodSync(hostPath, 0o755);
    const bindingFile = bindingPathFor(fixture.root, 'darwin-x64');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(bindingFile, '..'), { recursive: true });
    const bindingBytes = Buffer.from(`${JSON.stringify(fixture.binding)}\n`);
    await writeFile(bindingFile, bindingBytes);
    const bindingSha = createHash('sha256').update(bindingBytes).digest('hex');
    const keys = generateKeyPairSync('ed25519');
    const publicKeys = [createPublicKey(keys.privateKey).export({ type: 'spki', format: 'pem' })];
    const common = {
      app,
      bindingFile,
      expectedBindingSha256: bindingSha,
      target: 'darwin-x64',
      version: '1.2.3',
      sourceCommit: 'c'.repeat(40),
      privateKey: keys.privateKey,
      publicKeys,
      codesignHost: async () => {},
    };
    const originalHost = await readFile(hostPath);
    const originalExternal = await readFile(join(hostRoot, 'packages/node/src/cli.mjs'));

    // 签名前必须核对绑定文件摘要、目标、版本、源码提交与全部外部文件
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, bindingFile: undefined }),
      /需要 --app/,
    );
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, expectedBindingSha256: '0'.repeat(64) }),
      /绑定文件摘要与受控审核值不符/,
    );
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, target: 'darwin-arm64' }),
      /目标或版本不符/,
    );
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, version: '9.9.9' }),
      /目标或版本不符/,
    );
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, sourceCommit: 'd'.repeat(40) }),
      /源码提交不符/,
    );
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, sourceCommit: undefined }),
      /需要 --version 与 --source-commit/,
    );
    await writeFile(hostPath, Buffer.concat([originalHost, Buffer.from('pre-tamper')]));
    await assert.rejects(
      () => signMacosWeqbotHost({ ...common, codesign: async () => {} }),
      /摘要不符/,
    );
    await writeFile(hostPath, originalHost);

    // 成功签名：codesign 前已有 64 字节宿主证明，codesign 回调后按最终实际字节复核并返回摘要
    let codesignCalls = 0;
    const signed = await signMacosWeqbotHost({
      ...common,
      codesign: async ({ hostRoot: root }) => {
        codesignCalls += 1;
        const sig = join(root, 'weq-bot.sig');
        assert.equal(existsSync(sig), true);
        assert.equal((await readFile(sig)).length, 64);
      },
    });
    assert.equal(codesignCalls, 1);
    assert.equal(signed.hostSha256Before, fixture.binding.host.sha256);
    assert.equal(signed.hostSha256Before, fixture.binding.host.buildSha256);
    assert.equal(signed.nativeSha256, fixture.binding.native.sha256);
    assert.equal(signed.hostSha256, sha256File(hostPath));
    assert.equal(signed.hostSha256Before, signed.hostSha256);
    assert.equal(signed.manifestFilesVerified, Object.keys(fixture.manifest.files).length);
    verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
    const finalCheck = verifyHostBindingFiles({
      appRoot: app,
      platform: 'darwin',
      binding: fixture.binding,
      expected: { version: '1.2.3', sourceCommit: 'c'.repeat(40) },
    });
    assert.equal(finalCheck.hostSha256, signed.hostSha256);

    // codesign 之后外部文件或宿主字节变化必须拒绝
    await writeFile(join(hostRoot, 'packages/node/src/cli.mjs'), 'tampered-after\n');
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot: app,
          platform: 'darwin',
          binding: fixture.binding,
          expected: { version: '1.2.3', sourceCommit: 'c'.repeat(40) },
        }),
      /摘要不符/,
    );
    await writeFile(join(hostRoot, 'packages/node/src/cli.mjs'), originalExternal);
    await writeFile(hostPath, originalHost);
    // codesign 若重新签嵌套宿主改变字节：按最终实际字节重签 weq-bot.sig 并再次封存，记录新摘要
    let mutated = false;
    let adaptiveCalls = 0;
    const adapted = await signMacosWeqbotHost({
      ...common,
      codesign: async ({ hostRoot: root }) => {
        adaptiveCalls += 1;
        if (!mutated) {
          mutated = true;
          await writeFile(
            join(root, fixture.hostName),
            Buffer.concat([originalHost, Buffer.from('changed-by-codesign')]),
          );
        }
      },
    });
    assert.equal(adaptiveCalls, 2);
    assert.notEqual(adapted.hostSha256Before, adapted.hostSha256);
    assert.equal(adapted.bindingHostSha256, fixture.binding.host.sha256);
    assert.equal(adapted.hostSha256, sha256File(hostPath));
    verifyHost(hostRoot, 'bot', publicKeys, 'darwin');
    verifyHostBindingFiles({
      appRoot: app,
      platform: 'darwin',
      binding: fixture.binding,
      expected: { version: '1.2.3', sourceCommit: 'c'.repeat(40) },
      expectedHostSha256: adapted.hostSha256,
    });
    // codesign 每次持续改变宿主字节时拒绝，避免记录不可稳定验证的证明
    await writeFile(hostPath, originalHost);
    await assert.rejects(
      () =>
        signMacosWeqbotHost({
          ...common,
          codesign: async ({ hostRoot: root }) => {
            const bytes = await readFile(join(root, fixture.hostName));
            await writeFile(join(root, fixture.hostName), Buffer.concat([bytes, Buffer.from('x')]));
          },
        }),
      /持续变化/,
    );
    await writeFile(hostPath, originalHost);
    // 最终宿主字节若丢失嵌入清单（即使摘要按实际值记录）也必须拒绝
    const manifestLost = Buffer.concat([
      Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
      Buffer.from('embedded-manifest-removed'),
    ]);
    await writeFile(hostPath, manifestLost);
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot: app,
          platform: 'darwin',
          binding: fixture.binding,
          expected: { version: '1.2.3', sourceCommit: 'c'.repeat(40) },
          expectedHostSha256: createHash('sha256').update(manifestLost).digest('hex'),
        }),
      /嵌入清单/,
    );
    await writeFile(hostPath, originalHost);
    // 错误目标/Mac 架构绑定：文件内容与摘要一致但目标不是 macOS x64
    const wrongPlatformBinding = {
      ...fixture.binding,
      platform: 'linux',
      target: 'linux-x64',
      arch: 'x64',
    };
    const wrongBindingFile = join(base, 'wrong-binding.json');
    const wrongBindingBytes = Buffer.from(`${JSON.stringify(wrongPlatformBinding)}\n`);
    await writeFile(wrongBindingFile, wrongBindingBytes);
    await assert.rejects(
      () =>
        signMacosWeqbotHost({
          ...common,
          bindingFile: wrongBindingFile,
          expectedBindingSha256: createHash('sha256').update(wrongBindingBytes).digest('hex'),
        }),
      /目标|版本|平台/,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('macOS 真实首轮打包签名顺序：osx-sign 枚举跳过受保护 native 与固定宿主，受控步骤再定稿宿主最终摘要', async () => {
  const { createHash, createPublicKey, generateKeyPairSync } = await import('node:crypto');
  const { createRequire } = await import('node:module');
  const { appendFile } = await import('node:fs/promises');
  const { join, dirname, resolve } = await import('node:path');
  const { verifyHost } = await import('../vendor/weqbot/scripts/host-proof.mjs');
  const { signMacosWeqbotHost } = await import('./sign-macos-weqbot-host.mjs');
  const { macSigningOptions, isProtectedMacSignPath } = await import('./sign-macos.mjs');
  const { sha256File, verifyHostBindingFiles } = await import('./weqbot-host-binding.mjs');
  const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
  const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
  const libraryRequire = createRequire(builderRequire.resolve('app-builder-lib'));
  const { load } = libraryRequire('js-yaml');
  const { MacTargetHelper } = libraryRequire('app-builder-lib/out/mac/MacTargetHelper');
  const { Arch } = desktopRequire('electron-builder');
  const osxSignDir = dirname(desktopRequire.resolve('@electron/osx-sign'));
  const { walkAsync } = desktopRequire(join(osxSignDir, 'util.js'));
  const config = load(
    await readFile(new URL('../apps/desktop/electron-builder.yml', import.meta.url), 'utf8'),
  );
  assert.ok(Array.isArray(config.mac.signIgnore), 'electron-builder 必须配置 mac.signIgnore');
  assert.ok(config.mac.signIgnore.length >= 2);
  const buildResourcesDir = resolve(new URL('../apps/desktop/build', import.meta.url).pathname);

  async function firstPassSignatureOptions(app, arch) {
    const handler = new MacTargetHelper({
      config: { electronVersion: '38.0.0' },
      resourceList: Promise.resolve([]),
      platformSpecificBuildOptions: config.mac,
      getResource: async () => undefined,
      expandArch: (dest) => (Array.isArray(dest) ? dest : [dest]),
      info: { buildResourcesDir },
    });
    const signOptions = await handler.buildSignOptions(
      app,
      { name: '-' },
      'distribution',
      false,
      config.mac,
      '/fixture/keychain',
      Arch[arch],
    );
    return macSigningOptions(signOptions, { WEQ_MAC_SIGNING_MODE: 'self-signed' });
  }

  for (const arch of ['x64', 'arm64']) {
    const base = await mkdtemp(join(tmpdir(), `weq-mac-first-pass-${arch}-`));
    try {
      const fixture = await makeHostFixture({ base, platform: 'darwin', arch });
      const app = await materializeFixtureApp(fixture, base, 'weQ.app');
      const hostRel = '/Contents/Resources/resources/weqbot/weq-bot';
      const nativeRel = `/Contents/Resources/native/darwin/${arch}/nt_helper.node`;
      assert.equal(isProtectedMacSignPath(`${app}${hostRel}`), true);
      assert.equal(isProtectedMacSignPath(`${app}${nativeRel}`), true);
      assert.equal(
        isProtectedMacSignPath(
          `${app}/Contents/Frameworks/Electron Framework.framework/Electron Framework`,
        ),
        false,
      );
      const firstPassOptions = await firstPassSignatureOptions(app, arch);
      const files = await walkAsync(join(app, 'Contents'));
      const hostFile = files.find((file) => file.endsWith(hostRel));
      const nativeFile = files.find((file) => file.endsWith(nativeRel));
      assert.ok(hostFile, `真实 osx-sign 枚举应包含宿主：${files.join(', ')}`);
      assert.ok(nativeFile, `真实 osx-sign 枚举应包含受保护 native：${files.join(', ')}`);
      assert.equal(firstPassOptions.ignore(hostFile), true);
      assert.equal(firstPassOptions.ignore(nativeFile), true);
      assert.equal(firstPassOptions.ignore(`${app}/Contents/Resources/unrelated.node`), false);
      const hostBefore = await readFile(hostFile);
      const nativeBefore = await readFile(nativeFile);
      // 模拟 electron-builder 首轮 @electron/osx-sign：非忽略二进制会被重签改动，受保护两项必须跳过。
      for (const file of files) {
        if (firstPassOptions.ignore(file)) continue;
        await appendFile(file, '\nsynthetic first-pass code signature\n');
      }
      assert.deepEqual(await readFile(hostFile), hostBefore);
      assert.deepEqual(await readFile(nativeFile), nativeBefore);

      // 首轮签名之后进入独立受控步骤：核对构建绑定后完成宿主最终签名/weq-bot.sig/外层封存。
      const bindingFile = join(base, 'binding.json');
      const bindingBytes = Buffer.from(`${JSON.stringify(fixture.binding)}\n`);
      await writeFile(bindingFile, bindingBytes);
      const keys = generateKeyPairSync('ed25519');
      const publicKeys = [createPublicKey(keys.privateKey).export({ type: 'spki', format: 'pem' })];
      let hostSignCalls = 0;
      let outerCalls = 0;
      const result = await signMacosWeqbotHost({
        app,
        bindingFile,
        expectedBindingSha256: createHash('sha256').update(bindingBytes).digest('hex'),
        target: `darwin-${arch}`,
        version: fixture.version,
        sourceCommit: fixture.sourceCommit,
        privateKey: keys.privateKey,
        publicKeys,
        keychain: '/fixture/keychain',
        codesignHost: async ({ host }) => {
          hostSignCalls += 1;
          await appendFile(host, '\nsynthetic final fixed-cert host code signature\n');
        },
        codesign: async () => {
          outerCalls += 1;
        },
      });
      assert.equal(hostSignCalls, 1);
      assert.equal(outerCalls, 1);
      assert.equal(result.hostSha256Before, fixture.binding.host.buildSha256);
      assert.notEqual(result.hostSha256, result.hostSha256Before);
      assert.equal(result.hostSha256, sha256File(hostFile));
      assert.equal(result.nativeSha256, fixture.binding.native.sha256);
      assert.equal(sha256File(nativeFile), fixture.binding.native.sha256);
      verifyHost(join(app, 'Contents/Resources/resources/weqbot'), 'bot', publicKeys, 'darwin');
      verifyHostBindingFiles({
        appRoot: app,
        platform: 'darwin',
        binding: fixture.binding,
        expected: { version: fixture.version, sourceCommit: fixture.sourceCommit },
        expectedHostSha256: result.hostSha256,
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  // 首轮若错误改动受保护 native 或宿主，受控步骤必须在宿主最终签名前拒绝，不得信任当前磁盘字节。
  for (const [label, rel] of [
    ['native', '/Contents/Resources/native/darwin/x64/nt_helper.node'],
    ['host', '/Contents/Resources/resources/weqbot/weq-bot'],
  ]) {
    const base = await mkdtemp(join(tmpdir(), `weq-mac-first-pass-bad-${label}-`));
    try {
      const fixture = await makeHostFixture({ base, platform: 'darwin', arch: 'x64' });
      const app = await materializeFixtureApp(fixture, base, 'weQ.app');
      await appendFile(join(app, rel), '\nunexpected first-pass mutation\n');
      const bindingFile = join(base, 'binding.json');
      const bindingBytes = Buffer.from(`${JSON.stringify(fixture.binding)}\n`);
      await writeFile(bindingFile, bindingBytes);
      const keys = generateKeyPairSync('ed25519');
      const publicKeys = [createPublicKey(keys.privateKey).export({ type: 'spki', format: 'pem' })];
      let hostSignCalls = 0;
      let outerCalls = 0;
      await assert.rejects(
        () =>
          signMacosWeqbotHost({
            app,
            bindingFile,
            expectedBindingSha256: createHash('sha256').update(bindingBytes).digest('hex'),
            target: 'darwin-x64',
            version: fixture.version,
            sourceCommit: fixture.sourceCommit,
            privateKey: keys.privateKey,
            publicKeys,
            keychain: '/fixture/keychain',
            codesignHost: async () => {
              hostSignCalls += 1;
            },
            codesign: async () => {
              outerCalls += 1;
            },
          }),
        /摘要不符|构建绑定|受保护 native/,
      );
      assert.equal(hostSignCalls, 0, `${label} 变更时不得进入宿主最终签名`);
      assert.equal(outerCalls, 0, `${label} 变更时不得进入外层封存`);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }
});

test('固定 worker 暂存副本与 out/main 一致，避免 electron-builder 排除 asar 内条目', async () => {
  const { FIXED_WORKERS, stageFixedDesktopWorkers } = await import('./prepare-desktop-package.mjs');
  const root = await mkdtemp(join(tmpdir(), 'weq-worker-stage-'));
  try {
    const source = join(root, 'apps/desktop/out/main');
    await mkdir(source, { recursive: true });
    for (const name of [...FIXED_WORKERS, 'unusedWorker.mjs']) {
      await writeFile(join(source, name), `// ${name}\n`);
    }
    const previous = process.env.WEQ_DESKTOP_OUT;
    delete process.env.WEQ_DESKTOP_OUT;
    try {
      stageFixedDesktopWorkers(root);
    } finally {
      if (previous !== undefined) process.env.WEQ_DESKTOP_OUT = previous;
    }
    const staged = join(root, 'apps/desktop/.artifacts/desktop-workers');
    for (const name of FIXED_WORKERS) {
      assert.deepEqual(await readFile(join(staged, name)), await readFile(join(source, name)));
    }
    assert.equal(existsSync(join(staged, 'unusedWorker.mjs')), false);
    // 已存在 out/main 但缺固定 worker 时必须失败
    await rm(join(source, FIXED_WORKERS[0]));
    assert.throws(() => stageFixedDesktopWorkers(root), /缺少固定 worker/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
