#!/usr/bin/env node
/**
 * 按真实 electron-builder.yml 推导落盘位置并做当前平台集成验收（Linux 本地可跑完整链路）：
 * 构建固定宿主 stage → 按配置规则复制到 app 布局 → 签名 → 固定入口自检与 daemon ping/shutdown。
 * 同时打印并校验五端（含 Windows/macOS 两架构）路径映射。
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
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  deriveAllWeqbotLayouts,
  deriveWeqbotLayout,
  loadDesktopBuilderConfig,
} from './weqbot-layout.mjs';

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
const target = `${process.platform}-${process.arch}`;

const vendor = resolve('vendor/weqbot');
const { createHostStage } = await import(
  pathToFileURL(join(vendor, 'scripts/host-stage.mjs')).href
);
const { bundleBotEntries } = await import(
  pathToFileURL(join(vendor, 'scripts/build-host.mjs')).href
);
const { signHost, verifyHost } = await import(
  pathToFileURL(join(vendor, 'scripts/host-proof.mjs')).href
);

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
  const [platform, arch] = targetName.split('-');
  const dir = join(root, 'native', platform, arch);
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
      files: [{ path: `native/${platform}/${arch}/nt_helper.node`, sha256: sha }],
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
    process.platform === 'win32'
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
    if (process.platform !== 'win32') rmSync(socket, { force: true });
  }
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

  const layout = deriveWeqbotLayout(config, process.platform, process.arch);
  const sourceRoot = join(work, 'repo');
  const appRoot = join(work, 'app');
  const webui = join(work, 'webui');
  mkdirSync(join(webui, 'assets'), { recursive: true });
  writeFileSync(join(webui, 'index.html'), '<!doctype html><title>layout</title>\n');
  writeFileSync(join(webui, 'assets', 'app.js'), 'console.log("layout");\n');
  writeNativeFixture(sourceRoot, target);
  const bundles = await bundleBotEntries({
    version: '0.0.0-layout',
    manifestRootPubkey,
    allowUnsealedHost: true,
  });
  const stageDir = join(sourceRoot, 'resources', 'weqbot');
  createHostStage({
    stageDir,
    platform: process.platform,
    arch: process.arch,
    version: '0.0.0-layout',
    cliBundle: bundles.cli,
    daemonBundle: bundles.daemon,
    webuiDist: webui,
    nativeFile: join(sourceRoot, 'native', layout.platform, layout.arch, 'nt_helper.node'),
    markerFile: join(sourceRoot, 'native', '.installed.json'),
    pinFile: join(sourceRoot, 'native', 'pinned.json'),
    layout: { base: layout.base, hostPrefix: layout.hostPrefix, copyNative: false },
    hostPublicKeys: [edPublic],
    manifestRootPubkey,
    allowUnsealedHost: true,
  });
  // 重放真实配置中与本任务相关的 resources/native 复制规则。
  for (const rule of layout.rules) {
    if (
      rule.source !== 'resources' &&
      !rule.source.startsWith('resources/') &&
      rule.source !== 'native' &&
      !rule.source.startsWith('native/')
    )
      continue;
    const source = join(sourceRoot, rule.source);
    if (!existsSync(source)) continue;
    const destination = join(appRoot, rule.destination);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true });
  }
  const appResources = join(appRoot, layout.resourcesRoot);
  mkdirSync(appResources, { recursive: true });
  writeFileSync(join(appResources, 'app.asar'), 'fixture asar\n');
  const hostRoot = join(appRoot, layout.hostRoot);
  const hostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
  const host = join(hostRoot, hostName);
  assert.ok(existsSync(host), `配置复制后宿主不存在：${host}`);
  assert.ok(existsSync(join(appRoot, 'native', '.installed.json')), 'native 安装记录未在安装根');
  assert.ok(existsSync(join(appRoot, 'native', 'pinned.json')), 'native pin 未在安装根');
  signHost(hostRoot, 'bot', edPrivate, [edPublic], process.platform);
  verifyHost(hostRoot, 'bot', [edPublic], process.platform);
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
  pass('Linux 实际配置布局固定入口认证/自检', `${hostRoot} 自检成功`);
  await daemonRoundtrip(host, appRoot, join(work, 'daemon-home'));
  pass(
    'Linux 实际配置布局 daemon 链路',
    '固定宿主 --serve 完成握手并通过 control socket ping/shutdown',
  );
  process.stdout.write(`SUMMARY ${passed} desktop layout cases passed\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
