// 合成夹具验证桌面/Web 固定 worker、真实 @electron/asar 与维护预检。
// 使用测试宿主证明密钥（test-host-proofs 构建），不接触生产密钥。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tsImport } from 'tsx/esm/api';

const repo = resolve(dirname(new URL(import.meta.url).pathname), '..');
const addon = resolve(
  process.argv[2] ?? join(repo, '../nt_helper-host/target/debug/libnt_helper.so'),
);
const desktopOut = resolve(process.argv[3] ?? join(repo, 'apps/desktop/out/main'));
assert.ok(existsSync(addon), `测试 native 不存在：${addon}`);
assert.ok(
  existsSync(join(desktopOut, 'maintenancePrecheckWorker.mjs')),
  `请先构建 desktop out：${desktopOut}`,
);

const requireFromDesktop = createRequire(join(repo, 'apps/desktop/package.json'));
const electronBuilder = requireFromDesktop.resolve('electron-builder');
const asar = createRequire(electronBuilder)('@electron/asar');
const testKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, 0x45),
  ]),
  format: 'der',
  type: 'pkcs8',
});
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();
const root = mkdtempSync(join(tmpdir(), 'weq-offline-worker-'));
const sharedNative = join(root, 'shared-native');
mkdirSync(join(sharedNative, 'linux/x64'), { recursive: true });
copyFileSync(addon, join(sharedNative, 'linux/x64/nt_helper.node'));
writeFileSync(
  join(sharedNative, 'pinned.json'),
  JSON.stringify({
    platforms: { 'linux-x64': { sha256: sha256(readFileSync(addon)).toString('hex') } },
  }),
);
const baseNode = join(root, 'node-base');
copyFileSync(process.execPath, baseNode);
chmodSync(baseNode, 0o755);

function linkExe(dir) {
  const exe = join(dir, 'weq');
  try {
    // 必须使用硬链接：符号链接会让 /proc/self/exe 解析到共享目标目录，
    // 宿主证明便不在可执行文件所在目录中。
    linkSync(baseNode, exe);
  } catch {
    copyFileSync(baseNode, exe);
    chmodSync(exe, 0o755);
  }
  return exe;
}

function proofSignature(role, digestBytes) {
  const domain =
    role === 'desktop' ? 'WEQ-DESKTOP-HOST-V1:' : role === 'web' ? 'WEQ-WEB-HOST-V1:' : null;
  assert.ok(domain, `unknown role ${role}`);
  return sign(null, Buffer.concat([Buffer.from(domain), digestBytes]), testKey);
}

async function buildRealAsar(entriesDir, targetPad) {
  const source = join(root, `asar-src-${targetPad}-${Math.random().toString(16).slice(2)}`);
  cpSync(entriesDir, join(source, 'out/main'), { recursive: true });
  let fillerLen = 1;
  for (let attempt = 0; attempt < 12; attempt++) {
    const filler = join(source, `${'p'.repeat(fillerLen)}.txt`);
    writeFileSync(filler, 'x');
    const out = join(source, '..', `app-${targetPad}-${attempt}.asar`);
    await asar.createPackage(source, out);
    const bytes = readFileSync(out);
    const headerSize = bytes.readUInt32LE(4);
    const rawLen = bytes.readUInt32LE(12);
    const pad = headerSize - 8 - rawLen;
    if (pad === targetPad) {
      rmSync(source, { recursive: true, force: true });
      rmSync(out, { force: true });
      return bytes;
    }
    unlinkSync(filler);
    fillerLen += 1;
    rmSync(out, { force: true });
  }
  throw new Error(`无法生成 padding=${targetPad} 的 ASAR`);
}

