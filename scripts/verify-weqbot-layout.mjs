#!/usr/bin/env node
/**
 * 桌面真实布局回归：
 * - 从真实 electron-builder.yml 推导五端落盘路径；
 * - 实际执行 scripts/build-weqbot-host.mjs CLI（真实 Node SEA，测试密钥/未密封测试 native 夹具），
 *   从 GITHUB_OUTPUT 读取绑定文件/摘要/宿主；
 * - 复用预构建产物走真正 beforePack 钩子，按真实配置复制到 app 布局；
 * - 核对绑定（缺件/摘要不符/错误目标拒绝）、测试签名、固定入口自检与 daemon ping/shutdown。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  ECDH,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  deriveAllWeqbotLayouts,
  deriveWeqbotLayout,
  loadDesktopBuilderConfig,
} from './weqbot-layout.mjs';
import {
  bindingPathFor,
  loadHostBindingFile,
  sha256File,
  verifyHostBindingFiles,
} from './weqbot-host-binding.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const nativeSource = resolve(
  opt('--native') ?? '/home/h3cof6/Project/nt_helper-host/target/debug/libnt_helper.so',
);
if (!existsSync(nativeSource)) throw new Error(`缺少测试 native：${nativeSource}`);
const workParent = resolve(opt('--work-parent') ?? tmpdir());
mkdirSync(workParent, { recursive: true });
const work = mkdtempSync(join(workParent, 'weqbot-layout '));
const config = loadDesktopBuilderConfig();
const platform = process.platform;
const arch = process.arch;
const target = `${platform}-${arch}`;
const testVersion = '0.0.0-layout';
const testCommit = 'f'.repeat(40);

const vendor = join(repoRoot, 'vendor', 'weqbot');
const { signHost, verifyHost } = await import(
  pathToFileURL(join(vendor, 'scripts', 'host-proof.mjs')).href
);
const requireDesktop = createRequire(join(repoRoot, 'apps/desktop/package.json'));
const { Arch } = requireDesktop('electron-builder');
const { default: prepareDesktopPackage } = await import('./prepare-desktop-package.mjs');

const edPrivate = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, 0x45),
  ]),
  format: 'der',
  type: 'pkcs8',
});
const edPublic = createPublicKey(edPrivate).export({ type: 'spki', format: 'pem' });
const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { x, y } = p256.publicKey.export({ format: 'jwk' });
const manifestRootPubkey = ECDH.convertKey(
  Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
  'prime256v1',
  undefined,
  undefined,
  'compressed',
).toString('hex');

function writeNativeFixture(root, targetName) {
  const [platformName, archName] = targetName.split('-');
  const dir = join(root, 'native', platformName, archName);
  mkdirSync(dir, { recursive: true });
  copyFileSync(nativeSource, join(dir, 'nt_helper.node'));
  const sha = createHash('sha256')
    .update(readFileSync(join(dir, 'nt_helper.node')))
    .digest('hex');
  const raw = Buffer.from(
    JSON.stringify({
      tag: 'fixture-layout-native',
      commit: 'a'.repeat(40),
      platforms: { [targetName]: { sha256: sha } },
    }),
  );
  const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
    key: p256.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  writeFileSync(
    join(root, 'native', '.installed.json'),
    JSON.stringify({
      tag: 'fixture-layout-native',
      commit: 'a'.repeat(40),
      files: [{ path: `native/${platformName}/${archName}/nt_helper.node`, sha256: sha }],
      releaseProof: {
        manifest: raw.toString('base64'),
        signature: `nbp-manifest-sig-v1:${manifestRootPubkey}:${signature.toString('hex')}`,
      },
    }),
  );
  writeFileSync(
    join(root, 'native', 'pinned.json'),
    JSON.stringify({
      tag: 'fixture-layout-native',
      commit: 'a'.repeat(40),
      manifestSha256: createHash('sha256').update(raw).digest('hex'),
      platforms: { [targetName]: { sha256: sha } },
    }),
  );
}

function cleanEnv(home) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_RUNTIME_DIR: join(home, 'run'),
    WEQBOT_LOG_DIR: join(home, 'logs'),
    WEQBOT_VAULT_DIR: join(home, 'vault'),
  };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'NODE_PATH',
    'WEQ_NATIVE_DIR',
    'WEQBOT_NATIVE_DIR',
    'WEQBOT_FIXED_HOST',
    'WEQBOT_CACHE_DIR',
    'NINEBIRD_ROOT_PUBKEY_HEX',
    'NINEBIRD_DEV_LEASE',
  ])
    delete env[key];
  mkdirSync(join(home, 'run'), { recursive: true });
  return env;
}

function runHost(host, argv, options) {
  const result = spawnSync(host, argv, {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

async function daemonRoundtrip(host, workspace, home) {
  const socket =
    platform === 'win32'
      ? `\\\\.\\pipe\\weqbot-layout-${process.pid}-${Date.now()}`
      : `/tmp/weqbot-layout-${process.pid}-${Date.now()}.sock`;
  const child = spawn(host, ['--serve', '--account', '10002', '--socket', socket], {
    cwd: workspace,
    env: cleanEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4096);
  });
  const closed = new Promise((resolveClose) => child.once('close', resolveClose));
  try {
    const deadline = Date.now() + 30000;
    while (!existsSync(socket) && Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`daemon 提前退出：${child.exitCode}\n${stderr}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(socket), `daemon 未创建 socket：${stderr}`);
    const request = (method, params = {}) =>
      new Promise((resolveRequest, rejectRequest) => {
        const connection = createConnection(socket);
        let buffer = '';
        const timer = setTimeout(() => {
          connection.destroy();
          rejectRequest(new Error(`控制请求超时：${method}`));
        }, 10000);
        connection.on('error', (error) => {
          clearTimeout(timer);
          rejectRequest(error);
        });
        connection.on('connect', () => {
          connection.write(`${JSON.stringify({ v: 1, kind: 'request', id: 1, method, params })}\n`);
        });
        connection.on('data', (chunk) => {
          buffer += chunk.toString();
          const index = buffer.indexOf('\n');
          if (index === -1) return;
          clearTimeout(timer);
          const envelope = JSON.parse(buffer.slice(0, index));
          connection.destroy();
          if (!envelope.ok) rejectRequest(new Error(envelope.error?.message ?? method));
          else resolveRequest(envelope.result);
        });
      });
    const pong = await request('ping');
    assert.equal(pong.pid, child.pid);
    assert.match(pong.buildId ?? '', /^[a-f0-9]{64}$/);
    await request('shutdown', { reason: 'layout-fixture' });
    const code = await Promise.race([
      closed,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('daemon shutdown 超时')), 10000),
      ),
    ]);
    assert.equal(code, 0, stderr);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    if (platform !== 'win32') rmSync(socket, { force: true });
  }
}

function createFixtureRepo(base) {
  const fixture = join(base, 'repo');
  mkdirSync(join(fixture, 'scripts'), { recursive: true });
  mkdirSync(join(fixture, 'apps', 'desktop'), { recursive: true });
  for (const name of [
    'build-weqbot-host.mjs',
    'build-weqbot-daemon.mjs',
    'weqbot-host-binding.mjs',
  ]) {
    copyFileSync(join(repoRoot, 'scripts', name), join(fixture, 'scripts', name));
  }
  copyFileSync(join(repoRoot, 'package.json'), join(fixture, 'package.json'));
  copyFileSync(
    join(repoRoot, 'apps', 'desktop', 'package.json'),
    join(fixture, 'apps', 'desktop', 'package.json'),
  );
  cpSync(join(vendor, 'scripts'), join(fixture, 'vendor', 'weqbot', 'scripts'), {
    recursive: true,
  });
  cpSync(
    join(vendor, 'packages', 'node', 'src'),
    join(fixture, 'vendor', 'weqbot', 'packages', 'node', 'src'),
    { recursive: true },
  );
  copyFileSync(
    join(vendor, 'packages', 'node', 'config.example.json'),
    join(fixture, 'vendor', 'weqbot', 'packages', 'node', 'config.example.json'),
  );
  writeFileSync(
    join(fixture, 'vendor', 'weqbot', 'packages', 'node', 'src', 'host-keys.json'),
    `${JSON.stringify({ manifestRootPubkey, hostPublicKeys: [edPublic] }, null, 2)}\n`,
  );
  symlinkSync(join(repoRoot, 'node_modules'), join(fixture, 'node_modules'), 'dir');
  symlinkSync(
    join(vendor, 'node_modules'),
    join(fixture, 'vendor', 'weqbot', 'node_modules'),
    'dir',
  );
  symlinkSync(
    join(vendor, 'packages', 'node', 'node_modules'),
    join(fixture, 'vendor', 'weqbot', 'packages', 'node', 'node_modules'),
    'dir',
  );
  return fixture;
}

let passed = 0;
const pass = (name, detail = '') => {
  passed += 1;
  process.stdout.write(`PASS ${name}${detail ? ` — ${detail}` : ''}\n`);
};

try {
  const layouts = deriveAllWeqbotLayouts(config);
  assert.equal(layouts.length, 5);
  for (const layout of layouts) {
    console.log(
      `${layout.target} host=${layout.hostRoot} base=${layout.base} marker=${layout.marker} pin=${layout.pin} native=${layout.nativeAddon}`,
    );
  }
  pass(
    '五端 electron-builder 路径映射',
    'win32/linux/macOS arm64+x64 由真实配置推导且 native 证明与宿主同一 base',
  );

  const fixture = createFixtureRepo(work);
  const layout = deriveWeqbotLayout(config, platform, arch);
  writeNativeFixture(fixture, target);
  const githubOutput = join(work, 'github-output.txt');
  writeFileSync(githubOutput, '');
  const cli = spawnSync(
    process.execPath,
    [
      join(fixture, 'scripts', 'build-weqbot-host.mjs'),
      '--platform',
      platform,
      '--arch',
      arch,
      '--version',
      testVersion,
      '--source-commit',
      testCommit,
      '--allow-unsealed-test-host',
    ],
    {
      cwd: fixture,
      env: { ...process.env, GITHUB_OUTPUT: githubOutput },
      encoding: 'utf8',
      timeout: 180000,
      windowsHide: true,
    },
  );
  assert.equal(cli.status, 0, `实际 CLI 构建失败：\n${cli.stderr}\n${cli.stdout}`);
  const outputs = Object.fromEntries(
    readFileSync(githubOutput, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
  for (const key of ['binding_file', 'binding_sha256', 'host_path'])
    assert.ok(outputs[key], `GITHUB_OUTPUT 缺少 ${key}`);
  assert.equal(outputs.binding_file, bindingPathFor(fixture, target));
  const bindingLoaded = loadHostBindingFile(outputs.binding_file, outputs.binding_sha256);
  const binding = bindingLoaded.binding;
  const builtHost = outputs.host_path;
  assert.equal(
    builtHost,
    join(fixture, 'resources', 'weqbot', platform === 'win32' ? 'weq-bot.exe' : 'weq-bot'),
  );
  assert.ok(existsSync(builtHost), `CLI 未写出固定宿主：${builtHost}`);
  const hostBytes = readFileSync(builtHost);
  const magic =
    platform === 'win32'
      ? Buffer.from('MZ', 'ascii')
      : platform === 'darwin'
        ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe])
        : Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
  assert.ok(hostBytes.subarray(0, magic.length).equals(magic), '宿主不是真实目标平台可执行文件');
  assert.ok(hostBytes.length > 1024 * 1024, '宿主长度不像真实 Node SEA 输出');
  assert.equal(binding.host.sha256, sha256File(builtHost));
  assert.equal(binding.manifest.hostPrefix, layout.hostPrefix);
  assert.equal(binding.sourceCommit, testCommit);
  assert.equal(binding.version, testVersion);
  assert.match(binding.manifest.buildNodeVersion, /^26\./);
  assert.equal(
    Object.hasOwn(binding.manifest.files, `${layout.hostPrefix}/${binding.host.path}`),
    false,
    '嵌入清单不得包含宿主自身',
  );
  assert.equal(outputs.host_path, builtHost);
  pass(
    '真实 CLI 构建 SEA 并读取 GITHUB_OUTPUT',
    `Node ${binding.manifest.buildNodeVersion}，host sha256=${binding.host.sha256.slice(0, 12)}…`,
  );

  const savedPrebuilt = process.env.WEQ_WEQBOT_HOST_PREBUILT;
  const hookCalls = [];
  process.env.WEQ_WEQBOT_HOST_PREBUILT = '1';
  try {
    await prepareDesktopPackage(
      {
        electronPlatformName: platform === 'win32' ? 'win' : platform,
        arch: Arch[arch],
      },
      {
        root: fixture,
        buildWeqbotHost: async () => {
          throw new Error('预构建模式不应重建固定宿主');
        },
        prepareRemoteNetwork: async () => {
          hookCalls.push('remote-network');
        },
        prepareEnhancementEngines: async () => {
          hookCalls.push('enhancement-engines');
        },
      },
    );
  } finally {
    if (savedPrebuilt === undefined) delete process.env.WEQ_WEQBOT_HOST_PREBUILT;
    else process.env.WEQ_WEQBOT_HOST_PREBUILT = savedPrebuilt;
  }
  assert.deepEqual(hookCalls, ['remote-network', 'enhancement-engines']);
  // 按真实 electron-builder 配置复制 resources/native，复现真实 app 布局。
  const appRoot = join(work, 'app');
  for (const rule of layout.rules) {
    if (
      rule.source !== 'resources' &&
      !rule.source.startsWith('resources/') &&
      rule.source !== 'native' &&
      rule.source !== 'native/' &&
      !rule.source.startsWith('native/')
    )
      continue;
    const source = join(fixture, rule.source);
    if (!existsSync(source)) continue;
    const destination = join(appRoot, rule.destination);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true });
  }
  const appResources = join(appRoot, layout.resourcesRoot);
  mkdirSync(appResources, { recursive: true });
  writeFileSync(join(appResources, 'app.asar'), 'fixture asar\n');
  const hostRoot = join(appRoot, layout.hostRoot);
  const host = join(hostRoot, binding.host.path);
  assert.ok(existsSync(host), `配置复制后宿主不存在：${host}`);
  assert.ok(existsSync(join(appRoot, 'native', '.installed.json')), 'native 安装记录未在安装根');
  assert.ok(existsSync(join(appRoot, 'native', 'pinned.json')), 'native pin 未在安装根');
  const verified = verifyHostBindingFiles({
    appRoot,
    platform,
    binding,
    expected: { version: testVersion, sourceCommit: testCommit },
  });
  assert.equal(verified.hostSha256, binding.host.sha256);
  // 缺件/摘要不符/错误目标/错误源码提交必须在正式布局核对时拒绝
  const external = join(hostRoot, 'packages/node/src/cli.mjs');
  const originalExternal = readFileSync(external);
  writeFileSync(external, 'tampered\n');
  assert.throws(
    () =>
      verifyHostBindingFiles({
        appRoot,
        platform,
        binding,
        expected: { version: testVersion, sourceCommit: testCommit },
      }),
    /摘要不符/,
  );
  rmSync(external);
  assert.throws(
    () =>
      verifyHostBindingFiles({
        appRoot,
        platform,
        binding,
        expected: { version: testVersion, sourceCommit: testCommit },
      }),
    /缺件/,
  );
  writeFileSync(external, originalExternal);
  assert.throws(
    () =>
      verifyHostBindingFiles({
        appRoot,
        platform,
        binding,
        expected: { version: testVersion, sourceCommit: '0'.repeat(40) },
      }),
    /sourceCommit 不符/,
  );
  assert.throws(
    () =>
      verifyHostBindingFiles({
        appRoot,
        platform: platform === 'darwin' ? 'linux' : 'darwin',
        binding,
      }),
    /目标不符/,
  );
  pass('预构建 beforePack、真实配置复制与绑定核对', `${target}，缺件/摘要/目标/源码提交拒绝`);

  signHost(hostRoot, 'bot', edPrivate, [edPublic], platform);
  verifyHost(hostRoot, 'bot', [edPublic], platform);
  const home = join(work, 'home');
  const self = runHost(host, ['--self-check', join(work, 'missing-wrapper.node')], {
    cwd: appRoot,
    env: cleanEnv(home),
  });
  assert.equal(self.status, 0, `${self.stderr}\n${self.stdout}`);
  const line = self.stdout
    .trim()
    .split(/\r?\n/)
    .findLast((entry) => entry.startsWith('{'));
  assert.ok(line, '固定宿主未输出自检 JSON');
  const report = JSON.parse(line);
  assert.equal(typeof report.succeeded, 'number');
  assert.equal(report.sampleSign ?? null, null);
  assert.ok(!String(report.lastError ?? '').includes('HOST_AUTH_REQUIRED'));
  pass('测试签名与固定入口认证/自检', `${hostRoot} 自检成功`);

  await daemonRoundtrip(host, appRoot, join(work, 'daemon-home'));
  pass(
    'Linux 实际配置布局 daemon 链路',
    '固定宿主 --serve 完成握手并通过 control socket ping/shutdown',
  );
  process.stdout.write(`SUMMARY ${passed} desktop layout cases passed\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
