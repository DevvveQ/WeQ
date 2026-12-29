import { mkdtempSync, rmSync } from 'node:fs';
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
  });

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
  });
});