async function makeDesktopFixture(name, pad) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'resources'), { recursive: true });
  mkdirSync(join(dir, 'native'), { recursive: true });
  const exe = linkExe(dir);
  const asarBytes = await buildRealAsar(desktopOut, pad);
  // 核对真实 asar 内容与物理文件一致（使用官方 extractFile 交叉检查）。
  const checkSource = join(root, `extract-check-${name}`);
  cpSync(desktopOut, join(checkSource, 'out/main'), { recursive: true });
  const tempAsar = join(root, `check-${name}.asar`);
  writeFileSync(tempAsar, asarBytes);
  assert.deepEqual(
    asar.extractFile(tempAsar, 'out/main/dbMaintenanceLockWorker.mjs'),
    readFileSync(join(desktopOut, 'dbMaintenanceLockWorker.mjs')),
  );
  rmSync(checkSource, { recursive: true, force: true });
  rmSync(tempAsar, { force: true });
  writeFileSync(join(dir, 'resources/app.asar'), asarBytes);
  cpSync(desktopOut, join(dir, 'resources/out/main'), { recursive: true });
  writeFileSync(join(dir, 'resources/native-pinned.json'), '{}\n');
  const imageDigest = sha256(readFileSync(exe));
  const asarDigest = sha256(asarBytes);
  writeFileSync(
    join(dir, 'weq-desktop.sig'),
    proofSignature('desktop', Buffer.concat([imageDigest, asarDigest])),
  );
  return {
    dir,
    exe,
    workerPath: join(dir, 'resources/out/main/dbMaintenanceLockWorker.mjs'),
    nativeRoot: sharedNative,
  };
}

async function verifyLockFixture(fixture, label) {
  const { DatabaseMaintenanceLock } = await tsImport(
    '../apps/desktop/src/main/db_maintenance_lock.ts',
    import.meta.url,
  );
  const dbPath = join(fixture.dir, 'lock.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA page_size=4096; CREATE TABLE probe(n); INSERT INTO probe VALUES(1);');
  db.close();
  const lock = new DatabaseMaintenanceLock({
    executable: fixture.exe,
    workerPath: fixture.workerPath,
    nativeRoot: fixture.nativeRoot,
  });
  try {
    const result = await lock.begin(
      `fixture-${label}`,
      [
        {
          dbName: 'lock.db',
          dbPath,
          dbDir: fixture.dir,
          uin: '10000',
          key: '',
          algo: { pageHmacAlgorithm: 'SHA1', kdfHmacAlgorithm: 'SHA512' },
        },
      ],
      AbortSignal.timeout(30_000),
    );
    assert.equal(result[0]?.error, undefined, `lock fixture ${label} begin failed`);
    const blocked = new DatabaseSync(dbPath);
    try {
      blocked.exec('PRAGMA busy_timeout=0');
      assert.throws(
        () => blocked.exec('INSERT INTO probe VALUES(2)'),
        /database is locked/i,
        `lock fixture ${label} write must be blocked`,
      );
    } finally {
      blocked.close();
    }
    await lock.end();
    const after = new DatabaseSync(dbPath);
    try {
      after.exec('INSERT INTO probe VALUES(2)');
      assert.equal(after.prepare('SELECT COUNT(*) AS count FROM probe').get().count, 2);
    } finally {
      after.close();
    }
  } finally {
    await lock.terminate();
  }
}

function resignDesktopFixture(fixture) {
  const asarBytes = readFileSync(join(fixture.dir, 'resources/app.asar'));
  writeFileSync(
    join(fixture.dir, 'weq-desktop.sig'),
    proofSignature(
      'desktop',
      Buffer.concat([sha256(readFileSync(fixture.exe)), sha256(asarBytes)]),
    ),
  );
}

