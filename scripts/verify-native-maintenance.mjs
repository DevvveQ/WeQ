import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { tsImport } from 'tsx/esm/api';

const workers = resolve(process.argv[2] ?? 'apps/desktop/out/main');
const nativeRoot = resolve(process.argv[3] ?? 'native');

function resolvePackagedExecutable() {
  if (process.argv[4]) return resolve(process.argv[4]);
  const resourcesDir = dirname(dirname(workers));
  const candidates = [];
  if (process.platform === 'darwin') {
    const contents = dirname(resourcesDir);
    const macos = join(contents, 'MacOS');
    for (const name of ['weQ', 'weq']) candidates.push(join(macos, name));
    if (existsSync(macos)) {
      for (const name of readdirSync(macos)) {
        if (!name.startsWith('.')) candidates.push(join(macos, name));
      }
    }
  } else {
    const appRoot = dirname(resourcesDir);
    for (const name of ['weQ.exe', 'weq.exe', 'weq', 'WeQ']) {
      candidates.push(join(appRoot, name));
    }
    if (existsSync(appRoot)) {
      for (const name of readdirSync(appRoot)) {
        candidates.push(join(appRoot, name));
      }
    }
  }
  const found = candidates.find((path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
  if (!found) throw new Error(`无法从 ${workers} 定位打包桌面可执行文件`);
  return found;
}

const executable = resolvePackagedExecutable();
const precheckWorker = join(workers, 'maintenancePrecheckWorker.mjs');
assert.ok(existsSync(precheckWorker), `缺少固定维护预检入口：${precheckWorker}`);
const nativeAddon = join(nativeRoot, process.platform, process.arch, 'nt_helper.node');
assert.ok(existsSync(nativeAddon), `维护预检无法加载 native：${nativeAddon}`);

// 预检只传递合成临时数据；不继承生产签名密钥或开发授权。
for (const name of [
  'NINEBIRD_DEV_LEASE',
  'NINEBIRD_ROOT_PUBKEY_HEX',
  'NINEBIRD_SIGNING_KEY',
  'NINEBIRD_SIGNING_KEY_FILE',
  'NODE_OPTIONS',
  'NODE_PATH',
]) {
  delete process.env[name];
}

const root = await mkdtemp(join(tmpdir(), 'weq-native-maintenance-'));
process.env.WEQ_LOG_DIR = root;
const dbName = 'probe.db';
const dbPath = join(root, dbName);
const product = join(root, 'product.db');
const id = randomUUID();
let lock;
let barrier = false;
let precheck;

function withDb(run, path = dbPath, options = {}) {
  const db = new DatabaseSync(path, options);
  try {
    db.exec('PRAGMA busy_timeout=0');
    return run(db);
  } finally {
    db.close();
  }
}

function startPrecheck() {
  const child = spawn(executable, [precheckWorker], {
    cwd: root,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      WEQ_NATIVE_DIR: nativeRoot,
      WEQ_LOG_DIR: root,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let stderr = '';
  let fatalError;
  const pending = new Map();
  let nextId = 1;
  let readyResolve;
  let readyReject;
  let readySettled = false;
  const ready = new Promise((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });
  const failAll = (error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    if (!readySettled) {
      readySettled = true;
      readyReject(error);
    }
  };
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8192);
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fatalError = new Error(`维护预检 worker 输出无效 JSON：${line.slice(0, 200)}`);
        failAll(fatalError);
        continue;
      }
      if (message.type === 'ready') {
        if (!readySettled) {
          readySettled = true;
          readyResolve(message);
        }
      } else if (message.type === 'fatal') {
        fatalError = new Error(`维护预检 worker 失败：${message.error}`);
        failAll(fatalError);
      } else if (typeof message.id === 'number') {
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id);
        if (message.ok) request.resolve(message.value);
        else request.reject(new Error(`维护预检 ${request.op} 失败：${message.error}`));
      }
    }
  });
  child.once('error', (error) => failAll(error));
  child.once('close', (code, signal) => {
    if (!readySettled || pending.size > 0 || fatalError) {
      failAll(
        fatalError ?? new Error(`维护预检 worker 提前退出（${signal ?? code}）：${stderr.trim()}`),
      );
    }
  });
  return {
    child,
    ready,
    call(op, args = {}) {
      const requestId = nextId++;
      return new Promise((resolveRequest, rejectRequest) => {
        pending.set(requestId, { op, resolve: resolveRequest, reject: rejectRequest });
        child.stdin.write(`${JSON.stringify({ id: requestId, op, ...args })}\n`);
      });
    },
    async close() {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      try {
        await this.call('shutdown');
      } catch {
        /* 进程可能已退出 */
      }
      await new Promise((resolveExit) => {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return resolveExit();
        const timer = setTimeout(() => {
          this.child.kill('SIGKILL');
        }, 2000);
        this.child.once('close', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
      if (this.child.exitCode !== 0)
        throw new Error(
          `维护预检 worker 异常退出（${this.child.exitCode ?? this.child.signalCode}）：${stderr.trim()}`,
        );
    },
  };
}

function normalizeRows(rows) {
  return rows.map((row) =>
    row.map((cell) => (typeof cell === 'string' && /^-?\d+$/.test(cell) ? BigInt(cell) : cell)),
  );
}

async function verifyRepairCapabilities(directory, algo) {
  const repairDbPath = join(directory, 'repair-source.db');
  const backup = join(directory, 'repair-backup.db');
  const outPath = join(directory, 'repair-streaming.db');
  const key = 'weq-release-fixture';
  const header = Buffer.alloc(1024);
  header.write('SQLite header 3\0');
  header.write('QQ_NT DB', 32);
  await writeFile(repairDbPath, header);
  await precheck.call('write-repair-fixture', { dbPath: repairDbPath, key, algo });

  const {
    full: fullScan,
    resumed,
    checkpoints,
  } = await precheck.call('scan-repair', {
    dbPath: repairDbPath,
    key,
    algo,
  });
  await setImmediate();
  assert.equal(fullScan.usedHmac, true);
  assert.deepEqual(resumed.badPages, []);
  assert.equal(resumed.pageCount, fullScan.pageCount);
  assert.equal(checkpoints[0]?.firstPage, 2);
  assert.equal(checkpoints.at(-1)?.nextPage, fullScan.pageCount + 1);

  const original = await readFile(repairDbPath);
  const { report, progress } = await precheck.call('recover-streaming', {
    options: { dbPath: repairDbPath, outPath, workDir: directory, key, algo, sourceScan: fullScan },
  });
  await setImmediate();
  assert.equal(report.verification.healthy, true);
  const verified = await precheck.call('read-probe', { dbPath: outPath, key, algo });
  assert.deepEqual(normalizeRows(verified.rows), [[42n]]);
  assert.equal(progress.at(-1), (await readFile(outPath)).length - header.length);
  assert.deepEqual(await readFile(repairDbPath), original);

  await copyFile(repairDbPath, backup);
  const damaged = Buffer.from(original);
  // SHA1 页的最后 48 字节是保留区，前 16 字节是 IV。损坏签名，保留密文和 IV。
  const pageTwoSignature = header.length + 2 * fullScan.pageSize - 48 + 16;
  damaged[pageTwoSignature] ^= 0xff;
  await writeFile(repairDbPath, damaged);
  const { scan } = await precheck.call('scan-pages', { dbPath: repairDbPath, key, algo });
  assert.deepEqual(scan.badPages, [2]);
  const { quick } = await precheck.call('assess-quick', {
    dbPath: repairDbPath,
    key,
    algo,
    scan,
    references: [backup],
  });
  assert.deepEqual(quick.evidence?.backupMatches, [2]);
  if (quick.budgetBytes === undefined) {
    // 某些 runner 的临时卷不支持原生克隆，仍须正确返回已核验但无法克隆。
    assert.equal(quick.failure, 'clone-unavailable');
  } else {
    const quickPath = join(directory, 'repair-quick.db');
    const { result } = await precheck.call('repair-quick', {
      options: {
        dbPath: repairDbPath,
        outPath: quickPath,
        workDir: directory,
        key,
        algo,
        sourceScan: scan,
      },
      references: [backup],
    });
    assert.equal(result.verification.healthy, true);
    const quickRows = await precheck.call('read-probe', { dbPath: quickPath, key, algo });
    assert.deepEqual(normalizeRows(quickRows.rows), [[42n]]);
  }
  assert.deepEqual(await readFile(repairDbPath), damaged);
  return quick.budgetBytes !== undefined;
}

try {
  precheck = startPrecheck();
  const ready = await precheck.ready;
  assert.equal(ready.capabilities?.role, 'worker');
  assert.equal(ready.capabilities?.authenticated, true);
  assert.ok(ready.capabilities?.capabilities?.includes('worker.offline'));

  const { DatabaseMaintenanceLock } = await tsImport(
    '../apps/desktop/src/main/db_maintenance_lock.ts',
    import.meta.url,
  );
  const { runDatabaseMaintenanceWorker } = await tsImport(
    '../apps/desktop/src/main/db_maintenance_worker_client.ts',
    import.meta.url,
  );

  withDb((db) => {
    db.exec('PRAGMA page_size=4096; CREATE TABLE probe(n); INSERT INTO probe VALUES(1);');
  });
  await copyFile(dbPath, product);
  const target = {
    dbName,
    dbPath,
    dbDir: root,
    uin: '10000',
    key: '',
    algo: { pageHmacAlgorithm: 'SHA1', kdfHmacAlgorithm: 'SHA512' },
  };
  await precheck.call('barrier', { barrierId: id, paths: [dbPath], enabled: true });
  barrier = true;
  const lockOptions = {
    executable,
    workerPath: join(workers, 'dbMaintenanceLockWorker.mjs'),
    nativeRoot,
  };
  lock = new DatabaseMaintenanceLock(lockOptions);
  const locked = await lock.begin(id, [target], AbortSignal.timeout(20_000));
  assert.equal(locked[0]?.error, undefined);
  const scan = await runDatabaseMaintenanceWorker(
    { kind: 'scan', target },
    AbortSignal.timeout(20_000),
    () => {},
    {
      executable,
      workerPath: join(workers, 'dbMaintenanceWorker.mjs'),
      nativeRoot,
    },
  );
  assert.equal(scan.plaintext, true);
  assert.ok(scan.pageCount >= 2);
  await lock.protect(dbPath, product);
  withDb((db) => {
    assert.equal(db.prepare('SELECT n FROM probe').get().n, 1);
    assert.throws(() => db.exec('INSERT INTO probe VALUES(2)'), /database is locked/i);
  });
  await lock.end();
  withDb((db) => db.exec('INSERT INTO probe VALUES(2)'));

  const walPath = join(root, 'cold-wal.db');
  withDb((db) => {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE probe(n); INSERT INTO probe VALUES(1);');
  }, walPath);
  lock = new DatabaseMaintenanceLock(lockOptions);
  const wal = await lock.begin(
    randomUUID(),
    [{ ...target, dbName: 'cold-wal.db', dbPath: walPath }],
    AbortSignal.timeout(20_000),
  );
  assert.equal(wal.length, 1);
  assert.equal(wal[0]?.error, undefined);
  withDb((db) => assert.equal(db.prepare('SELECT n FROM probe').get().n, 1), walPath, {
    readOnly: true,
  });
  withDb(
    (db) => assert.throws(() => db.exec('INSERT INTO probe VALUES(2)'), /database is locked/i),
    walPath,
  );
  await lock.end();
  withDb((db) => db.exec('INSERT INTO probe VALUES(2)'), walPath);
  const cloned = await verifyRepairCapabilities(root, target.algo);
  await precheck.close();
  barrier = false;
  console.log(
    `PASS 配套 native 与维护进程：加锁、扫描续作、流式重建、${cloned ? '同卷快修' : '无克隆时正确回退'}、冷启动 WAL`,
  );
} finally {
  await lock?.terminate();
  if (barrier && precheck?.child.exitCode === null && precheck.child.signalCode === null) {
    await precheck
      ?.call('barrier', { barrierId: id, paths: [dbPath], enabled: false })
      .catch(() => {});
  }
  await precheck?.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
}
