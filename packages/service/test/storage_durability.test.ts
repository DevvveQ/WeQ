import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GroupMsgDb,
  withSyncFull,
  withSyncFullAsync,
  type StorageOptimizationEvent,
} from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub } from '@weq/testkit';
import { ContactHistoryService } from '../src/account/contact_history';
import { createAtomicSwapFsyncHelpers } from '../src/account/contact_history_worker';
import { RoamMsgCacheDb } from '../src/account/roam_msg_cache';
import { RecallArchive } from '../src/account/recall_archive';
import { PerformanceMonitor, type MonitorCollector } from '../src/performance';

const requireHere = createRequire(import.meta.url);
const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');

const roots: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function readSyncMode(db: InstanceType<typeof DatabaseSync>): number {
  return Number((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  closeAllFixtureDbs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SQLite 掉电耐久加固与生命周期回调', () => {
  it('createAtomicSwapFsyncHelpers：文件与目录 fsync 顺序正确，且平滑忽略平台不支持的错误码', () => {
    const calls: string[] = [];
    let nextFd = 10;
    const helpers = createAtomicSwapFsyncHelpers({
      openSync(path, flags) {
        calls.push(`open:${path}:${flags}`);
        return ++nextFd;
      },
      fsyncSync(fd) {
        calls.push(`fsync:${fd}`);
      },
      closeSync(fd) {
        calls.push(`close:${fd}`);
      },
    });

    helpers.fsyncFile('/tmp/history.sqlite.v2tmp');
    helpers.fsyncDir('/tmp');
    expect(calls).toEqual([
      'open:/tmp/history.sqlite.v2tmp:r+',
      'fsync:11',
      'close:11',
      'open:/tmp:r',
      'fsync:12',
      'close:12',
    ]);

    // 平台不支持目录 fsync（EINVAL / EBADF / EPERM / EISDIR）时静默降级
    for (const code of ['EINVAL', 'EBADF', 'EPERM', 'EISDIR'] as const) {
      const ignored = createAtomicSwapFsyncHelpers({
        openSync() {
          const err = Object.assign(new Error(`mock ${code}`), { code });
          throw err;
        },
        fsyncSync() {},
        closeSync() {},
      });
      expect(() => ignored.fsyncDir('/tmp')).not.toThrow();
    }

    // 真正 I/O 异常（如 EIO）不能被吞掉
    const ioError = createAtomicSwapFsyncHelpers({
      openSync() {
        return 99;
      },
      fsyncSync() {
        throw Object.assign(new Error('disk I/O failure'), { code: 'EIO' });
      },
      closeSync() {},
    });
    expect(() => ioError.fsyncDir('/tmp')).toThrow(/disk I\/O failure/);

    // fsyncFile 在 r+ 打开成功但 fsyncSync 报 EPERM 回落 r 时，必须先关闭首个 fd 再重开
    const fallbackLog: string[] = [];
    let fallbackFd = 20;
    const fallbackHelpers = createAtomicSwapFsyncHelpers({
      openSync(path, flags) {
        const fd = ++fallbackFd;
        fallbackLog.push(`open:${path}:${flags}:${fd}`);
        return fd;
      },
      fsyncSync(fd) {
        fallbackLog.push(`fsync:${fd}`);
        if (fd === 21) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }
      },
      closeSync(fd) {
        fallbackLog.push(`close:${fd}`);
      },
    });
    fallbackHelpers.fsyncFile('/tmp/history.sqlite.v2tmp');
    expect(fallbackLog).toEqual([
      'open:/tmp/history.sqlite.v2tmp:r+:21',
      'fsync:21',
      'close:21',
      'open:/tmp/history.sqlite.v2tmp:r:22',
      'fsync:22',
      'close:22',
    ]);
  });

  it('withSyncFull / withSyncFullAsync：迁移期间切至 FULL(2)，正常返回与异常退出均恢复 NORMAL(1)', async () => {
    const dir = tempDir('weq-sync-full-');
    const dbPath = join(dir, 'sync.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    expect(readSyncMode(db)).toBe(1);

    let insideMode = -1;
    withSyncFull(db, () => {
      insideMode = readSyncMode(db);
    });
    expect(insideMode).toBe(2);
    expect(readSyncMode(db)).toBe(1);

    expect(() =>
      withSyncFull(db, () => {
        expect(readSyncMode(db)).toBe(2);
        throw new Error('simulated batch failure');
      }),
    ).toThrow(/simulated batch failure/);
    expect(readSyncMode(db)).toBe(1);

    // 关闭后的连接调用 withSyncFull 不应从 finally 抛出二次异常
    db.close();
    expect(() => withSyncFull(db, () => 'ok')).not.toThrow();

    // 异步包装器同样保证 FULL -> NORMAL 严格成对恢复
    const sqlLog: string[] = [];
    await expect(
      withSyncFullAsync(
        async (sql) => {
          sqlLog.push(sql);
        },
        async () => {
          throw new Error('async failure');
        },
      ),
    ).rejects.toThrow(/async failure/);
    expect(sqlLog).toEqual(['PRAGMA synchronous = FULL', 'PRAGMA synchronous = NORMAL']);
  });

  it('RoamMsgCacheDb 与 RecallArchive：新库/已迁库零事件，旧库迁移触发回调且执行 FULL→NORMAL', async () => {
    const dir = tempDir('weq-service-opt-');
    const nt = createSqliteStub();

    // 1) 新建 RoamMsgCacheDb：零优化事件
    const freshRoamEvents: StorageOptimizationEvent[] = [];
    const freshRoam = new RoamMsgCacheDb(
      nt,
      join(dir, 'fresh-roam.db'),
      () => [],
      (e) => freshRoamEvents.push(e),
    );
    await freshRoam.latestSent();
    freshRoam.close();
    expect(freshRoamEvents).toHaveLength(0);

    // 2) 旧版 RoamMsgCacheDb：迁移触发 start -> progress(reclaiming) -> complete
    const legacyRoamPath = join(dir, 'legacy-roam.db');
    {
      const legacy = new DatabaseSync(legacyRoamPath);
      legacy.exec(`
        CREATE TABLE gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sender_uin TEXT NOT NULL, send_time INTEGER NOT NULL,
          elements TEXT NOT NULL, decoration TEXT, fetched_at INTEGER NOT NULL,
          nt_seq_verified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE TABLE native_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
        );
        CREATE TABLE protocol_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id)
        );
        CREATE TABLE protocol_gap_observation (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          raw_hash TEXT NOT NULL, reason TEXT NOT NULL, protocol_raw TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,raw_hash)
        );
        CREATE TABLE protocol_sent_file (
          kind TEXT NOT NULL, conv TEXT NOT NULL, file_token TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(kind,conv,file_token)
        );
        INSERT INTO protocol_gap_msg(kind, conv, msg_seq, msg_id, nt_seq_verified, payload)
        VALUES ('group', '1001', 1, 'm1', 1, '{"kind":"group","conv":"1001","msgId":"m1","msgSeq":"1","senderUid":"u_a","senderUin":"1","sendTime":"1700000000","elements":[]}');
      `);
      legacy.close();
    }
    const legacyRoamEvents: StorageOptimizationEvent[] = [];
    const legacyRoam = new RoamMsgCacheDb(
      nt,
      legacyRoamPath,
      () => [],
      (e) => legacyRoamEvents.push(e),
    );
    await legacyRoam.latestSent();
    legacyRoam.close();
    expect(legacyRoamEvents[0]?.type).toBe('start');
    expect(legacyRoamEvents.some((e) => e.type === 'progress' && e.stage === 'reclaiming')).toBe(
      true,
    );
    expect(legacyRoamEvents.at(-1)?.type).toBe('complete');

    // 3) RecallArchive：新库零事件，含旧 recalled=1 行触发迁移事件
    const freshRecallEvents: StorageOptimizationEvent[] = [];
    const freshRecall = new RecallArchive(
      nt,
      join(dir, 'fresh-recall.db'),
      () => true,
      () => {},
      (e) => freshRecallEvents.push(e),
    );
    await freshRecall.observe([]);
    expect(freshRecallEvents).toHaveLength(0);

    const legacyRecallPath = join(dir, 'legacy-recall.db');
    {
      const legacy = new DatabaseSync(legacyRecallPath);
      legacy.exec(`
        CREATE TABLE recall_snapshot (
          identity TEXT PRIMARY KEY, kind TEXT, conv TEXT, msg_id TEXT, seq INTEGER,
          sender TEXT, client_seq TEXT, observed INTEGER, recalled INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL
        );
        INSERT INTO recall_snapshot VALUES (
          'group:1001:1:u_a:m1', 'group', '1001', 'm1', 1, 'u_a', '', 1700000000000, 1,
          '{"kind":"group","conv":"1001","msgId":"m1","msgSeq":"1","senderUid":"u_a","senderUin":"1","sendTime":"1700000000","elements":[],"recall":{"revokeUid":"u_a","sameSender":true,"recallTs":1700000010}}'
        );
      `);
      legacy.close();
    }
    const legacyRecallEvents: StorageOptimizationEvent[] = [];
    const legacyRecall = new RecallArchive(
      nt,
      legacyRecallPath,
      () => true,
      () => {},
      (e) => legacyRecallEvents.push(e),
    );
    await legacyRecall.observe([]);
    expect(legacyRecallEvents[0]?.type).toBe('start');
    expect(legacyRecallEvents.at(-1)?.type).toBe('complete');

    // 4) RecallArchive 迁移遇到非暂缓异常：只发出 failed，绝不被后续 complete 覆盖
    const failRecallPath = join(dir, 'fail-recall.db');
    {
      const legacy = new DatabaseSync(failRecallPath);
      legacy.exec(`
        CREATE TABLE recall_snapshot (
          identity TEXT PRIMARY KEY, kind TEXT, conv TEXT, msg_id TEXT, seq INTEGER,
          sender TEXT, client_seq TEXT, observed INTEGER, recalled INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL
        );
        INSERT INTO recall_snapshot VALUES (
          'group:1001:1:u_a:m1', 'group', '1001', 'm1', 1, 'u_a', '', 1700000000000, 1,
          '{"kind":"group","conv":"1001","msgId":"m1","msgSeq":"1","senderUid":"u_a","senderUin":"1","sendTime":"1700000000","elements":[]}'
        );
      `);
      legacy.close();
    }
    const failNt = {
      executeSql: nt.executeSql,
      closeDb: nt.closeDb,
      executeSqlWrite: async (path: string, sql: string, values?: unknown) => {
        if (sql.includes('INSERT INTO recall_cold_chunks')) {
          throw new Error('corrupt chunk write EIO');
        }
        return nt.executeSqlWrite(path, sql, values as never);
      },
    };
    const failRecallEvents: StorageOptimizationEvent[] = [];
    const failRecall = new RecallArchive(
      failNt,
      failRecallPath,
      () => true,
      () => {},
      (e) => failRecallEvents.push(e),
    );
    await failRecall.observe([]);
    expect(failRecallEvents.map((e) => e.type)).toEqual(['start', 'failed']);

    // 5) RoamMsgCacheDb 打包遇到非暂缓异常：发出 failed 而非 complete
    const failRoamPath = join(dir, 'fail-roam.db');
    {
      const legacy = new DatabaseSync(failRoamPath);
      legacy.exec(`
        CREATE TABLE gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sender_uin TEXT NOT NULL, send_time INTEGER NOT NULL,
          elements TEXT NOT NULL, decoration TEXT, fetched_at INTEGER NOT NULL,
          nt_seq_verified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE TABLE native_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
        );
        CREATE TABLE protocol_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id)
        );
        CREATE TABLE protocol_gap_observation (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          raw_hash TEXT NOT NULL, reason TEXT NOT NULL, protocol_raw TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,raw_hash)
        );
        CREATE TABLE protocol_sent_file (
          kind TEXT NOT NULL, conv TEXT NOT NULL, file_token TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(kind,conv,file_token)
        );
      `);
      const ins = legacy.prepare(
        'INSERT INTO protocol_gap_msg(kind, conv, msg_seq, msg_id, nt_seq_verified, payload) VALUES (?, ?, ?, ?, 1, ?)',
      );
      legacy.exec('BEGIN IMMEDIATE');
      for (let i = 1; i <= 70; i++) {
        ins.run(
          'group',
          '1001',
          i,
          `m${i}`,
          JSON.stringify({
            kind: 'group',
            conv: '1001',
            msgId: `m${i}`,
            msgSeq: String(i),
            senderUid: 'u_a',
            senderUin: '1',
            sendTime: '1700000000',
            elements: [],
          }),
        );
      }
      legacy.exec('COMMIT');
      legacy.close();
    }
    const failRoamNt = {
      executeSql: nt.executeSql,
      closeDb: nt.closeDb,
      executeSqlWrite: async (path: string, sql: string, values?: unknown) => {
        if (sql.includes('INSERT INTO msg_body_chunks')) {
          throw new Error('unexpected pack EIO');
        }
        return nt.executeSqlWrite(path, sql, values as never);
      },
    };
    const failRoamEvents: StorageOptimizationEvent[] = [];
    const failRoam = new RoamMsgCacheDb(
      failRoamNt,
      failRoamPath,
      () => [],
      (e) => failRoamEvents.push(e),
    );
    await failRoam.latestSent();
    failRoam.close();
    expect(failRoamEvents.map((e) => e.type)).toEqual(['start', 'failed']);
  }, 30_000);

  it('PerformanceMonitor 与 GroupSenderNameIndex：旧库迁移上报事件，新库/已迁库零事件', async () => {
    const dir = tempDir('weq-perf-sender-opt-');

    // 1) PerformanceMonitor 旧库迁移
    const perfRoot = join(dir, 'perf');
    const perfDir = join(perfRoot, 'performance-monitor');
    const perfDbPath = join(perfDir, 'history.sqlite');
    {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(perfDir, { recursive: true });
      const legacy = new DatabaseSync(perfDbPath);
      legacy.exec(`
        CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
        CREATE TABLE records(id INTEGER PRIMARY KEY, at REAL NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE points(
          record INTEGER NOT NULL, at REAL NOT NULL, process TEXT NOT NULL, label TEXT NOT NULL,
          segment TEXT NOT NULL, interval_ms REAL NOT NULL,
          cpuPercent REAL, residentBytes REAL, heapBytes REAL, externalBytes REAL, eventLoopP95Ms REAL
        );
        INSERT INTO records VALUES (1, 1700000000000, 'event', '{"version":1,"at":1700000000000,"kind":"event","event":"startup"}');
      `);
      legacy.close();
    }
    const perfEvents: StorageOptimizationEvent[] = [];
    const collector: MonitorCollector = {
      host: 'desktop',
      capabilities: [],
      activate: () => {},
      collect: async () => ({ processes: [], syncMs: 0, waitMs: 0 }),
      dispose: () => {},
    };
    const monitor = new PerformanceMonitor(perfRoot, collector, {
      onStorageOptimization: (e) => perfEvents.push(e),
    });
    cleanups.push(() => monitor.dispose());
    await monitor.ready;
    expect(perfEvents[0]?.type).toBe('start');
    expect(perfEvents.some((e) => e.type === 'progress' && e.stage === 'reclaiming')).toBe(true);
    expect(perfEvents.at(-1)?.type).toBe('complete');
    await monitor.dispose();

    // 已迁性能库再次打开：零事件
    const perfEventsReopen: StorageOptimizationEvent[] = [];
    const monitor2 = new PerformanceMonitor(perfRoot, collector, {
      onStorageOptimization: (e) => perfEventsReopen.push(e),
    });
    cleanups.push(() => monitor2.dispose());
    await monitor2.ready;
    expect(perfEventsReopen).toHaveLength(0);
    await monitor2.dispose();

    // 2) GroupMsgDb 群称呼索引旧库迁移
    const sourcePath = join(dir, 'nt_msg.db');
    {
      const src = new DatabaseSync(sourcePath);
      src.exec(
        'CREATE TABLE group_msg_table ("40001" INTEGER, "40003" INTEGER, "40011" INTEGER, "40020" TEXT, "40027" TEXT, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);',
      );
      src.close();
    }
    const legacyIndexPath = join(dir, 'sender-names.sqlite');
    {
      const idx = new DatabaseSync(legacyIndexPath);
      idx.exec(`
        CREATE TABLE state (id INTEGER PRIMARY KEY, checkpoint TEXT);
        CREATE TABLE names (
          groupCode TEXT, uid TEXT NOT NULL, uin TEXT, name TEXT NOT NULL,
          kind TEXT NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, generation INTEGER NOT NULL
        );
        INSERT INTO names VALUES ('888', 'u_1', '1001', '群昵称', 'display', '00000000001700000000:00000000000000000001:00000000000000000001', '00000000001700000000:00000000000000000001:00000000000000000001', 1);
      `);
      idx.close();
    }
    const senderEvents: StorageOptimizationEvent[] = [];
    const groupDb = new GroupMsgDb(createSqliteStub(), {
      dbPath: sourcePath,
      senderNameIndexPath: legacyIndexPath,
      onStorageOptimization: (e) => senderEvents.push(e),
    });
    cleanups.push(() => groupDb.close());
    await groupDb.senderNames({ keyword: '群昵称', limit: 10 });
    expect(senderEvents[0]?.type).toBe('start');
    expect(senderEvents.at(-1)?.type).toBe('complete');
  }, 30_000);

  it('降级防炸保护：history.v2.sqlite / roam-msg/<uin>.v2.db / group-sender-names/<hash>.v2.sqlite 无损迁移、自动删旧且共存不覆盖', async () => {
    const dir = tempDir('weq-v2-downgrade-');

    // 1) contacts/history.sqlite -> contacts/history.v2.sqlite
    const contactsDir = join(dir, 'contacts');
    mkdirSync(contactsDir, { recursive: true });
    const legacyContactPath = join(contactsDir, 'history.sqlite');
    const v2ContactPath = join(contactsDir, 'history.v2.sqlite');
    {
      const v1 = new DatabaseSync(legacyContactPath);
      v1.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL);
        CREATE TABLE aliases(alias TEXT PRIMARY KEY, entity TEXT NOT NULL);
        CREATE TABLE versions(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, category TEXT NOT NULL,
          source TEXT NOT NULL, scope TEXT NOT NULL, completeness TEXT NOT NULL, hash TEXT NOT NULL,
          first_at REAL NOT NULL, last_at REAL NOT NULL, effective_hash TEXT);
        CREATE TABLE projections(key TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
      `);
      const payload = JSON.stringify({ v: { nick: 'V1原值' } });
      const hash = createHash('sha256').update(payload).digest('hex');
      v1.prepare('INSERT INTO content VALUES(?, 0, ?)').run(hash, Buffer.from(payload, 'utf8'));
      v1.prepare('INSERT INTO versions VALUES(1, ?, ?, ?, ?, ?, ?, 100, 100, NULL)').run(
        'friend:u_v1',
        'profile',
        'local',
        '',
        'complete',
        hash,
      );
      v1.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      v1.close();
    }
    const chEvents: StorageOptimizationEvent[] = [];
    const ch = new ContactHistoryService(contactsDir, {
      minFreeBytesForCompaction: 0,
      onStorageOptimization: ({ event }) => chEvents.push(event),
    });
    cleanups.push(() => ch.dispose());
    await ch.migration;
    expect(existsSync(v2ContactPath)).toBe(true);
    expect(existsSync(legacyContactPath)).toBe(false);
    expect(existsSync(`${legacyContactPath}-wal`)).toBe(false);
    expect(existsSync(`${legacyContactPath}-shm`)).toBe(false);
    expect(chEvents[0]?.type).toBe('start');
    expect(chEvents.at(-1)?.type).toBe('complete');
    expect(
      (await ch.latest({ entity: 'friend:u_v1', category: 'profile', source: 'local' }))?.value,
    ).toEqual({ nick: 'V1原值' });
    await ch.dispose();

    // 模拟降级后旧版重新建出 history.sqlite，新版再开绝不覆盖 history.v2.sqlite
    {
      const downgraded = new DatabaseSync(legacyContactPath);
      downgraded.exec(
        'CREATE TABLE content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL); CREATE TABLE versions(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, category TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL, completeness TEXT NOT NULL, hash TEXT NOT NULL, first_at REAL NOT NULL, last_at REAL NOT NULL);',
      );
      downgraded.close();
    }
    const chReopenEvents: StorageOptimizationEvent[] = [];
    const chReopen = new ContactHistoryService(contactsDir, {
      onStorageOptimization: ({ event }) => chReopenEvents.push(event),
    });
    cleanups.push(() => chReopen.dispose());
    await chReopen.migration;
    expect(chReopenEvents).toHaveLength(0);
    expect(
      (await chReopen.latest({ entity: 'friend:u_v1', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: 'V1原值' });
    await chReopen.dispose();

    // 2) roam-msg/<uin>.db -> roam-msg/<uin>.v2.db
    const closedDbPaths: string[] = [];
    const baseNt = createSqliteStub();
    const nt: typeof baseNt = {
      ...baseNt,
      closeDb(dbPath: string) {
        closedDbPaths.push(dbPath);
        return baseNt.closeDb(dbPath);
      },
    };
    const roamDir = join(dir, 'roam-msg');
    mkdirSync(roamDir, { recursive: true });
    const legacyRoamPath = join(roamDir, '10001.db');
    const v2RoamPath = join(roamDir, '10001.v2.db');
    const deletedBody = Buffer.from('[已删除]', 'utf8');
    const deletedObsRawB64 = Buffer.concat([
      Buffer.from([0x1a, deletedBody.length]),
      deletedBody,
    ]).toString('base64');
    {
      const v1 = new DatabaseSync(legacyRoamPath);
      v1.exec(`
        CREATE TABLE gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sender_uin TEXT NOT NULL, send_time INTEGER NOT NULL,
          elements TEXT NOT NULL, decoration TEXT, fetched_at INTEGER NOT NULL,
          nt_seq_verified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE TABLE native_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
        );
        CREATE TABLE protocol_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id)
        );
        CREATE TABLE protocol_gap_observation (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          raw_hash TEXT NOT NULL, reason TEXT NOT NULL, protocol_raw TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,raw_hash)
        );
        CREATE TABLE protocol_sent_file (
          kind TEXT NOT NULL, conv TEXT NOT NULL, file_token TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(kind,conv,file_token)
        );
      `);
      const ins = v1.prepare(
        'INSERT INTO protocol_gap_msg(kind, conv, msg_seq, msg_id, nt_seq_verified, payload) VALUES (?, ?, ?, ?, 1, ?)',
      );
      v1.exec('BEGIN IMMEDIATE');
      for (let i = 1; i <= 70; i++) {
        ins.run(
          'group',
          '88801',
          i,
          `m_${i}`,
          JSON.stringify({
            kind: 'group',
            conv: '88801',
            msgId: `m_${i}`,
            msgSeq: String(i),
            senderUid: 'u_sender',
            senderUin: '10002',
            sendTime: String(1_700_000_000 + i),
            elements: [{ type: 'text', data: { text: `msg-${i}` } }],
          }),
        );
      }
      v1.prepare(
        'INSERT INTO protocol_gap_observation(kind, conv, msg_seq, raw_hash, reason, protocol_raw) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('group', '88801', 71, 'hash_deleted_71', 'missing_message_identity', deletedObsRawB64);
      v1.exec('COMMIT');
      v1.close();
    }

    // 未迁旧库前：calendarConversations 与 metadataOnly=true 均只读回退旧文件，不写盘也不生成 .v2.db
    const roamEvents: StorageOptimizationEvent[] = [];
    const roam = new RoamMsgCacheDb(
      nt,
      v2RoamPath,
      () => [],
      (e) => roamEvents.push(e),
    );
    expect(await roam.calendarConversations('group', ['88801', '99999'])).toEqual(['88801']);
    expect(existsSync(v2RoamPath)).toBe(false);
    expect(existsSync(legacyRoamPath)).toBe(true);
    expect(roamEvents).toHaveLength(0);

    const metaOnly = await roam.query(
      'group',
      '88801',
      1,
      100,
      false,
      100,
      true,
      false,
      undefined,
      true,
    );
    expect(metaOnly).toHaveLength(70);
    expect(existsSync(v2RoamPath)).toBe(false);
    expect(existsSync(legacyRoamPath)).toBe(true);
    expect(roamEvents).toHaveLength(0);

    // queryDeletedGroupSlots 面对未迁旧库：触发无损迁移并按 raw_zstd 准确还原 [已删除] 空槽，且删旧前关闭旧库句柄
    const deletedSlots = await roam.queryDeletedGroupSlots('88801', 1, 100);
    expect(deletedSlots).toHaveLength(1);
    expect(deletedSlots[0]).toMatchObject({ msgSeq: '71', emptyKind: 'deleted' });
    expect(existsSync(v2RoamPath)).toBe(true);
    expect(existsSync(legacyRoamPath)).toBe(false);
    expect(closedDbPaths).toContain(legacyRoamPath);
    expect(roamEvents[0]?.type).toBe('start');
    expect(roamEvents.at(-1)?.type).toBe('complete');

    // 确认 observation 已压缩进 raw_zstd 且清空明文 protocol_raw
    {
      const checkV2 = new DatabaseSync(v2RoamPath, { readOnly: true });
      const obsRow = checkV2
        .prepare('SELECT protocol_raw, raw_zstd FROM protocol_gap_observation WHERE msg_seq = 71')
        .get() as { protocol_raw: string; raw_zstd: Uint8Array | null } | undefined;
      checkV2.close();
      expect(obsRow?.protocol_raw).toBe('');
      expect(obsRow?.raw_zstd).toBeInstanceOf(Uint8Array);
    }

    const fullRows = await roam.query('group', '88801', 1, 100);
    expect(fullRows).toHaveLength(70);
    expect(await roam.calendarConversations('group', ['88801', '99999'])).toEqual(['88801']);
    roam.close();

    // calendarSenderGroups 面对未迁旧库：触发迁移并返回发送者所在群
    const legacySenderRoamPath = join(roamDir, '10002.db');
    const v2SenderRoamPath = join(roamDir, '10002.v2.db');
    {
      const v1 = new DatabaseSync(legacySenderRoamPath);
      v1.exec(`
        CREATE TABLE gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
          sender_uid TEXT NOT NULL, sender_uin TEXT NOT NULL, send_time INTEGER NOT NULL,
          elements TEXT NOT NULL, decoration TEXT, fetched_at INTEGER NOT NULL,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE TABLE native_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
        );
        CREATE TABLE protocol_gap_msg (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(kind,conv,msg_seq,msg_id)
        );
      `);
      v1.prepare(
        'INSERT INTO protocol_gap_msg(kind, conv, msg_seq, msg_id, nt_seq_verified, payload) VALUES (?, ?, ?, ?, 1, ?)',
      ).run(
        'group',
        '88802',
        1,
        'm_sender_1',
        JSON.stringify({
          kind: 'group',
          conv: '88802',
          msgId: 'm_sender_1',
          msgSeq: '1',
          senderUid: 'u_cal_sender',
          senderUin: '20002',
          sendTime: '1700000100',
          elements: [{ type: 'text', data: { text: 'hello' } }],
        }),
      );
      v1.close();
    }
    const roamSender = new RoamMsgCacheDb(nt, v2SenderRoamPath, () => []);
    expect(await roamSender.calendarSenderGroups('u_cal_sender', '20002')).toEqual(['88802']);
    expect(existsSync(v2SenderRoamPath)).toBe(true);
    expect(existsSync(legacySenderRoamPath)).toBe(false);
    roamSender.close();

    // 降级后若旧路径被重建，新版仍优先读 .v2.db 且不覆盖 .v2.db
    {
      const downgraded = new DatabaseSync(legacyRoamPath);
      downgraded.exec(
        'CREATE TABLE protocol_gap_msg(kind TEXT, conv TEXT, msg_seq INTEGER, msg_id TEXT, nt_seq_verified INTEGER, payload TEXT);',
      );
      downgraded.close();
    }
    const roamReopenEvents: StorageOptimizationEvent[] = [];
    const roamReopen = new RoamMsgCacheDb(
      nt,
      v2RoamPath,
      () => [],
      (e) => roamReopenEvents.push(e),
    );
    expect(await roamReopen.query('group', '88801', 1, 100)).toHaveLength(70);
    expect(roamReopenEvents).toHaveLength(0);
    roamReopen.close();

    // 3) group-sender-names/<hash>.sqlite -> group-sender-names/<hash>.v2.sqlite
    const srcPath = join(dir, 'nt_msg.db');
    {
      const src = new DatabaseSync(srcPath);
      src.exec(
        'CREATE TABLE group_msg_table ("40001" INTEGER, "40003" INTEGER, "40011" INTEGER, "40020" TEXT, "40027" TEXT, "40033" INTEGER, "40050" INTEGER, "40090" TEXT, "40093" TEXT);',
      );
      src.close();
    }
    const legacySenderPath = join(dir, 'sender.sqlite');
    const v2SenderPath = join(dir, 'sender.v2.sqlite');
    {
      const oldIdx = new DatabaseSync(legacySenderPath);
      oldIdx.exec(`
        CREATE TABLE state (id INTEGER PRIMARY KEY, checkpoint TEXT);
        CREATE TABLE names (
          groupCode TEXT, uid TEXT NOT NULL, uin TEXT, name TEXT NOT NULL,
          kind TEXT NOT NULL, first TEXT NOT NULL, last TEXT NOT NULL, generation INTEGER NOT NULL
        );
        INSERT INTO names VALUES ('777', 'u_old', '20001', '旧群昵称', 'display', '00000000001700000000:00000000000000000001:00000000000000000001', '00000000001700000000:00000000000000000001:00000000000000000001', 1);
        CREATE TABLE sender_history_targets (
          target TEXT PRIMARY KEY, uid TEXT NOT NULL, grp TEXT NOT NULL,
          identity TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL, cursor TEXT,
          generation INTEGER NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL, accessed INTEGER NOT NULL
        );
        CREATE TABLE sender_history_blocks (
          id INTEGER PRIMARY KEY, target TEXT NOT NULL, scope TEXT NOT NULL, fence TEXT NOT NULL, count INTEGER NOT NULL
        );
        CREATE TABLE sender_history_runs (
          block INTEGER NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL,
          first TEXT NOT NULL, last TEXT NOT NULL, uin TEXT NOT NULL
        );
        CREATE TABLE sender_history_names (
          target TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL,
          first TEXT NOT NULL, last TEXT NOT NULL, uin TEXT NOT NULL
        );
      `);
      oldIdx.close();
    }
    const senderV2Events: StorageOptimizationEvent[] = [];
    const gdb = new GroupMsgDb(nt, {
      dbPath: srcPath,
      senderNameIndexPath: v2SenderPath,
      onStorageOptimization: (e) => senderV2Events.push(e),
    });
    cleanups.push(() => gdb.close());
    await gdb.senderNames({ keyword: '旧群昵称', limit: 10 });
    expect(existsSync(v2SenderPath)).toBe(true);
    expect(existsSync(legacySenderPath)).toBe(false);
    expect(senderV2Events[0]?.type).toBe('start');
    expect(senderV2Events.at(-1)?.type).toBe('complete');
    gdb.close();

    // 共存不覆盖：旧路径重建后再次打开仍只读 .v2.sqlite 且零任务
    {
      const recreated = new DatabaseSync(legacySenderPath);
      recreated.exec(
        'CREATE TABLE names (groupCode TEXT, uid TEXT, uin TEXT, name TEXT, kind TEXT, first TEXT, last TEXT, generation INTEGER);',
      );
      recreated.close();
    }
    const senderReopenEvents: StorageOptimizationEvent[] = [];
    const gdb2 = new GroupMsgDb(nt, {
      dbPath: srcPath,
      senderNameIndexPath: v2SenderPath,
      onStorageOptimization: (e) => senderReopenEvents.push(e),
    });
    cleanups.push(() => gdb2.close());
    await gdb2.senderNames({ keyword: '旧群昵称', limit: 10 });
    expect(senderReopenEvents).toHaveLength(0);
    gdb2.close();
  }, 30_000);
});
