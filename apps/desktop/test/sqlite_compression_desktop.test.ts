// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OverviewStatistics } from '../src/main/overview_statistics';
import { ReactionEventStore } from '../src/main/reaction_events';
import { MessageDeviceSourceStore } from '../src/main/message_device_sources';

const requireHere = createRequire(import.meta.url);
const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');

const roots: string[] = [];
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

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WeQ 桌面端 SQLite 无损压缩与迁移治理', () => {
  it('statistics/overview.sqlite: 旧库无损迁移、16B+群区间去重、断点双读恢复与体积压缩', async () => {
    const dir = tempDir('weq-overview-migrate-');
    const dbPath = join(dir, 'overview.sqlite');
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    const dayMs = 86_400_000;

    // 1) 构造旧版 overview.sqlite（含 32B SHA-256、冗余 message_observations_by_time 索引与触发器）
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE runtime (
        id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL,
        elapsed_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE message_totals (
        source TEXT PRIMARY KEY, started_at INTEGER NOT NULL,
        received INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
        last_received INTEGER
      ) WITHOUT ROWID;
      CREATE TABLE message_observations (
        source TEXT NOT NULL, direction TEXT NOT NULL, identity BLOB NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY (source, direction, identity)
      ) WITHOUT ROWID;
      CREATE INDEX message_observations_by_time
        ON message_observations (source, observed_at, direction);
      CREATE TRIGGER update_message_totals AFTER INSERT ON message_observations
      BEGIN
        INSERT INTO message_totals (source, started_at, received, sent, last_received)
        VALUES (NEW.source, NEW.observed_at, NEW.direction = 'received', NEW.direction = 'sent',
                CASE WHEN NEW.direction = 'received' THEN NEW.observed_at END)
        ON CONFLICT (source) DO UPDATE SET
          started_at = MIN(started_at, excluded.started_at),
          received = received + excluded.received,
          sent = sent + excluded.sent,
          last_received = COALESCE(MAX(last_received, excluded.last_received),
                                   last_received, excluded.last_received);
      END;
      INSERT INTO runtime VALUES (1, ${now - 10 * dayMs}, 123456);
    `);

    const ins = legacy.prepare(
      'INSERT INTO message_observations(source, direction, identity, observed_at) VALUES (?, ?, ?, ?)',
    );
    const sampleIdentity = JSON.stringify(['group', '888001', '1', 'u_alice', '1001']);
    const sampleSentIdentity = 'legacy-sent-1';
    let expectedRecv24h = 0;
    let expectedSent24h = 0;
    const totalRecv = 6000;
    const totalSent = 400;

    legacy.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= totalRecv; i++) {
      const idText =
        i === 1
          ? sampleIdentity
          : JSON.stringify([
              'group',
              String(888000 + (i % 10)),
              String(i),
              'u_alice',
              String(1000 + i),
            ]);
      const ts = i <= 5000 ? now - 3 * dayMs + i * 10 : now - 1000 * (totalRecv - i + 1);
      if (ts > now - dayMs && ts <= now) expectedRecv24h++;
      ins.run('acc-main', 'received', createHash('sha256').update(idText).digest(), ts);
    }
    for (let i = 1; i <= totalSent; i++) {
      const idText = i === 1 ? sampleSentIdentity : `legacy-sent-${i}`;
      const ts = i <= 300 ? now - 2 * dayMs + i * 10 : now - 500 * (totalSent - i + 1);
      if (ts > now - dayMs && ts <= now) expectedSent24h++;
      ins.run('acc-main', 'sent', createHash('sha256').update(idText).digest(), ts);
    }
    legacy.exec('COMMIT');
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    legacy.close();

    const beforeBytes = sqliteBytes(dbPath);

    // 2) 模拟锁竞争：迁移启动时遇外部写锁不崩溃，解锁后可续迁
    const blocker = new DatabaseSync(dbPath);
    blocker.exec('BEGIN IMMEDIATE');
    const clock = { wall: () => now, steady: () => 0 };
    const lockedStats = new OverviewStatistics(dir, clock);
    await lockedStats.ready();
    blocker.exec('ROLLBACK');
    blocker.close();

    // 3) 断点续迁（先迁 1 批 = 5000 行，验证双读一致且不重复计数）
    await lockedStats.resumeMaintenance(1);
    const midSnap = await lockedStats.snapshot('acc-main');
    expect(midSnap.messages).toEqual({
      startedAt: now - 3 * dayMs + 10,
      received: totalRecv,
      sent: totalSent,
      received24h: expectedRecv24h,
      sent24h: expectedSent24h,
      lastReceivedAt: now - 1000,
    });
    // 中途重放旧记录应双读命中去重
    lockedStats.send('acc-main', sampleSentIdentity, now);
    expect((await lockedStats.snapshot('acc-main')).messages?.sent).toBe(totalSent);

    // 4) 完成剩余迁移并回收死页
    await lockedStats.resumeMaintenance();
    const afterSnap = await lockedStats.snapshot('acc-main');
    expect(afterSnap.messages).toEqual(midSnap.messages);
    expect(afterSnap.runtime.totalSeconds).toBe(123);

    // 5) 升级后重放旧群消息 & 旧发送仍 100% 命中去重
    lockedStats.receive(
      'acc-main',
      { uid: 'u_self', uin: '10000' },
      {
        kind: 'group',
        conv: '888001',
        msgSeq: '1',
        msgRandom: '1001',
        senderUid: 'u_alice',
        senderUin: '10002',
        sendTime: String(Math.floor(now / 1000)),
      },
      now,
    );
    lockedStats.send('acc-main', sampleSentIdentity, now);
    expect((await lockedStats.snapshot('acc-main')).messages?.received).toBe(totalRecv);
    expect((await lockedStats.snapshot('acc-main')).messages?.sent).toBe(totalSent);

    // 6) 新群消息乱序/离线晚到合并为单区间，不产生大量哈希行
    const seqs = [10, 11, 12, 14, 15, 13, 12, 13];
    for (const seq of seqs) {
      lockedStats.receive(
        'acc-main',
        { uid: 'u_self', uin: '10000' },
        {
          kind: 'group',
          conv: '999001',
          msgSeq: String(seq),
          msgRandom: String(seq + 100),
          senderUid: 'u_bob',
          senderUin: '10003',
          sendTime: String(Math.floor(now / 1000)),
        },
        now,
      );
    }
    expect((await lockedStats.snapshot('acc-main')).messages?.received).toBe(totalRecv + 6);
    await lockedStats.close();

    // 7) 核查终态结构、单区间合并、auto_vacuum=INCREMENTAL 与体积收益
    const check = new DatabaseSync(dbPath);
    expect(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='message_observations'").get(),
    ).toBeUndefined();
    expect(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='message_observations_by_time'").get(),
    ).toBeUndefined();
    expect((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(
      2,
    );
    const ranges = check
      .prepare('SELECT start_seq, end_seq FROM message_seq_ranges ORDER BY start_seq')
      .all();
    expect(ranges).toEqual([{ start_seq: 10, end_seq: 15 }]);
    check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    check.close();

    const afterBytes = sqliteBytes(dbPath);
    console.info(
      `[bench] overview.sqlite: ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.45);
  });

  it('reaction-events.sqlite: 旧库迁移、(uid,uin) 字典化、部分索引与冷块 zstd 归档', async () => {
    const dir = tempDir('weq-reaction-migrate-');
    const dbPath = join(dir, 'reaction-events.sqlite');
    const nowSec = 1_780_000_000;

    // 构造旧版宽表（含 1500 条历史记录，其中 1300 条超过 14 天、200 条为近期，仅少量 target_is_self=1）
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE reaction_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_code TEXT NOT NULL,
        target_seq INTEGER NOT NULL,
        emoji_code TEXT NOT NULL,
        operator_uid TEXT NOT NULL,
        added INTEGER NOT NULL,
        event_time INTEGER NOT NULL,
        target_sender_uid TEXT NOT NULL DEFAULT '',
        target_sender_uin TEXT NOT NULL DEFAULT '',
        target_is_self INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX idx_reaction_dedupe
        ON reaction_events(group_code, target_seq, emoji_code, operator_uid, added, event_time);
      CREATE INDEX idx_reaction_group_time
        ON reaction_events(group_code, event_time, id);
      CREATE INDEX idx_reaction_group_self_time
        ON reaction_events(group_code, target_is_self, event_time, id);
      CREATE INDEX idx_reaction_target_emoji
        ON reaction_events(group_code, target_seq, emoji_code, id);
    `);
    const ins = legacy.prepare(`
      INSERT INTO reaction_events(
        group_code, target_seq, emoji_code, operator_uid, added, event_time,
        target_sender_uid, target_sender_uin, target_is_self
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    legacy.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 1500; i++) {
      const isCold = i <= 1300;
      const isSelf = i % 250 === 0 ? 1 : 0;
      const group = i % 2 === 0 ? '100200300' : '100200301';
      const seq = i === 1 ? 9007199254740993n : BigInt(10_000 + i);
      const t = isCold ? nowSec - 30 * 86_400 + i * 5 : nowSec - 3600 + i;
      ins.run(
        group,
        seq,
        String(76 + (i % 8)),
        `u_operator_${i % 25}`,
        i % 5 === 0 ? 0 : 1,
        t,
        isSelf ? 'u_self_account_uid' : `u_target_${i % 30}`,
        isSelf ? '10000001' : String(20000000 + (i % 30)),
        isSelf,
      );
    }
    legacy.exec('COMMIT');
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    legacy.close();

    const beforeBytes = sqliteBytes(dbPath);
    const store = new ReactionEventStore(dbPath, { coldArchiveAfterSec: 14 * 86_400 });
    // 触发打开、迁移与冷归档（open 内部已按系统时钟自动归档，再以测试时钟补跑确认幂等）
    await store.archiveCold(nowSec);

    // 验证全量回读与大 int64 target_seq 精度、onlySelf 筛选、latestAddedTimes 与跨冷块幂等去重
    const allOdd = await store.listInRange('100200301', 0, nowSec + 1000, false, 2000);
    expect(allOdd).toHaveLength(750);
    expect(allOdd[0]?.targetSeq).toBe('9007199254740993');

    const selfEven = await store.listInRange('100200300', 0, nowSec + 1000, true, 2000);
    expect(selfEven).toHaveLength(6);
    expect(selfEven.every((e) => e.targetIsSelf && e.targetSenderUin === '10000001')).toBe(true);

    const latest = await store.latestAddedTimes('100200301', '9007199254740993', '77');
    expect(latest.get('u_operator_1')).toBe(nowSec - 30 * 86_400 + 5);

    // 重复推送已归档进冷块的事件仍幂等忽略
    const dup = await store.record({
      groupCode: '100200301',
      targetSeq: '9007199254740993',
      emojiCode: '77',
      operatorUid: 'u_operator_1',
      added: true,
      eventTime: nowSec - 30 * 86_400 + 5,
      targetSenderUid: 'u_target_1',
      targetSenderUin: '20000001',
      targetIsSelf: false,
    });
    expect(dup).toBeNull();
    await store.dispose();

    const check = new DatabaseSync(dbPath);
    expect(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='reaction_events'").get(),
    ).toBeUndefined();
    const coldCount = Number(
      (
        check.prepare('SELECT COALESCE(SUM(row_count),0) AS n FROM reaction_cold_chunks').get() as {
          n: number;
        }
      ).n,
    );
    expect(coldCount).toBeGreaterThanOrEqual(1200);
    const selfIdxSql = String(
      (
        check
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_reaction_v2_group_self_time'",
          )
          .get() as { sql: string }
      ).sql,
    );
    expect(selfIdxSql).toContain('WHERE target_is_self = 1');
    expect((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(
      2,
    );
    check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    check.close();

    const afterBytes = sqliteBytes(dbPath);
    console.info(
      `[bench] reaction-events.sqlite: ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.4);
  });

  it('message-device-sources.sqlite: 冷块 zstd 归档前后 6 项业务接口完全等价、支持晚到合并与体积压缩', async () => {
    const dir = tempDir('weq-device-cold-');
    const dbPath = join(dir, 'message-device-sources.sqlite');
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    // 写入未归档基线（暂不触发冷归档），以便精确对比归档前后体积与接口一致性
    const store = new MessageDeviceSourceStore(dbPath, {
      coldArchiveAfterMs: 3650 * 86_400_000,
      minArchiveChunkRows: 10_000,
    });

    const entries = [];
    for (let i = 1; i <= 1200; i++) {
      const isCold = i <= 1024;
      const capturedAt = isCold ? nowMs - 30 * 86_400_000 + i * 1000 : nowMs - 3600_000 + i * 1000;
      entries.push({
        kind: i % 4 === 0 ? ('c2c' as const) : ('group' as const),
        conv: i % 4 === 0 ? 'u_peer_1' : i % 2 === 0 ? '700100' : '700200',
        msgSeq: String(i),
        msgRandom: String(90000 + i),
        senderUid: i % 4 === 0 ? undefined : `u_member_${i % 12}`,
        fromAppId: i % 3 === 0 ? 537382819 : 537391628,
        fromInstId: 537382819 + (i % 3),
        liveCluster: i % 2 === 0 ? ('android-main' as const) : ('desktop' as const),
        elemTags: i % 5 === 0 ? [1, 2, 37] : [1, 37],
        clientSeq: 100 + i,
        isSelf: i % 20 === 0,
        sentFromWeq: i % 40 === 0,
        hostPlatform: i % 40 === 0 ? ('macos' as const) : undefined,
        sendOrigin: i % 40 === 0 ? ('desktop' as const) : undefined,
        capturedAt,
      });
    }
    await store.recordBatch(entries);

    // 记录归档前各业务接口基准输出
    const beforeLookup = await store.lookupBatch('group', '700200', [
      '1',
      '51',
      '501',
      '1051',
      '1199',
    ]);
    const beforeSingle = await store.getForMessage('group', '700200', '101');
    const beforeRecent = await store.recentGroupSources('u_member_1');
    const probeMidMs = nowMs - 30 * 86_400_000 + 300_500;
    const beforeCoverage = await store.getCaptureCoverage(probeMidMs);
    const beforeSummary = await store.summarizeByWindow(0, 0);
    const beforeWindowed = await store.summarizeByWindow(
      Math.floor((nowMs - 30 * 86_400_000 + 200_000) / 1000),
      Math.floor((nowMs - 30 * 86_400_000 + 800_000) / 1000),
    );
    await store.dispose();

    const beforeDb = new DatabaseSync(dbPath);
    beforeDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    beforeDb.close();
    const beforeBytes = sqliteBytes(dbPath);
    const reopened = new MessageDeviceSourceStore(dbPath, {
      coldArchiveAfterMs: 14 * 86_400_000,
      minArchiveChunkRows: 64,
    });
    await reopened.archiveCold(nowMs);
    const midCheck = new DatabaseSync(dbPath);
    const archivedRows = Number(
      (
        midCheck
          .prepare('SELECT COALESCE(SUM(row_count),0) AS n FROM device_source_cold_chunks')
          .get() as { n: number }
      ).n,
    );
    midCheck.close();
    expect(archivedRows).toBeGreaterThanOrEqual(960);

    // 核对 6 项业务接口读回 100% 一致
    expect(
      await reopened.lookupBatch('group', '700200', ['1', '51', '501', '1051', '1199']),
    ).toEqual(beforeLookup);
    expect(await reopened.getForMessage('group', '700200', '101')).toEqual(beforeSingle);
    expect(await reopened.recentGroupSources('u_member_1')).toEqual(beforeRecent);
    expect(await reopened.getCaptureCoverage(probeMidMs)).toEqual(beforeCoverage);

    const sortSum = (rows: typeof beforeSummary) =>
      [...rows].sort(
        (a, b) =>
          (a.fromAppId ?? 0) - (b.fromAppId ?? 0) ||
          (a.fromInstId ?? 0) - (b.fromInstId ?? 0) ||
          String(a.liveCluster ?? '').localeCompare(String(b.liveCluster ?? '')) ||
          String(a.hostPlatform ?? '').localeCompare(String(b.hostPlatform ?? '')) ||
          Number(a.isSelf) - Number(b.isSelf) ||
          Number(a.sentFromWeq) - Number(b.sentFromWeq),
      );
    expect(sortSum(await reopened.summarizeByWindow(0, 0))).toEqual(sortSum(beforeSummary));
    expect(
      sortSum(
        await reopened.summarizeByWindow(
          Math.floor((nowMs - 30 * 86_400_000 + 200_000) / 1000),
          Math.floor((nowMs - 30 * 86_400_000 + 800_000) / 1000),
        ),
      ),
    ).toEqual(sortSum(beforeWindowed));
    expect(sortSum(await reopened.summarizeByWindowAsync(0, 0))).toEqual(sortSum(beforeSummary));

    // 晚到补充字段命中冷块行：合并且不重复计数
    const totalBeforeMerge = (await reopened.summarizeByWindow(0, 0)).reduce(
      (s, r) => s + r.count,
      0,
    );
    await reopened.recordBatch([
      {
        kind: 'group',
        conv: '700200',
        msgSeq: '101',
        sentFromWeq: true,
        hostPlatform: 'macos',
        sendOrigin: 'desktop',
        capturedAt: nowMs,
      },
    ]);
    const merged = await reopened.getForMessage('group', '700200', '101');
    expect(merged).toMatchObject({
      fromAppId: beforeSingle?.fromAppId,
      sentFromWeq: true,
      hostPlatform: 'macos',
      sendOrigin: 'desktop',
      capturedAt: beforeSingle?.capturedAt,
    });
    const totalAfterMerge = (await reopened.summarizeByWindow(0, 0)).reduce(
      (s, r) => s + r.count,
      0,
    );
    expect(totalAfterMerge).toBe(totalBeforeMerge);
    await reopened.dispose();

    const afterBytes = sqliteBytes(dbPath);
    console.info(
      `[bench] message-device-sources.sqlite: ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.65);
  });

  it('message-device-sources.sqlite: 旧库迁移遇写锁竞争时安全降级双读，解锁后自动完成升级', async () => {
    const dir = tempDir('weq-device-lock-fallback-');
    const dbPath = join(dir, 'message-device-sources.sqlite');
    const capturedAt = Date.UTC(2026, 11, 20, 8, 0, 0);

    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE message_device_sources (
        kind TEXT NOT NULL,
        conv TEXT NOT NULL,
        msg_seq TEXT NOT NULL,
        msg_random TEXT NOT NULL DEFAULT '',
        from_app_id INTEGER,
        from_inst_id INTEGER,
        live_cluster TEXT,
        elem_tags TEXT,
        client_seq INTEGER,
        is_self INTEGER NOT NULL DEFAULT 0,
        sent_from_weq INTEGER NOT NULL DEFAULT 0,
        host_platform TEXT,
        send_origin TEXT,
        captured_at INTEGER NOT NULL,
        sender_uid TEXT,
        PRIMARY KEY (kind, conv, msg_seq)
      );
      INSERT INTO message_device_sources VALUES (
        'group', '100', '1', '555', 537382819, 537382819, 'desktop', '1,37', 42, 0, 0,
        'macos', 'desktop', ${capturedAt}, 'u_peer_1'
      );
    `);

    // 外部连接持有写锁，阻止首次打开时的建表与迁移事务
    legacy.exec('BEGIN IMMEDIATE');
    const store = new MessageDeviceSourceStore(dbPath);
    try {
      const single = await store.getForMessage('group', '100', '1');
      expect(single).toMatchObject({
        fromAppId: 537382819,
        fromInstId: 537382819,
        liveCluster: 'desktop',
        elemTags: [1, 37],
        capturedAt,
      });
      expect((await store.lookupBatch('group', '100', ['1'])).get('1')).toMatchObject({
        fromAppId: 537382819,
        liveCluster: 'desktop',
      });
      expect(await store.recentGroupSources('u_peer_1')).toHaveLength(1);
      expect(await store.getCaptureCoverage(capturedAt)).toMatchObject({
        hasRecords: true,
        earliestAt: capturedAt,
        latestAt: capturedAt,
        prevAt: capturedAt,
        nextAt: capturedAt,
      });
      expect(await store.summarizeByWindow(0, 0)).toEqual([
        expect.objectContaining({ fromAppId: 537382819, liveCluster: 'desktop', count: 1 }),
      ]);
      expect(await store.summarizeByWindowAsync(0, 0)).toEqual([
        expect.objectContaining({ fromAppId: 537382819, liveCluster: 'desktop', count: 1 }),
      ]);
    } finally {
      legacy.exec('ROLLBACK');
      legacy.close();
    }

    // 解锁后下一次读取自动完成迁移并删旧表
    expect((await store.getForMessage('group', '100', '1'))?.fromAppId).toBe(537382819);
    await store.dispose();
    const check = new DatabaseSync(dbPath);
    expect(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='message_device_sources'").get(),
    ).toBeUndefined();
    expect(
      (check.prepare('SELECT COUNT(*) c FROM message_device_sources_v2').get() as { c: number }).c,
    ).toBe(1);
    check.close();
  });
});