async function expectLockDenied(fixture, label) {
  const { DatabaseMaintenanceLock } = await tsImport(
    '../apps/desktop/src/main/db_maintenance_lock.ts',
    import.meta.url,
  );
  const dbPath = join(fixture.dir, `${label}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA page_size=4096; CREATE TABLE probe(n); INSERT INTO probe VALUES(1);');
  db.close();
  const lock = new DatabaseMaintenanceLock({
    executable: fixture.exe,
    workerPath: fixture.workerPath,
    nativeRoot: fixture.nativeRoot,
  });
  try {
    await assert.rejects(
      lock.begin(
        `fixture-${label}`,
        [
          {
            dbName: `${label}.db`,
            dbPath,
            dbDir: fixture.dir,
            uin: '10000',
            key: '',
            algo: { pageHmacAlgorithm: 'SHA1', kdfHmacAlgorithm: 'SHA512' },
          },
        ],
        AbortSignal.timeout(30_000),
      ),
      /HOST_AUTH_REQUIRED/,
      `fixture ${label} must reject invalid ASAR`,
    );
  } finally {
    await lock.terminate();
  }
}

async function callPrecheck(fixture, dbPath) {
  const child = spawn(
    fixture.exe,
    [join(fixture.dir, 'resources/out/main/maintenancePrecheckWorker.mjs')],
    {
      cwd: fixture.dir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        WEQ_NATIVE_DIR: fixture.nativeRoot,
        WEQ_LOG_DIR: root,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let buffer = '';
  let stderr = '';
  const pending = new Map();
  let nextId = 1;
  let readyResolve;
  let readyReject;
  const ready = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  let readySettled = false;
  const failAll = (error) => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
    if (!readySettled) {
      readySettled = true;
      readyReject(error);
    }
  };
  child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.type === 'ready') {
        if (!readySettled) {
          readySettled = true;
          readyResolve(message);
        }
      } else if (message.type === 'fatal') {
        failAll(new Error(message.error));
      } else if (typeof message.id === 'number') {
        const item = pending.get(message.id);
        if (!item) continue;
        pending.delete(message.id);
        if (message.ok) item.resolve(message.value);
        else item.reject(new Error(message.error));
      }
    }
  });
  child.once('error', failAll);
  child.once('close', (code) => {
    if (!readySettled || pending.size)
      failAll(new Error(`precheck worker exited ${code}: ${stderr}`));
  });
  const call = (op, args = {}) =>
    new Promise((resolveCall, rejectCall) => {
      const id = nextId++;
      pending.set(id, { resolve: resolveCall, reject: rejectCall });
      child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  try {
    const message = await ready;
    assert.equal(message.capabilities?.role, 'worker');
    assert.equal(message.capabilities?.authenticated, true);
    const header = Buffer.alloc(1024);
    header.write('SQLite header 3\0');
    header.write('QQ_NT DB', 32);
    writeFileSync(dbPath, header);
    await call('write-repair-fixture', {
      dbPath,
      key: 'fixture-key',
      algo: { pageHmacAlgorithm: 'SHA1', kdfHmacAlgorithm: 'SHA512' },
    });
    await call('shutdown');
    await new Promise((resolveExit) => child.once('close', resolveExit));
    assert.equal(child.exitCode, 0, stderr);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

async function buildWebHost() {
  const webDist = join(root, 'web-dist');
  const nativeDir = join(repo, 'native/linux/x64');
  const createdDir = !existsSync(nativeDir);
  mkdirSync(nativeDir, { recursive: true });
  const link = join(nativeDir, 'nt_helper.node');
  const hadLink = existsSync(link);
  if (!hadLink) symlinkSync(addon, link);
  try {
    const buildServer = spawnSync(
      process.execPath,
      [join(repo, 'apps/web/scripts/build-server.mjs')],
      {
        cwd: repo,
        env: { ...process.env, WEQ_WEB_DIST: webDist },
        encoding: 'utf8',
        timeout: 240_000,
      },
    );
    assert.equal(buildServer.status, 0, `${buildServer.stdout}\n${buildServer.stderr}`);
  } finally {
    if (!hadLink) rmSync(link, { force: true });
    if (createdDir) {
      try {
        rmdirSync(nativeDir);
        rmdirSync(dirname(nativeDir));
      } catch {
        /* 保留空目录无碍；仅清理本轮创建 */
      }
    }
  }
  // 用测试 native 与对应 pinned 清单替换 dist 内的正式占位。
  const distNative = join(webDist, 'native/linux/x64/nt_helper.node');
  rmSync(distNative, { force: true });
  copyFileSync(addon, distNative);
  writeFileSync(
    join(webDist, 'native/pinned.json'),
    JSON.stringify({
      platforms: { 'linux-x64': { sha256: sha256(readFileSync(addon)).toString('hex') } },
    }),
  );
  mkdirSync(join(webDist, 'node_modules'), { recursive: true });
  const buildHost = spawnSync(process.execPath, [join(repo, 'apps/web/scripts/build-host.mjs')], {
    cwd: repo,
    env: { ...process.env, WEQ_WEB_DIST: webDist },
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(buildHost.status, 0, `${buildHost.stdout}\n${buildHost.stderr}`);
  const host = join(webDist, 'weq-web');
  assert.ok(existsSync(host), 'Web host missing');
  writeFileSync(join(webDist, 'weq-web.sig'), proofSignature('web', sha256(readFileSync(host))));
  return { webDist, host };
}

async function main() {
  // 1) 真实 @electron/asar 的 0/1/2/3 填充：握手与维护锁全周期。
  const fixtures = [];
  for (let pad = 0; pad < 4; pad++) {
    const fixture = await makeDesktopFixture(`desktop-${pad}`, pad);
    fixtures.push(fixture);
    await verifyLockFixture(fixture, `pad-${pad}`);
    console.log(`PASS real @electron/asar padding=${pad}: worker handshake + lock/block/release`);
  }

  // 1b) 真实 @electron/asar 的非零填充与截断，即使证明重签也必须被拒绝。
  const negativeFixture = fixtures[3];
  const asarPath = join(negativeFixture.dir, 'resources/app.asar');
  const validAsar = readFileSync(asarPath);
  const jsonLen = validAsar.readUInt32LE(12);
  const paddingOffset = 16 + jsonLen;
  const nonCanonical = Buffer.from(validAsar);
  nonCanonical[paddingOffset] = 1;
  writeFileSync(asarPath, nonCanonical);
  resignDesktopFixture(negativeFixture);
  await expectLockDenied(negativeFixture, 'noncanonical-padding');
  console.log('PASS real @electron/asar rejects non-zero padding after proof re-sign');
  const truncated = validAsar.subarray(0, Math.max(20, paddingOffset));
  writeFileSync(asarPath, truncated);
  resignDesktopFixture(negativeFixture);
  await expectLockDenied(negativeFixture, 'truncated');
  console.log('PASS real @electron/asar rejects truncated header/payload after proof re-sign');

  // 2) 同等完整维护预检（普通 Node 编排，受保护操作全部在固定 worker）。
  const precheckFixture = fixtures[2];
  const encryptedDb = join(root, 'fixture-web.db');
  await callPrecheck(precheckFixture, encryptedDb);
  const precheck = spawnSync(
    process.execPath,
    [
      join(repo, 'scripts/verify-native-maintenance.mjs'),
      join(precheckFixture.dir, 'resources/out/main'),
      precheckFixture.nativeRoot,
      precheckFixture.exe,
    ],
    { cwd: repo, encoding: 'utf8', timeout: 120_000 },
  );
  assert.equal(precheck.status, 0, `${precheck.stdout}\n${precheck.stderr}`);
  assert.match(precheck.stdout, /PASS 配套 native 与维护进程/);
  console.log(precheck.stdout.trim());

  // 3) Web 固定宿主子进程：metadata、fast/safe 导出与普通复制。
  const { webDist, host } = await buildWebHost();
  const rejected = spawnSync(host, ['-e', 'process.exit(0)'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /不支持的 Web 启动参数/);
  console.log('PASS Web host rejects arbitrary -e');

  // 用测试 native 作为普通 Node 直接调用继续拒绝。
  const direct = spawnSync(
    process.execPath,
    [
      '-e',
      "const {Module}=require('node:module');const m=new Module(process.argv[1]);process.dlopen(m,process.argv[1]);m.exports.resolveAppidFromMajor('/nonexistent/major.node')",
      addon,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /HOST_AUTH_REQUIRED/);
  console.log('PASS plain Node still denied protected native call');

  // 设置 Web 构建 define 的等价全局路径与测试 native 目录，加载真实源码父进程逻辑。
  globalThis.__WEQ_FIXED_WEB_HOST__ = host;
  process.env.WEQ_NATIVE_DIR = join(webDist, 'native');
  const webAddon = join(webDist, 'native/linux/x64/nt_helper.node');
  const { createClientMetadataReader } = await tsImport(
    '../packages/native/src/client_metadata.ts',
    import.meta.url,
  );
  const { DbDecryptService } = await tsImport(
    '../packages/service/src/account/db_decrypt.ts',
    import.meta.url,
  );
  const logRoot = join(root, 'logs');
  const majorPath = join(root, 'major.node');
  writeFileSync(majorPath, 'junk QQAppId/537376497 V1_LNX_NQ_3.2.35_54395_GW_B junk');
  const readMetadata = createClientMetadataReader(
    () => webAddon,
    () => logRoot,
  );
  const metadata = await readMetadata(
    {
      resolveAppidFromMajor: () => {
        throw new Error('不应在父进程直接调用');
      },
    },
    majorPath,
  );
  assert.equal(metadata.appid, '537376497');
  const badMajor = join(root, 'bad-major.node');
  writeFileSync(badMajor, 'no anchor at all');
  await assert.rejects(
    readMetadata({ resolveAppidFromMajor: () => ({ appid: 'x' }) }, badMajor),
    /QQAppId|anchor/,
  );
  console.log('PASS Web fixed child metadata read and explicit failure');

  const dbDir = join(root, 'web-db');
  mkdirSync(dbDir, { recursive: true });
  const dbName = 'fixture.db';
  const dbPath = join(dbDir, dbName);
  copyFileSync(encryptedDb, dbPath);
  const algo = { pageHmacAlgorithm: 'SHA1', kdfHmacAlgorithm: 'SHA512' };
  const copyName = 'bc_09.db';
  const copySource = join(dbDir, copyName);
  const plain = new DatabaseSync(copySource);
  plain.exec('CREATE TABLE plain(n); INSERT INTO plain VALUES(7);');
  plain.close();
  const copyBytes = readFileSync(copySource);
  const platform = {
    ntDbDir: () => dbDir,
    loginDbPath: () => null,
    native: { ntHelper: {} },
  };
  const makeService = (key) =>
    new DbDecryptService(
      { context: { uin: '10000', dbKey: key, algos: { [dbName]: algo } } },
      platform,
    );
  for (const mode of ['fast', 'safe']) {
    const outDir = join(root, `web-${mode}-out`);
    const result = await makeService('fixture-key').decryptDatabases({
      items: [{ dbPath }],
      outputDir: outDir,
      mode,
    });
    assert.equal(result[0]?.ok, true, `${mode}: ${result[0]?.error}`);
    const out = new DatabaseSync(result[0].outPath);
    try {
      assert.equal(out.prepare('SELECT n FROM probe').get().n, 42);
    } finally {
      out.close();
    }
  }
  console.log('PASS Web fixed child fastDecryptDatabase and safeDecryptDatabase real results');

  const copyResult = await makeService('fixture-key').decryptDatabases({
    items: [{ dbPath: copySource }],
    outputDir: join(root, 'web-copy-out'),
    mode: 'fast',
  });
  assert.equal(copyResult[0]?.ok, true, copyResult[0]?.error);
  assert.deepEqual(readFileSync(copyResult[0].outPath), copyBytes);
  console.log('PASS Web fixed child copy path');

  const wrongKey = await makeService('wrong-key').decryptDatabases({
    items: [{ dbPath }],
    outputDir: join(root, 'web-wrong-key-out'),
    mode: 'safe',
  });
  assert.equal(wrongKey[0]?.ok, false);
  assert.match(wrongKey[0]?.error ?? '', /./, 'wrong key must report explicit error');

  const workerPath = join(webDist, 'dbDecryptWorker.mjs');
  const unsupported = spawnSync(host, [workerPath], {
    input: JSON.stringify({
      method: 'executeSql',
      dbPath,
      outPath: join(root, 'unsupported.db'),
      ntHelperPath: addon,
    }),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /unsupported decrypt worker method/);
  const plainWorker = spawnSync(process.execPath, [workerPath], {
    input: JSON.stringify({
      method: 'fastDecryptDatabase',
      dbPath,
      outPath: join(root, 'plain.db'),
      ntHelperPath: webAddon,
      key: 'fixture-key',
      algo,
    }),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.notEqual(plainWorker.status, 0);
  assert.match(plainWorker.stderr, /HOST_AUTH_REQUIRED/);
  console.log('PASS fixed export worker method allowlist and explicit failures');

  // 其他本轮门禁影响的 Web 离线固定 worker：备份探测与 attach 固定入口可启动。
  const probeInputDir = join(root, 'missing-backup');
  const backup = spawnSync(host, [join(webDist, 'backupProbeWorker.mjs')], {
    input: JSON.stringify({ dirPath: probeInputDir }),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      WEQ_NATIVE_DIR: join(webDist, 'native'),
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(backup.status, 0, backup.stderr);
  assert.doesNotMatch(backup.stdout, /HOST_AUTH_REQUIRED|Host authentication/);
  assert.match(backup.stdout, /"status":"error"/);
  const attach = spawnSync(host, [join(webDist, 'attachWorker.mjs')], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      WEQ_NATIVE_DIR: join(webDist, 'native'),
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(attach.status, 2, attach.stderr);
  assert.match(attach.stderr, /bad pid/);
  console.log('PASS Web fixed backupProbe/attach entries start under manifest');

  console.log('\nALL OFFLINE WORKER FIXTURE CHECKS PASS');
}

try {
  await main();
} finally {
  rmSync(root, { recursive: true, force: true });
}
