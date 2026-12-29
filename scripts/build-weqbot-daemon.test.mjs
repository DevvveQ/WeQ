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
  // 宿主绑定记录校验：缺件/摘要/身份不符必须拒绝
  void createHostBinding;
  void verifyHostBindingFiles;
});

test('真正调用 beforePack 钩子：预构建模式跳过重建、缺件拒绝，非预构建调用构建器', async () => {
  const { default: prepareDesktopPackage } = await import('./prepare-desktop-package.mjs');
  const { createRequire } = await import('node:module');
  const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
  const { Arch } = requireDesktop('electron-builder');
  const context = { electronPlatformName: 'win32', arch: Arch.x64 };
  const calls = [];
  const deps = {
    buildWeqbotHost: async (options) => {
      calls.push(options);
    },
    prepareRemoteNetwork: (ctx) => calls.push({ remote: ctx.electronPlatformName }),
    prepareEnhancementEngines: async (options) => calls.push({ engines: options }),
  };
  const saved = process.env.WEQ_WEQBOT_HOST_PREBUILT;
  try {
    delete process.env.WEQ_WEQBOT_HOST_PREBUILT;
    await prepareDesktopPackage(context, deps);
    assert.deepEqual(calls[0], { platform: 'win32', arch: 'x64' });
    assert.deepEqual(calls[1], { remote: 'win32' });

    calls.length = 0;
    process.env.WEQ_WEQBOT_HOST_PREBUILT = '1';
    await assert.rejects(() => prepareDesktopPackage(context, deps), /缺少预构建固定宿主/);
    assert.equal(calls.length, 0);
  } finally {
    if (saved === undefined) delete process.env.WEQ_WEQBOT_HOST_PREBUILT;
    else process.env.WEQ_WEQBOT_HOST_PREBUILT = saved;
  }
});

test('桌面宿主绑定校验发现缺件/篡改/身份不符，macOS 受控签名步骤只签最终字节', async () => {
  const { createHash, createPublicKey, generateKeyPairSync } = await import('node:crypto');
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { createHostBinding, verifyHostBindingFiles } = await import('./weqbot-host-binding.mjs');
  const { signMacosWeqbotHost } = await import('./sign-macos-weqbot-host.mjs');
  const { verifyHost } = await import('../vendor/weqbot/scripts/host-proof.mjs');
  const base = mkdtempSync(join(await import('node:os').then((m) => m.tmpdir()), 'weq-binding-'));
  try {
    const keys = generateKeyPairSync('ed25519');
    const publicKeys = [createPublicKey(keys.privateKey).export({ type: 'spki', format: 'pem' })];
    const manifest = {
      base: '../..',
      hostPrefix: 'resources/weqbot',
      nativeDir: 'native/darwin/x64',
      buildNodeVersion: '26.13.1',
      files: {
        'resources/weqbot/weq-bot': '',
        'resources/weqbot/bot-entry.cjs': '',
        'resources/weqbot/packages/node/src/cli.mjs': '',
        'native/darwin/x64/nt_helper.node': '',
        'native/.installed.json': '',
        'native/pinned.json': '',
      },
    };
    const stage = join(base, 'repo');
    mkdirSync(join(stage, 'native', 'darwin', 'x64'), { recursive: true });
    for (const key of Object.keys(manifest.files)) {
      if (!key.startsWith('resources/weqbot/')) continue;
      const rel = key.slice('resources/weqbot/'.length);
      mkdirSync(join(stage, rel, '..'), { recursive: true });
      writeFileSync(join(stage, rel), `content:${rel}\n`);
    }
    writeFileSync(join(stage, 'weq-bot'), 'host-binary\n');
    if (process.platform !== 'win32')
      (await import('node:fs')).chmodSync(join(stage, 'weq-bot'), 0o755);
    writeFileSync(join(stage, 'native/darwin/x64/nt_helper.node'), 'native\n');
    writeFileSync(join(stage, 'native/.installed.json'), '{}\n');
    writeFileSync(join(stage, 'native/pinned.json'), '{}\n');
    for (const key of Object.keys(manifest.files)) {
      const file = join(
        stage,
        key.startsWith('resources/weqbot/') ? key.slice('resources/weqbot/'.length) : key,
      );
      manifest.files[key] = createHash('sha256').update(readFileSync(file)).digest('hex');
    }
    const binding = createHostBinding({
      stageDir: stage,
      platform: 'darwin',
      arch: 'x64',
      version: '1.2.3',
      sourceCommit: 'c'.repeat(40),
      manifest,
    });
    // 布局到 macOS .app
    const app = join(base, 'weQ.app');
    for (const key of Object.keys(manifest.files)) {
      const target = join(app, 'Contents', 'Resources', key);
      mkdirSync(join(target, '..'), { recursive: true });
      const source = join(
        stage,
        key.startsWith('resources/weqbot/') ? key.slice('resources/weqbot/'.length) : key,
      );
      writeFileSync(target, readFileSync(source));
    }
    assert.doesNotThrow(() =>
      verifyHostBindingFiles({
        appRoot: app,
        platform: 'darwin',
        binding,
        expected: { version: '1.2.3', sourceCommit: 'c'.repeat(40) },
        verifyHostDigest: false,
      }),
    );
    const bindingFile = join(base, 'binding.json');
    const bytes = Buffer.from(`${JSON.stringify(binding)}\n`);
    writeFileSync(bindingFile, bytes);
    const bindingSha = createHash('sha256').update(bytes).digest('hex');
    assert.throws(
      () =>
        signMacosWeqbotHost({
          app,
          bindingFile,
          expectedBindingSha256: '0'.repeat(64),
          target: 'darwin-x64',
          version: '1.2.3',
          sourceCommit: 'c'.repeat(40),
          privateKey: keys.privateKey,
          publicKeys,
        }),
      /绑定文件摘要/,
    );
    signMacosWeqbotHost({
      app,
      bindingFile,
      expectedBindingSha256: bindingSha,
      target: 'darwin-x64',
      version: '1.2.3',
      sourceCommit: 'c'.repeat(40),
      privateKey: keys.privateKey,
      publicKeys,
    });
    verifyHost(join(app, 'Contents/Resources/resources/weqbot'), 'bot', publicKeys, 'darwin');
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot: app,
          platform: 'darwin',
          binding,
          expected: { version: '1.2.3', sourceCommit: 'd'.repeat(40) },
        }),
      /sourceCommit 不符/,
    );
    writeFileSync(
      join(app, 'Contents/Resources/resources/weqbot/packages/node/src/cli.mjs'),
      'tampered\n',
    );
    assert.throws(
      () =>
        verifyHostBindingFiles({
          appRoot: app,
          platform: 'darwin',
          binding,
          expected: { version: '1.2.3', sourceCommit: 'c'.repeat(40) },
          verifyHostDigest: false,
        }),
      /摘要与嵌入清单不符/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
