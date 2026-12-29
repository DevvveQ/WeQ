import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { RoamMsgCacheDb, PROTOCOL_DECODE_VERSION } from '../src/account/roam_msg_cache';
import { RecallArchive } from '../src/account/recall_archive';
import type { GapFetchedMessage } from '../src/account/gap_history';
import { performanceWorker } from '../src/performance/worker';
import type { MonitorRecord } from '../src/performance';

const requireHere = createRequire(import.meta.url);
const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');

const roots: string[] = [];
const workers: Worker[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function sqliteBytes(path: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += statSync(path + suffix).size;
    } catch {
      /* ignore */
    }
  }
  return total;
}

async function spawnPerfWorker(path: string) {
  const instance = new Worker(`(${performanceWorker.toString()})(require)`, {
    eval: true,
    workerData: { path },
  });
  workers.push(instance);
  let seq = 0;
  return <T>(method: string, input: object = {}) =>
    new Promise<T>((resolve, reject) => {
      const id = ++seq;
      const listener = (reply: { id: number; value: T; error?: string }) => {
        if (reply.id !== id) return;
        instance.off('message', listener);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.value);
      };
      instance.on('message', listener);
      instance.postMessage({ id, method, input });
    });
}

afterEach(async () => {
  for (const w of workers.splice(0)) await w.terminate();
  closeAllFixtureDbs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WeQ Service 层 SQLite 无损压缩与迁移治理', () => {
  it('cache/roam-msg/<uin>.db: 旧库迁移、提取列去 json_extract、64 条 zstd 分块、保留 protocolRaw 与体积压缩', async () => {
    const dir = tempDir('weq-roam-migrate-');
    const dbPath = join(dir, '10001.db');
    const nt = createSqliteStub();

    // 1) 构造旧版 roam-msg 数据库（无提取列、无分块表、旧 json_extract 索引）
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE gap_msg (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
        sender_uid TEXT NOT NULL, sender_uin TEXT NOT NULL, send_time INTEGER NOT NULL,
        elements TEXT NOT NULL, decoration TEXT, fetched_at INTEGER NOT NULL,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, conv, msg_seq)
      );
      CREATE TABLE native_gap_msg (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
      );
      CREATE INDEX native_gap_seq ON native_gap_msg(kind,conv,accepted,msg_seq);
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
      CREATE INDEX protocol_sent_preview ON protocol_gap_msg(kind,conv,msg_seq)
        WHERE json_extract(payload,'$.localSent')=1 AND (kind='group' OR nt_seq_verified=1);
      CREATE INDEX protocol_gap_id ON protocol_gap_msg(msg_id);
      CREATE INDEX native_gap_accepted_id ON native_gap_msg(msg_id) WHERE accepted=1;
    `);
    const insProto = legacy.prepare(
      'INSERT INTO protocol_gap_msg(kind,conv,msg_seq,msg_id,nt_seq_verified,payload) VALUES(?,?,?,?,?,?)',
    );
    const insNative = legacy.prepare(
      'INSERT INTO native_gap_msg(kind,conv,msg_seq,msg_id,accepted,payload) VALUES(?,?,?,?,?,?)',
    );
    const fakeRawB64 = Buffer.from('weq-protocol-raw-payload-'.repeat(18)).toString('base64');
    legacy.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 320; i++) {
      const localSent = i % 20 === 0;
      const msg: GapFetchedMessage = {
        kind: 'group',
        conv: '888123',
        msgSeq: String(i),
        msgId: String(900000 + i),
        msgRandom: String(7000 + i),
        clientSeq: String(500 + i),
        senderUid: localSent ? 'u_self' : `u_member_${i % 10}`,
        senderUin: localSent ? '10001' : String(20000 + (i % 10)),
        sendTime: String(1760000000 + i * 3),
        ntSeqVerified: true,
        sourceFormat: 'protocol',
        decodeVersion: PROTOCOL_DECODE_VERSION,
        protocolRaw: fakeRawB64,
        ...(localSent ? { localSent: true as const } : {}),
        elements: [
          {
            type: 'text',
            data: { textContent: `第 ${i} 条漫游群聊消息正文，含重复模板字段用于压缩率验证` },
          },
        ],
      };
      insProto.run('group', '888123', i, msg.msgId, 1, JSON.stringify(msg));
    }
    for (let i = 1; i <= 140; i++) {
      const msg = {
        kind: 'c2c',
        conv: 'u_friend',
        msgSeq: String(i),
        msgId: String(800000 + i),
        msgRandom: String(6000 + i),
        senderUid: 'u_friend',
        senderUin: '30001',
        sendTime: String(1760005000 + i * 5),
        ntSeqVerified: true,
        sourceFormat: 'native',
        nativeRaw: {
          elements: [{ elementType: 1, textElement: { content: `原生私聊缓存消息 ${i}` } }],
        },
      };
      insNative.run('c2c', 'u_friend', i, msg.msgId, 1, JSON.stringify(msg));
    }
    legacy.exec('COMMIT');
    legacy.close();

    const beforeBytes = sqliteBytes(dbPath);
    const cache = new RoamMsgCacheDb(nt, dbPath);

    // 2) 触发迁移与所有核心读写接口回读校验
    const groupPage = await cache.query('group', '888123', 1, 320, false, 500, false);
    expect(groupPage).toHaveLength(320);
    expect(groupPage[0]?.protocolRaw).toBe(fakeRawB64);
    expect(groupPage[319]?.elements[0]).toMatchObject({
      type: 'text',
      data: { textContent: '第 320 条漫游群聊消息正文，含重复模板字段用于压缩率验证' },
    });

    // 元数据只读路径不触发写入且保留精确 sendTime / localSent
    const metaRows = await cache.query(
      'group',
      '888123',
      1,
      320,
      false,
      500,
      false,
      false,
      undefined,
      true,
    );
    expect(metaRows).toHaveLength(320);
    expect(metaRows[19]?.localSent).toBe(true);
    expect(metaRows[0]?.sendTime).toBe('1760000003');

    // 未读自发序号、latestSent、sentMessages、findByMsgId、allForExport、calendarSenderGroups
    const unreadSent = await cache.unreadSentSequences('u_self', [
      { peer: '888123', kind: 'group', conv: '888123', after: 0, through: 320 },
    ]);
    expect(unreadSent.get('888123')).toHaveLength(16);
    expect((await cache.latestSent())[0]?.msgSeq).toBe('320');
    expect(await cache.sentMessages('group', '888123')).toHaveLength(16);
    expect((await cache.findByMsgId('900128'))?.protocolRaw).toBe(fakeRawB64);
    expect(await cache.allForExport('group', '888123')).toHaveLength(320);
    expect(await cache.calendarSenderGroups('u_member_1')).toEqual(['888123']);
    expect((await cache.listConversations()).map((c) => c.conv).sort()).toEqual([
      '888123',
      'u_friend',
    ]);

    // 3) 崩溃残留孤立块清理测试
    const raw = fixtureDb(dbPath);
    raw.exec(
      "INSERT INTO msg_body_chunks(id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob) VALUES(99999,2,'group','orphan',1,1,1,X'00')",
    );
    await cache.compact();
    const check = new DatabaseSync(dbPath);
    expect(check.prepare('SELECT 1 FROM msg_body_chunks WHERE id=99999').get()).toBeUndefined();
    const idxSql = String(
      (
        check
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name='protocol_sent_preview'",
          )
          .get() as { sql: string }
      ).sql,
    );
    expect(idxSql).not.toContain('json_extract');
    expect(idxSql).toContain('local_sent=1');
    expect((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(
      2,
    );
    check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    check.close();
    cache.close();

    const afterBytes = sqliteBytes(dbPath);
    console.info(
      `[bench] roam-msg/<uin>.db: ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.45);
  });

  it('cache/roam-msg/<uin>.db: ALTER TABLE 与回填之间中断后，metadataOnly 双读安全且重启完整回填 sendTime=0 的行', async () => {
    const dir = tempDir('weq-roam-crash-gap-');
    const dbPath = join(dir, '10002.db');
    const nt = createSqliteStub();

    // 模拟已执行 ALTER TABLE 添加新列但尚未完成 UPDATE 回填与完成标记落盘的半迁移状态（含 sendTime='0' 的自发消息）
    const crashed = new DatabaseSync(dbPath);
    crashed.exec(`
      CREATE TABLE gap_msg (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
        sender_uid TEXT NOT NULL, sender_uin TEXT NOT NULL, send_time INTEGER NOT NULL,
        elements TEXT NOT NULL, decoration TEXT, fetched_at INTEGER NOT NULL,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, conv, msg_seq)
      );
      CREATE TABLE native_gap_msg (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
        send_time INTEGER NOT NULL DEFAULT 0, has_recall INTEGER NOT NULL DEFAULT 0,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0, sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '', msg_random TEXT NOT NULL DEFAULT '',
        chunk_id INTEGER, chunk_idx INTEGER,
        PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
      );
      CREATE TABLE protocol_gap_msg (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL, nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
        send_time INTEGER NOT NULL DEFAULT 0, local_sent INTEGER NOT NULL DEFAULT 0,
        has_recall INTEGER NOT NULL DEFAULT 0, sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '', msg_random TEXT NOT NULL DEFAULT '',
        client_seq TEXT, chunk_id INTEGER, chunk_idx INTEGER,
        PRIMARY KEY(kind,conv,msg_seq,msg_id)
      );
    `);
    const zeroTimeSent: GapFetchedMessage = {
      kind: 'group',
      conv: '200',
      msgSeq: '7',
      msgId: '70001',
      msgRandom: '777',
      senderUid: 'u_self',
      senderUin: '10002',
      sendTime: '0',
      ntSeqVerified: true,
      sourceFormat: 'protocol',
      localSent: true,
      elements: [{ type: 'text', data: { textContent: 'sendTime=0 自发消息' } }],
    };
    crashed
      .prepare(
        'INSERT INTO protocol_gap_msg(kind,conv,msg_seq,msg_id,nt_seq_verified,payload) VALUES(?,?,?,?,?,?)',
      )
      .run('group', '200', 7, '70001', 1, JSON.stringify(zeroTimeSent));
    crashed.close();

    // 1) 未写完完成标记前，metadataOnly 只读路径必须回落旧 json_extract 读取，不返回空 senderUid/localSent
    const reader = new RoamMsgCacheDb(nt, dbPath);
    const metaBefore = await reader.query(
      'group',
      '200',
      1,
      10,
      false,
      20,
      false,
      false,
      undefined,
      true,
    );
    expect(metaBefore).toHaveLength(1);
    expect(metaBefore[0]).toMatchObject({ localSent: true, senderUid: 'u_self', sendTime: '0' });

    // 2) 正常打开触发 ensureSchema 补齐回填后，sentMessages 必须精确命中该 sendTime=0 的记录
    const sent = await reader.sentMessages('group', '200');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.msgId).toBe('70001');
    reader.close();
  });

  it('cache/anti_recall/retained.db: 旧库迁移、去重 identity 索引、冷热表 64 条 zstd 分块、崩溃双读去重与体积压缩', async () => {
    const dir = tempDir('weq-recall-migrate-');
    const dbPath = join(dir, 'retained.db');
    const nt = createSqliteStub();

    // 1) 构造旧版 retained.db（含冗余 recall_snapshot_identity 索引 + 320 条已撤回 + 50 条热快照）
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE recall_snapshot (
        identity TEXT PRIMARY KEY, kind TEXT, conv TEXT, msg_id TEXT, seq INTEGER, sender TEXT, client_seq TEXT,
        observed INTEGER, recalled INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL
      );
      CREATE UNIQUE INDEX recall_snapshot_identity ON recall_snapshot(identity);
      CREATE INDEX recall_snapshot_match ON recall_snapshot(kind,conv,seq,sender);
      CREATE INDEX recall_snapshot_id ON recall_snapshot(msg_id);
      CREATE INDEX recall_snapshot_unrecalled_scan ON recall_snapshot(recalled) WHERE recalled=0;
      CREATE INDEX recall_snapshot_unrecalled_age ON recall_snapshot(observed) WHERE recalled=0;
      CREATE TABLE recall_pending (identity TEXT PRIMARY KEY, at INTEGER, payload TEXT);
    `);
    const ins = legacy.prepare('INSERT INTO recall_snapshot VALUES (?,?,?,?,?,?,?,?,?,?)');
    const now = Date.now();
    legacy.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 1280; i++) {
      const msg: GapFetchedMessage = {
        kind: 'group',
        conv: '666100',
        msgId: String(50000 + i),
        msgSeq: String(i),
        msgRandom: String(80000 + i),
        senderUid: `u_sender_${i % 8}`,
        senderUin: String(10000 + (i % 8)),
        sendTime: String(1765000000 + i * 2),
        elements: [
          {
            type: 'text',
            data: {
              textContent: `防撤回持久留存正文 #${i}：${'这是一段被撤回的历史群聊消息。'.repeat(12)}`,
            },
          },
        ],
        recall: { revokeUid: `u_sender_${i % 8}`, sameSender: true, recallTs: 1765000005 + i * 2 },
      };
      ins.run(
        `group:666100:${i}:u_sender_${i % 8}:${80000 + i}`,
        'group',
        '666100',
        msg.msgId,
        i,
        msg.senderUid,
        String(i),
        now - 1000,
        1,
        JSON.stringify(msg),
      );
    }
    for (let i = 1; i <= 50; i++) {
      const msg: GapFetchedMessage = {
        kind: 'group',
        conv: '666100',
        msgId: String(90000 + i),
        msgSeq: String(5000 + i),
        senderUid: 'u_hot',
        senderUin: '10099',
        sendTime: String(1766000000 + i),
        elements: [{ type: 'text', data: { textContent: `未撤回热快照 #${i}` } }],
      };
      ins.run(
        `group:666100:${5000 + i}:u_hot:${90000 + i}`,
        'group',
        '666100',
        msg.msgId,
        5000 + i,
        'u_hot',
        String(i),
        now,
        0,
        JSON.stringify(msg),
      );
    }
    legacy.exec('COMMIT');
    legacy.close();

    const beforeBytes = sqliteBytes(dbPath);
    const archive = new RecallArchive(nt, dbPath, () => true, vi.fn());

    // 2) 触发迁移并核对全部业务接口
    const allRecalled = await archive.list('group', '666100', true);
    expect(allRecalled).toHaveLength(1280);
    expect(await archive.list('group', '666100', false)).toHaveLength(50);
    expect((await archive.find('50123'))?.recall?.retained).toBe(true);
    expect(
      await archive.byKeys('group', '666100', [
        ['1', '50001'],
        ['1280', '51280'],
      ]),
    ).toHaveLength(2);
    const unread = await archive.unreadRecalledSequences([
      { peer: '666100', kind: 'group', conv: '666100', after: 100, through: 200 },
    ]);
    expect(unread.get('666100')).toHaveLength(100);
    const page1 = await archive.query('group', '666100', 1, 1280, 10, true);
    expect(page1.map((m) => m.msgSeq)).toEqual([
      '1280',
      '1279',
      '1278',
      '1277',
      '1276',
      '1275',
      '1274',
      '1273',
      '1272',
      '1271',
    ]);
    const page2 = await archive.query('group', '666100', 1, 1280, 10, true, {
      msgSeq: 1271,
      sendTime: Number(page1.at(-1)!.sendTime),
      msgId: page1.at(-1)!.msgId,
    });
    expect(page2[0]?.msgSeq).toBe('1270');

    // 3) 模拟第 2 步后崩溃（冷表与旧热表同时含同一 identity）：双读必须去重且 compact 不多建块
    const raw = fixtureDb(dbPath);
    raw
      .prepare('INSERT INTO recall_snapshot VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(
        'group:666100:1:u_sender_1:80001',
        'group',
        '666100',
        '50001',
        1,
        'u_sender_1',
        '1',
        now,
        1,
        JSON.stringify(allRecalled.find((m) => m.msgSeq === '1')),
      );
    expect(await archive.list('group', '666100', true)).toHaveLength(1280);
    await archive.compact();
    await archive.close();

    const check = new DatabaseSync(dbPath);
    expect(
      check
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='index' AND name='recall_snapshot_identity'",
        )
        .get(),
    ).toBeUndefined();
    expect(
      (
        check.prepare('SELECT COUNT(*) c FROM recall_snapshot WHERE recalled=1').get() as {
          c: number;
        }
      ).c,
    ).toBe(0);
    expect(
      (check.prepare('SELECT COUNT(*) c FROM recall_cold_chunks').get() as { c: number }).c,
    ).toBe(20);
    expect((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(
      2,
    );
    check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    check.close();

    const afterBytes = sqliteBytes(dbPath);
    console.info(
      `[bench] retained.db: ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.35);
  });

  it('performance-monitor/history.sqlite: 旧库迁移、points 字典化、60 条 zstd 分块、部分过期修剪与体积压缩', async () => {
    const dir = tempDir('weq-perf-migrate-');
    const dbPath = join(dir, 'history.sqlite');
    const now = Date.now();

    // 1) 构造旧版 performance-monitor/history.sqlite（600 条多进程采样 + 事件）
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE records(id INTEGER PRIMARY KEY, at REAL NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX records_time ON records(at,id);
      CREATE TABLE points(record INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
        at REAL NOT NULL, process TEXT NOT NULL, label TEXT NOT NULL, segment TEXT NOT NULL, interval_ms REAL NOT NULL,
        cpuPercent REAL, residentBytes REAL, heapBytes REAL, externalBytes REAL, eventLoopP95Ms REAL);
      CREATE INDEX points_time ON points(at,process,segment);
    `);
    const insRec = legacy.prepare('INSERT INTO records(id,at,kind,data) VALUES(?,?,?,?)');
    const insPt = legacy.prepare('INSERT INTO points VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const expectedRecords: MonitorRecord[] = [];
    legacy.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 1200; i++) {
      const at = now - (1200 - i) * 30_000;
      const seg = `seg-${Math.floor(i / 120)}`;
      const isEvent = i % 100 === 0;
      const rec: MonitorRecord = isEvent
        ? {
            version: 1,
            session: 'sess-legacy-01',
            segment: seg,
            kind: 'event',
            at,
            intervalMs: 30_000,
            event: 'sampling-gap',
            reason: 'sleep',
          }
        : {
            version: 1,
            session: 'sess-legacy-01',
            segment: seg,
            kind: 'sample',
            at,
            intervalMs: 30_000,
            syncMs: 1.2,
            waitMs: 0.4,
            processes: [
              {
                key: '1001:1',
                label: '主进程',
                pid: 1001,
                createdAt: 1,
                metrics: {
                  cpuPercent: 4 + (i % 15),
                  residentBytes: 180_000_000 + i * 1024,
                  heapBytes: 64_000_000 + i * 512,
                  externalBytes: 12_000_000,
                  eventLoopP95Ms: 2.5 + (i % 5),
                },
                details: {
                  database: {
                    queued: i % 3,
                    inFlight: 1,
                    oldestWaitMs: 0,
                    configuredReadConcurrency: 4,
                    peakQueued: 5,
                    failed: 0,
                    cancelled: 0,
                    timedOut: 0,
                    budgetTimedOut: 0,
                    recallTimeIndexed: true,
                    nativeQueueMs: 0.5,
                    nativeExecutionMs: 1.8,
                    returnedRows: 42 + (i % 10),
                  },
                  requests: {
                    inFlight: 2,
                    completed: 1200 + i,
                    failed: 0,
                    p95Ms: 4.2,
                  },
                },
              },
              {
                key: '1002:1',
                label: '渲染进程',
                pid: 1002,
                createdAt: 1,
                metrics: {
                  cpuPercent: 8 + (i % 20),
                  residentBytes: 240_000_000 + i * 2048,
                  heapBytes: 96_000_000 + i * 1024,
                  externalBytes: 8_000_000,
                  eventLoopP95Ms: 3.1,
                },
                details: {
                  renderer: {
                    domNodes: 3420 + (i % 50),
                    jsHeapUsedBytes: 88_000_000 + i * 1024,
                    jsHeapTotalBytes: 128_000_000,
                    longTaskCount: i % 2,
                    frameDropCount: 0,
                  },
                },
              },
            ],
          };
      expectedRecords.push(rec);
      insRec.run(i, at, rec.kind, JSON.stringify(rec));
      for (const proc of rec.processes ?? []) {
        insPt.run(
          i,
          at,
          proc.key,
          proc.label,
          seg,
          30_000,
          proc.metrics.cpuPercent,
          proc.metrics.residentBytes,
          proc.metrics.heapBytes,
          proc.metrics.externalBytes,
          proc.metrics.eventLoopP95Ms,
        );
      }
    }
    legacy.exec('COMMIT');
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    legacy.close();

    const beforeBytes = sqliteBytes(dbPath);
    const request = await spawnPerfWorker(dbPath);

    // 2) 验证迁移后 status / history / detail / export / export-file 100% 无损一致
    const st = await request<{ records: number; oldest: number; newest: number }>('status');
    expect(st.records).toBe(1200);
    expect(st.oldest).toBe(expectedRecords[0]!.at);
    expect(st.newest).toBe(expectedRecords[1199]!.at);

    const history = await request<import('../src/performance').MonitorHistory>('history', {
      from: expectedRecords[0]!.at,
      to: expectedRecords[1199]!.at,
      buckets: 20,
    });
    expect(history.events).toHaveLength(12);
    expect(history.processGroups).toEqual(['主进程', '渲染进程']);
    expect(history.points.length).toBeGreaterThan(0);

    const detail = await request<MonitorRecord>('detail', { id: 321 });
    expect(detail).toEqual(expectedRecords[320]);

    const jsonlPath = join(dir, 'export.jsonl');
    await request('export-file', {
      path: jsonlPath,
      format: 'jsonl',
      range: { from: expectedRecords[0]!.at, to: expectedRecords[1199]!.at, buckets: 10 },
    });
    const exported = readFileSync(jsonlPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(exported).toEqual(expectedRecords);

    await request('close');
    const check = new DatabaseSync(dbPath);
    expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name='records'").get()).toBeUndefined();
    expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name='points'").get()).toBeUndefined();
    expect((check.prepare('SELECT COUNT(*) c FROM record_chunks').get() as { c: number }).c).toBe(
      20,
    );
    expect((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(
      2,
    );
    check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    check.close();

    const afterBytes = sqliteBytes(dbPath);
    console.info(
      `[bench] performance-monitor/history.sqlite: ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.25);
  });
});
