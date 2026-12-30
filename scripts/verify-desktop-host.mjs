// 在独立的用户目录中运行最终打包好的桌面主程序和脚本进程，不启动账户服务。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../apps/desktop/package.json' with { type: 'json' };

const output = resolve(
  fileURLToPath(new URL('../apps/desktop/release/', import.meta.url)),
  manifest.version,
);
const mac = process.platform === 'darwin';
const linux = process.platform === 'linux';
const pattern = mac
  ? /^mac(-arm64|-x64)?$/
  : linux
    ? /^linux(-arm64)?-unpacked$/
    : /^win-unpacked$/;
const dirs = readdirSync(output).filter((entry) => pattern.test(entry));
assert.equal(dirs.length, 1, '需要唯一的桌面打包目录');
const root = join(output, dirs[0]);
const app = mac ? join(root, 'weQ.app/Contents') : root;
const executable = join(app, mac ? 'MacOS/weQ' : linux ? 'weq' : 'weQ.exe');
const addon = join(
  app,
  mac ? 'Resources/native' : 'native',
  process.platform,
  process.arch,
  'nt_helper.node',
);
const work = mkdtempSync(join(tmpdir(), 'weq-packaged-host-'));
const env = {
  ...process.env,
  HOME: work,
  USERPROFILE: work,
  APPDATA: work,
  LOCALAPPDATA: work,
  XDG_CONFIG_HOME: work,
  WEQ_LOG_DIR: work,
};
for (const name of [
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'NODE_PATH',
  'WEQ_NATIVE_DIR',
  'NINEBIRD_DEV_LEASE',
])
  delete env[name];
function probe(args, script, expected) {
  const result = spawnSync(executable, args, {
    env: script ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
    cwd: work,
    timeout: 60000,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    expected,
    [
      script ? '脚本进程隔离检查失败' : '桌面宿主授权检查失败',
      result.signal,
      result.status,
      result.stderr.slice(-2000),
    ].join(' '),
  );
}
try {
  probe(
    [
      ...(linux ? ['--no-sandbox', '--ozone-platform=x11'] : []),
      '--weq-verify-native-host',
      `--user-data-dir=${work}`,
    ],
    false,
    42,
  );
  probe(
    [
      '-e',
      `
    const assert = require('node:assert/strict');
    const nt = require(process.argv[1]);
    assert.equal(nt.getInitStatus(), 0);
    assert.equal(nt.getBuildInfo().hostAuthorization, 'denied');
    assert.equal(nt.beginHostAuth(Buffer.alloc(33, 2)), null);
    assert.deepEqual(nt.getDressResourceKeyIds(), []);
    assert.throws(() => nt.signRedBagRequest(Buffer.from('smoke')), /Host authentication required/);
    process.exit(43);
  `,
      addon,
    ],
    true,
    43,
  );
  const hostRoot = join(
    mac ? join(app, 'Resources') : join(app, 'resources'),
    'resources',
    'weqbot',
  );
  const botHost = join(
    hostRoot,
    mac ? 'weq-bot' : process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot',
  );
  const botProof = spawnSync(botHost, ['--self-check', join(work, 'missing-wrapper.node')], {
    env,
    cwd: work,
    timeout: 60000,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (botProof.error) throw botProof.error;
  assert.equal(
    botProof.status,
    0,
    [
      '固定 Bot daemon 宿主认证/自检失败',
      botProof.signal,
      botProof.status,
      botProof.stderr.slice(-2000),
    ].join(' '),
  );
  const report = JSON.parse(botProof.stdout.trim().split(/\r?\n/).at(-1) ?? '{}');
  assert.equal(typeof report.succeeded, 'number');
  assert.equal(report.sampleSign ?? null, null);
  assert.ok(!String(report.lastError ?? '').includes('HOST_AUTH_REQUIRED'));
  console.log('桌面主进程已通过密封与宿主授权检查，固定 Bot 宿主完成进程内握手与无账号自检。');
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
