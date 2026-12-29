import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import {
  ContactHistoryService,
  decodeContactValue,
  encodeContactValue,
  type ContactHistoryOptions,
} from '../src/account/contact_history';
import { installContactHistoryCapture } from '../src/account/contact_history_capture';
import { projectContactHistoryFields } from '../src/account/contact_field_history';
import { GroupInfoService } from '../src/account/group_info';
import { ContactMetricsService } from '../src/account/contact_metrics';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite',
) as typeof import('node:sqlite');

const opened: ContactHistoryService[] = [];
const roots: string[] = [];

async function open(options?: ContactHistoryOptions, existingRoot?: string) {
  const root = existingRoot ?? (await mkdtemp(join(tmpdir(), 'weq-contact-v2-')));
  if (!existingRoot) roots.push(root);
  const history = new ContactHistoryService(root, options);
  opened.push(history);
  await history.migration;
  return history;
}

afterEach(async () => {
  for (const history of opened.splice(0)) {
    try {
      await history.dispose();
    } catch {
      // ignore already-disposed
    }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('三个已证实丢数据场景修复（latestOnly / 关闭历史）', () => {
  it('场景 1：latestOnly 保存完整群名单时 latestGroupRoster、memberGroups 与成员反查保持一致，分页绝不覆盖完整名册或误判离群', async () => {
    const h = await open();
    const fullRoster = [
      { uid: 'u_alice', uin: 10001n, nick: '甲', card: '甲名片', memberLevel: 5 },
      { uid: 'u_bob', uin: 10002n, nick: '乙', card: '乙名片', memberLevel: 3 },
    ];
    await h.observe({
      entity: 'group:12345',
      category: 'members',
      source: 'online',
      completeness: 'complete',
      value: fullRoster,
      at: 1000,
      latestOnly: true,
    });

    expect(
      (await h.latest({ entity: 'group:12345', category: 'members', source: 'online' }))?.value,
    ).toEqual(fullRoster);
    expect(await h.latestGroupRoster('12345')).toEqual(fullRoster);
    expect(await h.memberGroups()).toEqual(['12345']);
    expect(await h.groupMembersByIdentity('12345', ['u_bob'], false)).toEqual([fullRoster[1]]);
    expect(await h.groupMembersByIdentity('12345', ['10001'], true)).toEqual([fullRoster[0]]);
    // 不追加历史 versions
    expect((await h.list('group:12345')).rows).toHaveLength(0);

    // 后续分页观察（仅返回 1 人，即使未设 scope）不得覆盖完整名册，也不得标出退群
    await h.observe({
      entity: 'group:12345',
      category: 'members',
      source: 'online',
      completeness: 'page',
      value: [fullRoster[0]],
      at: 2000,
      latestOnly: true,
    });
    expect(await h.latestGroupRoster('12345')).toEqual(fullRoster);
    expect((await h.departedMembers('12345')).members).toEqual([]);
  });

  it('场景 2：latestOnly 局部更新保留未返回字段，区分未提供/明确清空/空列表/迟到旧值', async () => {
    const h = await open();
    const key = {
      entity: 'friend:u_partial',
      category: 'profile',
      source: 'online' as const,
      latestOnly: true,
    };
    await h.observe({
      ...key,
      completeness: 'complete',
      value: {
        nick: '旧昵称',
        gender: 1,
        tags: ['游戏', '音乐'],
        details: { school: '示范大学', city: '北京' },
      },
      at: 100,
    });

    // 仅更新昵称 + 嵌套清空 city + undefined 不抹除 gender
    await h.observe({
      ...key,
      completeness: 'partial',
      value: { nick: '新昵称', gender: undefined, details: { city: null } },
      at: 200,
    });
    expect((await h.latest(key))?.value).toEqual({
      nick: '新昵称',
      gender: 1,
      tags: ['游戏', '音乐'],
      details: { school: '示范大学', city: null },
    });

    // 明确清空字符串与空列表生效
    await h.observe({
      ...key,
      completeness: 'partial',
      value: { nick: '', tags: [] },
      at: 300,
    });
    expect((await h.latest(key))?.value).toEqual({
      nick: '',
      gender: 1,
      tags: [],
      details: { school: '示范大学', city: null },
    });

    // 迟到的旧部分更新只补缺字段，绝不覆盖较新值
    await h.observe({
      ...key,
      completeness: 'partial',
      value: { nick: '过期昵称', hometown: '成都' },
      at: 150,
    });
    expect((await h.latest(key))?.value).toEqual({
      nick: '',
      gender: 1,
      tags: [],
      hometown: '成都',
      details: { school: '示范大学', city: null },
    });
  });

  it('场景 3：按 QQ 号写入 latestOnly onlinePerson 后再关联 UID，双向可查且保持账号与来源隔离', async () => {
    const h1 = await open();
    const h2 = await open();

    await h1.observe({
      entity: 'friend:10002',
      category: 'onlinePerson',
      source: 'online',
      value: { nickname: '云端昵称', age: 22 },
      at: 100,
      latestOnly: true,
    });
    await h1.observe({
      entity: 'friend:u_peer',
      category: 'onlinePerson',
      source: 'online',
      value: { nickname: '更新后昵称' },
      at: 200,
      latestOnly: true,
    });
    await h1.observe({
      entity: 'friend:10002',
      category: 'onlinePerson',
      source: 'local',
      value: { nickname: '本地隔离值' },
      at: 150,
      latestOnly: true,
    });

    await h1.link('u_peer', '10002');

    // 归并后 UID 与 UIN 双向均可查且合并了不同时间的部分字段
    const byUid = await h1.latest({
      entity: 'friend:u_peer',
      category: 'onlinePerson',
      source: 'online',
    });
    const byUin = await h1.latest({
      entity: 'friend:10002',
      category: 'onlinePerson',
      source: 'online',
    });
    expect(byUid?.value).toEqual({ nickname: '更新后昵称', age: 22 });
    expect(byUin?.value).toEqual({ nickname: '更新后昵称', age: 22 });

    // source 严格隔离（local 不串入 online）
    const localByUid = await h1.latest({
      entity: 'friend:u_peer',
      category: 'onlinePerson',
      source: 'local',
    });
    expect(localByUid?.value).toEqual({ nickname: '本地隔离值' });

    // 跨账号严格隔离
    expect(
      await h2.latest({ entity: 'friend:u_peer', category: 'onlinePerson', source: 'online' }),
    ).toBeNull();
    expect(
      await h2.latest({ entity: 'friend:10002', category: 'onlinePerson', source: 'online' }),
    ).toBeNull();
  });
});

describe('Schema V2 无损压缩、稀疏时序、头像参数轮转与 V1→V2 迁移基准', () => {
  it('验证 V2 Schema 结构：整数 PK + 32B hash BLOB、effective_id 等值存 NULL、64 条 zstd 分块与数组 varint/delta', async () => {
    const h = await open();
    const members = Array.from({ length: 200 }, (_, i) => ({
      uid: `u_m_${i}`,
      uin: String(20000 + i),
      nick: `成员${i}`,
      card: `名片${i}`,
      level: 10,
    }));
    // 写入 20 份小变化群名册，触发关键帧 + 增量 delta + 64 条 zstd 分块
    for (let round = 0; round < 20; round++) {
      const snapshot = members.map((m, idx) =>
        idx === round % 10 ? { ...m, level: 10 + round } : m,
      );
      const id = await h.observe({
        entity: 'group:88888',
        category: 'members',
        source: 'online',
        completeness: 'complete',
        value: snapshot,
        at: 1000 + round * 100,
      });
      expect(decodeContactValue((await h.version('group:88888', id)).value)).toEqual(snapshot);
    }
    await h.flush();

    const db = new DatabaseSync(join(h.root, 'history.v2.sqlite'));
    try {
      const contentCols = db.prepare('PRAGMA table_info(content)').all() as Array<{
        name: string;
        type: string;
      }>;
      expect(contentCols.map((c) => c.name)).toEqual(['id', 'hash', 'codec', 'data']);

      const sampleHash = db.prepare('SELECT hash FROM content LIMIT 1').get() as {
        hash: Uint8Array;
      };
      expect(sampleHash.hash.byteLength).toBe(32);

      // 完整名册的 effective_id 全部为 NULL
      const nonNullEff = Number(
        (
          db.prepare('SELECT COUNT(*) AS n FROM versions WHERE effective_id IS NOT NULL').get() as {
            n: number;
          }
        ).n,
      );
      expect(nonNullEff).toBe(0);

      // 确认使用了 64 条 zstd 分块（codec=5 -> content_chunks.codec=2）、varint 关键帧（codec=3）与 delta（codec=4）
      const codecs = new Set(
        (db.prepare('SELECT DISTINCT codec FROM content').all() as Array<{ codec: number }>).map(
          (r) => Number(r.codec),
        ),
      );
      expect(codecs.has(5)).toBe(true);
      expect(codecs.has(3)).toBe(true);
      expect(codecs.has(4)).toBe(true);

      const sealedChunks = Number(
        (
          db.prepare('SELECT COUNT(*) AS n FROM content_chunks WHERE codec=2').get() as {
            n: number;
          }
        ).n,
      );
      expect(sealedChunks).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('lastSpeakTime / lastSentTime 拆入稀疏整数时序表：仅发言时间变动不新增版本或内容，历史回读完全无损', async () => {
    const h = await open();
    const baseRoster = Array.from({ length: 100 }, (_, i) => ({
      uid: `u_s_${i}`,
      uin: String(30000 + i),
      nick: `发言者${i}`,
      card: '',
      lastSpeakTime: 1700000000 + i,
      lastSentTime: 1700000000 + i,
    }));

    const id1 = await h.observe({
      entity: 'group:77777',
      category: 'members',
      source: 'online',
      completeness: 'complete',
      value: baseRoster,
      at: 1000,
    });
    const statusAfter1 = await h.status();

    // 连续 10 轮只推进部分成员的 lastSpeakTime / lastSentTime
    let latestRoster = baseRoster;
    for (let round = 1; round <= 10; round++) {
      latestRoster = baseRoster.map((m, idx) =>
        idx < 20
          ? {
              ...m,
              lastSpeakTime: m.lastSpeakTime + round * 60,
              lastSentTime: m.lastSentTime + round * 60,
            }
          : m,
      );
      const idN = await h.observe({
        entity: 'group:77777',
        category: 'members',
        source: 'online',
        completeness: 'complete',
        value: latestRoster,
        at: 1000 + round * 1000,
      });
      expect(idN).toBe(id1);
    }

    const statusAfter10 = await h.status();
    // 0 新增版本，0 新增 content！
    expect(statusAfter10.versions).toBe(statusAfter1.versions);
    expect(statusAfter10.contents).toBe(statusAfter1.contents);
    expect(statusAfter10.activityPoints).toBeGreaterThan(200);

    // 最新名册与 latest() 精确回读最新的 lastSpeakTime / lastSentTime
    expect(await h.latestGroupRoster('77777')).toEqual(latestRoster);
    expect(
      (await h.latest({ entity: 'group:77777', category: 'members', source: 'online' }))?.value,
    ).toEqual(latestRoster);

    // 字段级历史仍能查到该成员的 lastSpeakAt 稀疏变化，并带实证时间标记
    expect((await h.fieldSummary('group:77777', 'u_s_0')).fields).toContain('lastSpeakAt');
    const speakHist = await h.fieldVersions('group:77777', 'lastSpeakAt', 'u_s_0');
    expect(speakHist.rows).toHaveLength(11);
    expect(speakHist.rows[0]?.value).toBe(1700000000 + 600);
    expect(speakHist.rows[0]?.time_kind).toBe('evidenced');
    expect(speakHist.rows[0]?.evidenced_at).toBe((1700000000 + 600) * 1000);
  });

  it('avatarUrl 查询参数（b/ek/s）轮转不触发新版本且保留最新原始地址供离线回读，真换图留存有界缩略图', async () => {
    const h = await open({ maxThumbnailBytes: 400 });
    const imgA = Buffer.alloc(150, 0x41);
    const imgB = Buffer.alloc(150, 0x42);
    const imgC = Buffer.alloc(150, 0x43);
    const imgD = Buffer.alloc(150, 0x44);
    let currentImg = imgA;
    h.setAvatarReader(async () => currentImg);

    const key = { entity: 'friend:u_av', category: 'profile', source: 'local' as const };
    const id1 = await h.observe({
      ...key,
      value: { nick: '小猫', avatarUrl: 'https://qh.qlogo.cn/g?b=qq&k=fixed&ek=token1&s=100' },
      at: 100,
    });
    const contentsBeforeRotation = (await h.status()).contents;
    // 连续多次纯 b/ek/s 轮转（含去掉参数）且图片 SHA-256 不变 → 不产生新版本，也不泄漏任何孤立 content 行
    for (const [idx, url] of [
      'https://qh.qlogo.cn/g?b=sdk&k=fixed&ek=token2&s=640',
      'https://qh.qlogo.cn/g?k=fixed',
      'https://qh.qlogo.cn/g?b=qq&k=fixed&ek=token3&s=40',
      'https://qh.qlogo.cn/g?b=sdk&k=fixed&ek=token4&s=640',
    ].entries()) {
      const idN = await h.observe({
        ...key,
        value: { nick: '小猫', avatarUrl: url },
        at: 120 + idx * 20,
      });
      expect(idN).toBe(id1);
    }
    expect((await h.list('friend:u_av')).rows).toHaveLength(1);
    expect((await h.status()).contents).toBe(contentsBeforeRotation);
    expect((await h.latest(key))?.value).toEqual({
      nick: '小猫',
      avatarUrl: 'https://qh.qlogo.cn/g?b=sdk&k=fixed&ek=token4&s=640',
    });

    // 图片字节真变化 → 触发新版本并按 SHA-256 存储缩略图，超出 maxThumbnailBytes 自动 LRU 淘汰
    const hashes: string[] = [createHash('sha256').update(imgA).digest('hex')];
    for (const [idx, buf] of [imgB, imgC, imgD].entries()) {
      currentImg = buf;
      hashes.push(createHash('sha256').update(buf).digest('hex'));
      await h.observe({
        ...key,
        value: {
          nick: '小猫',
          avatarUrl: `https://qh.qlogo.cn/g?b=sdk&k=fixed&ek=token${idx + 3}&s=640`,
        },
        at: 300 + idx * 100,
      });
    }
    expect((await h.list('friend:u_av')).rows).toHaveLength(4);
    const thumbStats = await h.avatarThumbnailStats();
    expect(thumbStats.bytes).toBeLessThanOrEqual(400);
    // 最新的 imgD 缩略图可读回且字节完全一致
    const latestThumb = await h.avatarThumbnail(hashes.at(-1)!);
    expect(latestThumb && Buffer.from(latestThumb).equals(imgD)).toBe(true);
  });

  it('V1 旧库无损单向迁移至 V2 并验证真实压缩收益（基准输出）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'weq-v1-bench-'));
    roots.push(root);
    const dbPath = join(root, 'history.sqlite');

    // 构造真实 V1 Schema 样本库：300 群成员 × 20 次快照（含 7% 变更与高频 lastSpeakTime 抖动）+ 150 好友资料 + projections
    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL);
      CREATE TABLE aliases(alias TEXT PRIMARY KEY, entity TEXT NOT NULL);
      CREATE TABLE versions(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, category TEXT NOT NULL,
        source TEXT NOT NULL, scope TEXT NOT NULL, completeness TEXT NOT NULL, hash TEXT NOT NULL REFERENCES content(hash),
        first_at REAL NOT NULL, last_at REAL NOT NULL, effective_hash TEXT REFERENCES content(hash));
      CREATE TABLE projections(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE latest_cache(entity TEXT NOT NULL, category TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
        completeness TEXT NOT NULL, updated_at REAL NOT NULL, codec INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY(entity,category,source,scope)) WITHOUT ROWID;
    `);
    const putV1Content = v1.prepare('INSERT OR IGNORE INTO content VALUES(?,?,?)');
    const getV1Content = v1.prepare('SELECT 1 FROM content WHERE hash=?');
    const canonical = (v: unknown): string => {
      if (v === null || typeof v !== 'object') return JSON.stringify(v);
      if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
      return `{${Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
        .join(',')}}`;
    };
    const v1Blob = (val: unknown): string => {
      const text = canonical(val);
      const hash = createHash('sha256').update(text).digest('hex');
      if (!getV1Content.get(hash)) {
        const raw = Buffer.from(text);
        const zipped =
          raw.length > 256
            ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
            : raw;
        putV1Content.run(
          hash,
          zipped.length < raw.length ? 1 : 0,
          zipped.length < raw.length ? zipped : raw,
        );
      }
      return hash;
    };
    const v1Pack = (val: unknown): unknown => {
      if (Array.isArray(val)) return { a: val.map((item) => v1Blob(v1Pack(item))) };
      if (val && typeof val === 'object')
        return {
          o: Object.fromEntries(Object.entries(val).map(([k, v]) => [k, v1Pack(v)])),
        };
      return { v: val };
    };

    const members = Array.from({ length: 500 }, (_, i) => ({
      uid: `u_bench_${i}`,
      uin: String(50000 + i),
      nick: `基准测试成员_${i}`,
      card: `群内名片样式_${i % 20}`,
      level: (i % 50) + 1,
      joinTime: 1680000000 + i * 300,
      lastSpeakTime: 1700000000 + i * 10,
      customTitle: i % 15 === 0 ? '活跃达人' : '',
    }));

    const putV1Version = v1.prepare(
      'INSERT INTO versions(entity,category,source,scope,completeness,hash,first_at,last_at,effective_hash) VALUES(?,?,?,?,?,?,?,?,?)',
    );
    const expectedSnapshots: Array<{ id: number; data: unknown }> = [];

    v1.exec('BEGIN IMMEDIATE');
    let currentRoster = members.map((m) => ({ ...m }));
    for (let round = 0; round < 30; round++) {
      // 每轮 ~7% 成员单调演进：6% 仅 lastSpeakTime 推进，1% 改等级/名片（贴近实测重度群流量特征）
      currentRoster = currentRoster.map((m, i) => {
        if ((i + round * 11) % 100 < 1)
          return { ...m, level: m.level + 1, lastSpeakTime: m.lastSpeakTime + 120 };
        if ((i + round * 11) % 100 < 7) return { ...m, lastSpeakTime: m.lastSpeakTime + 120 };
        return m;
      });
      const snapshot = currentRoster.map((m) => ({ ...m }));
      const h = v1Blob(v1Pack(encodeContactValue(snapshot)));
      const id = Number(
        putV1Version.run(
          'group:90001',
          'members',
          'online',
          '',
          'complete',
          h,
          10000 + round * 1000,
          10000 + round * 1000,
          h,
        ).lastInsertRowid,
      );
      expectedSnapshots.push({ id, data: snapshot });
    }
    for (let i = 0; i < 300; i++) {
      const profile = {
        uid: `u_f_${i}`,
        uin: String(60000 + i),
        nick: `好友昵称_${i}`,
        remark: i % 3 === 0 ? `备注_${i}` : '',
        signature: `这是一段较长的签名文本用于验证小对象 64 条 zstd 分块压缩率_${i}`,
        gender: (i % 2) + 1,
        avatarUrl: `https://qh.qlogo.cn/g?b=qq&k=k${i}&ek=e${i}&s=100`,
      };
      const h = v1Blob(v1Pack(encodeContactValue(profile)));
      putV1Version.run(
        `friend:u_f_${i}`,
        'profile',
        'local',
        '',
        'partial',
        h,
        5000 + i,
        5000 + i,
        h,
      );
    }
    v1.prepare('INSERT INTO aliases VALUES(?,?)').run('friend:60000', 'friend:u_f_0');
    const largeGroups = Array.from({ length: 12 }, (_, i) => ({
      groupCode: String(91000 + i),
      name: `共同群_${i}`,
    }));
    const projHash = v1Blob(v1Pack(encodeContactValue(largeGroups)));
    v1.prepare('INSERT INTO projections VALUES(?,?)').run(
      'friend:60000',
      canonical({
        commonGroups: {
          state: 'ready',
          attemptedAt: 999,
          updatedAt: 999,
          value: { $historyValue: projHash },
        },
      }),
    );
    v1.exec('COMMIT');
    v1.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    v1.close();

    const v1Bytes = (await stat(dbPath)).size;

    // 打开 V2 自动触发单向迁移
    const h = await open(undefined, root);
    const st = await h.status();
    expect(st.schemaVersion).toBe(2);
    expect(st.versions).toBe(330);

    // 验证全量无损回读：首、中、尾快照 + 好友别名 + projections 大值引用
    for (const sample of [expectedSnapshots[0]!, expectedSnapshots[15]!, expectedSnapshots[29]!]) {
      const restored = decodeContactValue((await h.version('group:90001', sample.id)).value);
      expect(restored).toEqual(sample.data);
    }
    expect(
      (await h.latest({ entity: 'friend:60000', category: 'profile', source: 'local' }))?.value,
    ).toMatchObject({ uid: 'u_f_0', nick: '好友昵称_0' });
    expect((await h.projections())['friend:60000']?.commonGroups?.value).toEqual(largeGroups);

    await h.flush();
    await h.dispose();
    opened.pop();
    const v2DbPath = join(root, 'history.v2.sqlite');
    await expect(stat(dbPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const v2Bytes = (await stat(v2DbPath)).size;
    const ratio = v2Bytes / v1Bytes;
    console.info(
      'v1-to-v2-benchmark',
      JSON.stringify({
        v1Bytes,
        v2Bytes,
        savedBytes: v1Bytes - v2Bytes,
        ratioPercent: Number((ratio * 100).toFixed(1)),
      }),
    );
    // 显著压缩：至少缩小到 V1 的 35% 以下
    expect(v2Bytes).toBeLessThan(v1Bytes * 0.35);
  });
});

describe('低磁盘、写锁竞争、中断恢复、可选历史开关与空间回收', () => {
  it('低磁盘时 V1 升级安全暂缓并保持双读兼容，释放空间后可一键升级并回收', async () => {
    const root = await mkdtemp(join(tmpdir(), 'weq-low-disk-v1-'));
    roots.push(root);
    const dbPath = join(root, 'history.sqlite');
    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      CREATE TABLE content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL);
      CREATE TABLE aliases(alias TEXT PRIMARY KEY, entity TEXT NOT NULL);
      CREATE TABLE versions(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, category TEXT NOT NULL,
        source TEXT NOT NULL, scope TEXT NOT NULL, completeness TEXT NOT NULL, hash TEXT NOT NULL REFERENCES content(hash),
        first_at REAL NOT NULL, last_at REAL NOT NULL, effective_hash TEXT REFERENCES content(hash));
      CREATE TABLE projections(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
    `);
    const payload = JSON.stringify({ o: { nick: { v: '旧库保留值' } } });
    const hash = createHash('sha256').update(payload).digest('hex');
    v1.prepare('INSERT INTO content VALUES(?,?,?)').run(hash, 0, Buffer.from(payload));
    v1.prepare('INSERT INTO versions VALUES(1,?,?,?,?,?,?,?,?,?)').run(
      'friend:u_keep',
      'profile',
      'local',
      '',
      'partial',
      hash,
      100,
      100,
      hash,
    );
    v1.close();

    // 磁盘极低：不破坏 V1，降级为只读兼容模式
    const lowDisk = await open({ freeBytesOverride: 1024 }, root);
    const st = await lowDisk.status();
    expect(st.schemaVersion).toBe(1);
    expect(st.migrationDeferredReason).toContain('磁盘');
    expect(
      (await lowDisk.latest({ entity: 'friend:u_keep', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: '旧库保留值' });
    await lowDisk.dispose();
    opened.pop();

    // 释放空间后重新打开：自动升级到 V2 且原数据完好
    const upgraded = await open(undefined, root);
    expect((await upgraded.status()).schemaVersion).toBe(2);
    expect(
      (await upgraded.latest({ entity: 'friend:u_keep', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: '旧库保留值' });
  });

  it('低磁盘与写锁竞争下 reclaimSpace 失败不破坏原库，崩溃残留 .tmp/.bak 自动恢复', async () => {
    const h = await open({ freeBytesOverride: 512 });
    await h.observe({
      entity: 'friend:u_safe',
      category: 'profile',
      source: 'local',
      value: { nick: '原值' },
      at: 100,
    });
    await expect(h.reclaimSpace('compact')).rejects.toThrow('磁盘空间不足');
    expect(
      (await h.latest({ entity: 'friend:u_safe', category: 'profile', source: 'local' }))?.value,
    ).toEqual({ nick: '原值' });
    const root = h.root;
    await h.dispose();
    opened.pop();

    // 模拟崩溃残留 .compact.tmp 与仅剩 .bak（切换中断）
    await writeFile(join(root, 'history.v2.sqlite.compact.tmp'), 'broken-temp');
    const dbPath = join(root, 'history.v2.sqlite');
    const bakPath = join(root, 'history.v2.sqlite.bak');
    // 把正常库移到 .bak，模拟 rename(db, bak) 后崩溃
    const fs = await import('node:fs/promises');
    await fs.rename(dbPath, bakPath);

    const recovered = await open(undefined, root);
    expect(
      (await recovered.latest({ entity: 'friend:u_safe', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: '原值' });
    await expect(stat(join(root, 'history.v2.sqlite.compact.tmp'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(stat(bakPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // 外部持有写锁时 reclaimSpace 安全中止，解锁后正常完成
    const blocker = new DatabaseSync(dbPath);
    blocker.exec('BEGIN IMMEDIATE');
    try {
      await expect(recovered.reclaimSpace('compact', { minFreeBytes: 0 })).rejects.toThrow();
    } finally {
      blocker.exec('ROLLBACK');
      blocker.close();
    }
    const res = await recovered.reclaimSpace('compact', { minFreeBytes: 0 });
    expect(res.versions).toBe(1);
    expect(
      (await recovered.latest({ entity: 'friend:u_safe', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: '原值' });
  });

  it('关闭历史录制停止追加并保留既有历史与最新态/投影/反查，pruneHistory 安全回收历史空间', async () => {
    const h = await open();
    const metrics = new ContactMetricsService(
      join(h.root, 'metrics.json'),
      () => true,
      { interval: 0, concurrency: 1 },
      h,
    );
    await h.observe({
      entity: 'friend:u_toggle',
      category: 'profile',
      source: 'local',
      value: { nick: '第一版', gender: 1 },
      at: 100,
    });
    await h.observe({
      entity: 'friend:u_toggle',
      category: 'profile',
      source: 'local',
      value: { nick: '第二版' },
      at: 200,
    });
    // 补入一条乱序旧版本（更大 id 但更早时间），验证 pruneHistory 使用窗口函数不会丢失最新态
    await h.observe({
      entity: 'friend:u_out_of_order',
      category: 'profile',
      source: 'local',
      value: { nick: '较新值' },
      at: 250,
    });
    await h.observe({
      entity: 'friend:u_out_of_order',
      category: 'profile',
      source: 'local',
      value: { nick: '迟到旧值' },
      at: 120,
    });
    const roster = [
      {
        uid: 'u_toggle',
        uin: 10001n,
        nick: '第二版',
        card: '旧名片',
        memberLevel: 2,
        lastSpeakTime: 1700001234,
        lastSentTime: 1700005678,
      },
    ];
    await h.observe({
      entity: 'group:33333',
      category: 'members',
      source: 'online',
      completeness: 'complete',
      value: roster,
      at: 250,
    });
    await metrics.record('friend:10001', {
      commonGroups: Array.from({ length: 10 }, (_, i) => ({
        groupCode: String(50000 + i),
        name: `群_${i}`,
      })),
    });
    await metrics.flush();
    await h.link('u_toggle', '10001');

    // 关闭历史记录并验证重启持久化
    expect(await h.setRecordingEnabled(false)).toBe(false);
    const root = h.root;
    await metrics.dispose();
    await h.dispose();
    opened.pop();

    const reopened = await open(undefined, root);
    expect(await reopened.isRecordingEnabled()).toBe(false);

    // 关闭录制后新观察不追加 versions
    const beforeVersions = (await reopened.status()).versions;
    await reopened.observe({
      entity: 'friend:u_toggle',
      category: 'profile',
      source: 'local',
      value: { nick: '第三版' },
      at: 300,
    });
    expect((await reopened.status()).versions).toBe(beforeVersions);

    // 但最新态、既有历史、完整群名册、投影与成员反查均正常
    expect(
      (await reopened.latest({ entity: 'friend:10001', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: '第三版', gender: 1 });
    expect(
      (
        await reopened.latest({
          entity: 'friend:u_out_of_order',
          category: 'profile',
          source: 'local',
        })
      )?.value,
    ).toEqual({ nick: '较新值' });
    expect((await reopened.list('friend:u_toggle', 'profile')).rows).toHaveLength(2);
    expect(await reopened.latestGroupRoster('33333')).toEqual(roster);
    expect(await reopened.groupMembersByIdentity('33333', ['10001'], true)).toEqual(roster);

    // 先验证 compact 模式整理后仍能查到全部曾用名
    expect(await reopened.searchFormerNames({ keyword: '第一版' })).toHaveLength(1);
    await reopened.reclaimSpace('compact', { minFreeBytes: 0 });
    expect(await reopened.searchFormerNames({ keyword: '第一版' })).toHaveLength(1);

    // 执行 pruneHistory 回收历史 versions，仍完整保留最新态、别名、群名册、成员反查（含 lastSpeakTime/lastSentTime）与大投影
    const pruned = await reopened.reclaimSpace('pruneHistory', { minFreeBytes: 0 });
    expect(pruned.versions).toBe(0);
    expect(
      (await reopened.latest({ entity: 'friend:10001', category: 'profile', source: 'local' }))
        ?.value,
    ).toEqual({ nick: '第三版', gender: 1 });
    expect(
      (
        await reopened.latest({
          entity: 'friend:u_out_of_order',
          category: 'profile',
          source: 'local',
        })
      )?.value,
    ).toEqual({ nick: '较新值' });
    expect(await reopened.latestGroupRoster('33333')).toEqual(roster);
    expect(await reopened.memberGroups()).toEqual(['33333']);
    expect(await reopened.groupMembersByIdentity('33333', ['u_toggle'], false)).toEqual(roster);
    expect((await reopened.projections())['friend:10001']?.commonGroups?.value).toHaveLength(10);
  });

  it('并发读者占用 WAL 检查点时 reclaimSpace 安全中止不丢 WAL 帧，V1 兜底模式尊重 completeness 与 latest_cache', async () => {
    const h = await open();
    await h.observe({
      entity: 'friend:u_wal',
      category: 'profile',
      source: 'local',
      value: { nick: 'WAL前值' },
      at: 100,
    });
    const dbPath = join(h.root, 'history.v2.sqlite');
    const reader = new DatabaseSync(dbPath);
    reader.exec('BEGIN DEFERRED');
    reader.prepare('SELECT COUNT(*) FROM versions').get();
    // 在 reader 持有旧快照期间再写入一帧未 checkpoint 的 WAL 数据
    await h.observe({
      entity: 'friend:u_wal',
      category: 'profile',
      source: 'local',
      value: { nick: 'WAL新值' },
      at: 200,
    });
    try {
      await expect(h.reclaimSpace('compact', { minFreeBytes: 0 })).rejects.toThrow('并发读取占用');
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
    }
    // 中止后 WAL 新值完好无损，释放读锁后可正常整理
    expect(
      (await h.latest({ entity: 'friend:u_wal', category: 'profile', source: 'local' }))?.value,
    ).toEqual({ nick: 'WAL新值' });
    await h.reclaimSpace('compact', { minFreeBytes: 0 });
    expect(
      (await h.latest({ entity: 'friend:u_wal', category: 'profile', source: 'local' }))?.value,
    ).toEqual({ nick: 'WAL新值' });

    // 验证 V1 兜底模式尊重 completeness 与 latest_cache
    const v1Root = await mkdtemp(join(tmpdir(), 'weq-v1-fallback-lc-'));
    roots.push(v1Root);
    const v1Db = new DatabaseSync(join(v1Root, 'history.sqlite'));
    v1Db.exec(`
      CREATE TABLE content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL);
      CREATE TABLE aliases(alias TEXT PRIMARY KEY, entity TEXT NOT NULL);
      CREATE TABLE versions(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, category TEXT NOT NULL,
        source TEXT NOT NULL, scope TEXT NOT NULL, completeness TEXT NOT NULL, hash TEXT NOT NULL REFERENCES content(hash),
        first_at REAL NOT NULL, last_at REAL NOT NULL, effective_hash TEXT REFERENCES content(hash));
      CREATE TABLE projections(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE latest_cache(entity TEXT NOT NULL, category TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
        completeness TEXT NOT NULL, updated_at REAL NOT NULL, codec INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY(entity,category,source,scope)) WITHOUT ROWID;
    `);
    v1Db
      .prepare('INSERT INTO latest_cache VALUES(?,?,?,?,?,?,?,?)')
      .run(
        'friend:u_lc',
        'onlinePerson',
        'online',
        '',
        'partial',
        500,
        0,
        Buffer.from(JSON.stringify({ nickname: 'V1最新缓存' })),
      );
    v1Db.close();

    const fallback = await open({ freeBytesOverride: 512 }, v1Root);
    expect(
      (
        await fallback.latest({
          entity: 'friend:u_lc',
          category: 'onlinePerson',
          source: 'online',
          completeness: 'partial',
        })
      )?.value,
    ).toEqual({ nickname: 'V1最新缓存' });
    expect(
      await fallback.latest({
        entity: 'friend:u_lc',
        category: 'onlinePerson',
        source: 'online',
        completeness: 'complete',
      }),
    ).toBeNull();
  });

  it('latest_cache 与 group_roster_snapshot 严格遵守容量上限，优先淘汰旧分页并保护完整群名册', async () => {
    const h = await open({ maxLatestCacheEntries: 16, maxRosterSnapshots: 4 });
    await h.observe({
      entity: 'group:10001',
      category: 'members',
      source: 'online',
      completeness: 'complete',
      value: [{ uid: 'u_keep', uin: '10001', card: '保留' }],
      at: 100,
      latestOnly: true,
    });
    for (let i = 0; i < 25; i++) {
      await h.observe({
        entity: `friend:u_${i}`,
        category: 'listUserGroups',
        source: 'local',
        scope: `page-${i}`,
        completeness: 'page',
        value: [{ i }],
        at: 200 + i,
        latestOnly: true,
      });
    }
    expect((await h.status()).latestCacheEntries).toBeLessThanOrEqual(16);
    // 完整群名册未被分页挤掉
    expect(await h.latestGroupRoster('10001')).toEqual([
      { uid: 'u_keep', uin: '10001', card: '保留' },
    ]);
  });
});

describe('曾用名检索、退群成员、最后在群记录、进退群与管理变动及时间语义', () => {
  it('精准区分未采集、观察区间与实证时间，支持曾用名/旧名片搜索与进退群/管理变动查询', async () => {
    const h = await open();

    // 未采集群显式返回 uncollected
    expect(await h.departedMembers('99999')).toMatchObject({
      collectionState: 'uncollected',
      members: [],
    });
    expect(await h.lastInGroupRecord('99999', 'u_none')).toEqual({
      collectionState: 'uncollected',
      status: 'uncollected',
    });
    expect(await h.groupMembershipChanges('99999')).toMatchObject({
      collectionState: 'uncollected',
      events: [],
    });

    // 好友曾用名与字段实证时间
    await h.observe({
      entity: 'friend:u_alice',
      category: 'profile',
      source: 'local',
      value: { nick: '星河旧名', signature: '旧签名', signatureTime: 1700001000 },
      at: 1000,
    });
    await h.observe({
      entity: 'friend:u_alice',
      category: 'profile',
      source: 'local',
      value: { nick: '星河新名', signature: '新签名', signatureTime: 1700002000 },
      at: 2000,
    });

    // 字段历史区分 observed_window vs last_observed vs evidenced
    await h.fieldSummary('friend:u_alice');
    const nickVers = await h.fieldVersions('friend:u_alice', 'nick');
    expect(nickVers.rows[0]).toMatchObject({
      value: '星河新名',
      previous_last_at: 1000,
      evidenced_at: null,
      time_kind: 'observed_window',
    });
    expect(nickVers.rows[1]).toMatchObject({
      value: '星河旧名',
      previous_last_at: null,
      evidenced_at: null,
      time_kind: 'last_observed',
    });
    const sigTimeVers = await h.fieldVersions('friend:u_alice', 'signatureTime');
    expect(sigTimeVers.rows[0]).toMatchObject({
      value: 1700002000,
      evidenced_at: 1700002000 * 1000,
      time_kind: 'evidenced',
    });

    // 首次完整名册建基线（不伪造全员入群事件）
    await h.observe({
      entity: 'group:66666',
      category: 'members',
      source: 'online',
      completeness: 'complete',
      value: [
        {
          uid: 'u_owner',
          uin: '10001',
          nick: '群主',
          card: '大当家',
          privilege: 1,
          adminFlag: 1,
          joinTime: 1600000000,
        },
        {
          uid: 'u_alice',
          uin: '10002',
          nick: '星河新名',
          card: '旧群名片',
          privilege: 0,
          adminFlag: 0,
          joinTime: 1650000000,
        },
        {
          uid: 'u_bob',
          uin: '10003',
          nick: '乙同学',
          card: '即将退群',
          privilege: 2,
          adminFlag: 1,
          joinTime: 1660000000,
        },
      ],
      at: 5000,
    });
    expect((await h.groupMembershipChanges('66666')).events).toEqual([]);

    // 分页只看到 1 人，绝不误标退群
    await h.observe({
      entity: 'group:66666',
      category: 'listMembersInGroup',
      source: 'local',
      scope: 'page-0',
      completeness: 'page',
      value: [{ uid: 'u_owner', uin: '10001', nick: '群主', card: '大当家' }],
      at: 6000,
    });
    expect((await h.departedMembers('66666')).members).toEqual([]);

    // 第二份完整名册：u_bob 退群、u_alice 升管理员并改群名片、u_charlie 新入群（带实证 joinTime）
    await h.observe({
      entity: 'group:66666',
      category: 'members',
      source: 'online',
      completeness: 'complete',
      value: [
        {
          uid: 'u_owner',
          uin: '10001',
          nick: '群主',
          card: '大当家',
          privilege: 1,
          adminFlag: 1,
          joinTime: 1600000000,
        },
        {
          uid: 'u_alice',
          uin: '10002',
          nick: '星河新名',
          card: '新群名片',
          privilege: 2,
          adminFlag: 1,
          joinTime: 1650000000,
        },
        {
          uid: 'u_charlie',
          uin: '10004',
          nick: '新人',
          card: '报到',
          privilege: 0,
          adminFlag: 0,
          joinTime: 1700009000,
        },
      ],
      at: 10000,
    });

    const departed = await h.departedMembers('66666');
    expect(departed.collectionState).toBe('collected');
    expect(departed.members).toHaveLength(1);
    expect(departed.members[0]).toMatchObject({
      uid: 'u_bob',
      uin: '10003',
      card: '即将退群',
      lastInGroupAt: 5000,
      departedObservedAt: 10000,
      evidencedJoinAt: 1660000000 * 1000,
      timeKind: 'observed_window',
    });

    const lastRecord = await h.lastInGroupRecord('66666', '10003');
    expect(lastRecord).toMatchObject({
      status: 'left',
      uid: 'u_bob',
      card: '即将退群',
      lastInGroupAt: 5000,
      departedObservedAt: 10000,
    });

    const changes = await h.groupMembershipChanges('66666');
    const byType = new Map(changes.events.map((e) => [e.eventType, e]));
    expect(byType.get('leave')).toMatchObject({
      uid: 'u_bob',
      previousObservedAt: 5000,
      observedAt: 10000,
      evidencedAt: null,
      timeKind: 'observed_window',
    });
    expect(byType.get('admin_grant')).toMatchObject({
      uid: 'u_alice',
      oldRole: 0,
      newRole: 2,
      previousObservedAt: 5000,
      observedAt: 10000,
      timeKind: 'observed_window',
    });
    expect(byType.get('join')).toMatchObject({
      uid: 'u_charlie',
      evidencedAt: 1700009000 * 1000,
      timeKind: 'evidenced',
    });

    // 搜索曾用名与旧群名片
    const oldNickMatches = await h.searchFormerNames({ keyword: '星河旧' });
    expect(oldNickMatches).toEqual([
      expect.objectContaining({
        entity: 'friend:u_alice',
        kind: 'nick',
        value: '星河旧名',
        isCurrent: false,
      }),
    ]);
    const oldCardMatches = await h.searchFormerNames({
      keyword: '旧群名片',
      entity: 'group:66666',
      kind: 'card',
    });
    expect(oldCardMatches).toEqual([
      expect.objectContaining({
        entity: 'group:66666',
        memberUid: 'u_alice',
        kind: 'card',
        value: '旧群名片',
        isCurrent: false,
      }),
    ]);
  });

  it('补齐个人/群/机器人新字段历史投影且不破坏既有投影契约', () => {
    expect(
      projectContactHistoryFields('profile', {
        signatureTime: 1700000500,
        extInfo: {
          constellation: 5,
          hometownProvince: '四川',
          hometownCity: '成都',
          education: 4,
          maritalStatus: 1,
          isEnterprise: true,
        },
      }),
    ).toEqual([
      ['signatureTime', 1700000500],
      ['hometown', { hometownProvince: '四川', hometownCity: '成都' }],
      ['constellation', 5],
      ['education', 4],
      ['maritalStatus', 1],
      ['enterprise', { isEnterprise: true }],
    ]);
    expect(
      projectContactHistoryFields('qzoneSpaceProfile', { name: '空间名', description: '空间简介' }),
    ).toEqual([['qzoneSpace', { name: '空间名', description: '空间简介' }]]);
    expect(
      projectContactHistoryFields('getGroupDetail', {
        ownerUid: 'u_owner',
        pinnedAnnounce: '群公告内容',
      }),
    ).toEqual([
      ['ownerUid', 'u_owner'],
      ['announcement', '群公告内容'],
    ]);
    expect(
      projectContactHistoryFields('messagePolicy', { policy: 'receive', rawPolicy: 1 }),
    ).toEqual([['messagePolicy', 'receive']]);
    expect(
      projectContactHistoryFields('member', { uid: 'u_p', joinMethod: 'invite' }, 'u_p', '123'),
    ).toEqual([['joinMethod', 'invite']]);
  });
});

describe('CONTACT_HISTORY_CAPTURE 覆盖扩展与群成员入群方式缓存复用', () => {
  it('getMemberPreview、getMembersByUins 与 nicksByUins 均纳入留存，预览失败不覆写，不误标离群', async () => {
    const h = await open();
    let offline = false;
    const services = {
      groupInfo: {
        async getMemberPreview(_code: string, _online?: boolean) {
          if (offline) throw new Error('offline');
          return {
            source: 'local',
            members: [
              { uid: 'u_p1', uin: 10001n, card: '预览甲', nick: '甲' },
              { uid: 'u_p2', uin: 10002n, card: '预览乙', nick: '乙' },
            ],
          };
        },
        async getMembersByUins(_code: bigint, _uins: bigint[]) {
          if (offline) throw new Error('offline');
          return [{ groupCode: 55555n, uid: 'u_p1', uin: 10001n, card: '批量甲' }];
        },
      },
      profile: {
        async nicksByUins(_uins: bigint[]) {
          return { '10001': '昵称甲' };
        },
      },
    };
    const stop = installContactHistoryCapture(services, h, '99999', () => true);
    try {
      await services.groupInfo.getMemberPreview('55555', false);
      await services.groupInfo.getMembersByUins(55555n, [10001n]);
      await services.profile.nicksByUins([10001n]);

      // getMemberPreview 为 latestOnly，不新增 versions 且离线可回退
      expect((await h.list('group:55555', 'getMemberPreview')).rows).toHaveLength(0);
      expect((await h.list('group:55555', 'getMembersByUins')).rows).toHaveLength(0);
      expect((await h.list('group:55555', 'member')).rows).toHaveLength(1);
      expect(
        (await h.latest({ entity: 'friend:10001', category: 'nickname', source: 'local' }))?.value,
      ).toEqual({ uin: '10001', nick: '昵称甲' });

      offline = true;
      expect(await services.groupInfo.getMemberPreview('55555', false)).toMatchObject({
        source: 'local',
        members: [
          expect.objectContaining({ uid: 'u_p1', card: '预览甲' }),
          expect.objectContaining({ uid: 'u_p2', card: '预览乙' }),
        ],
      });
    } finally {
      stop();
    }
  });

  it('GroupInfoService.joinMethod 持久化最新态至 contactHistory，冷启动可直接复用减少二次跳动', async () => {
    const h = await open();
    const browseRows = vi.fn(async () => [
      {
        rowId: '1',
        time: 1700001234n,
        decode: () => ({
          targetGroupCode: '12345',
          msgId: 1n,
          msgSeq: 1n,
          elements: [
            {
              kind: 'grayTipXml',
              grayTipXmlContent:
                '<gtip><qq uid="u_inviter"/><nor txt="邀请"/><qq uin="u_invited"/><nor txt="加入了群聊"/></gtip>',
            },
          ],
        }),
      },
    ]);
    const approvedJoinTime = vi.fn(async () => undefined);
    const session = {
      groupMsgs: { browseRows },
      groupMembers: { getMembersByUids: async () => [], getMembersByUins: async () => [] },
      groupNotifies: { approvedJoinTime },
    } as unknown as AccountSession;
    const member = {
      groupCode: 12345n,
      uid: 'u_invited',
      uin: 10008n,
      card: '',
      nick: '受邀成员',
      joinTime: 1700001234,
      lastSpeakTime: 0,
      muteUntil: 0,
      adminFlag: 0,
      memberFlag: 0,
      customTitle: '',
      memberLevel: 1,
    };

    const service1 = new GroupInfoService(session);
    service1.setContactHistory(h);
    expect(await service1.joinMethod(member)).toBe('invite');
    expect(browseRows).toHaveBeenCalledTimes(1);
    await h.flush();

    // 模拟冷启动重建 GroupInfoService（无内存缓存）：cachedJoinMethod 直接从 history 命中，不扫消息表
    const service2 = new GroupInfoService(session);
    service2.setContactHistory(h);
    expect(await service2.cachedJoinMethod(member)).toBe('invite');
    expect(await service2.joinMethod(member)).toBe('invite');
    expect(browseRows).toHaveBeenCalledTimes(1);
  });

  it('V1→V2 分片迁移期间不阻塞超过 32 次前台联系人/群成员读取，且可读取 V1 兜底并在退出时快速安全暂缓', async () => {
    const root = await mkdtemp(join(tmpdir(), 'weq-contact-v1-nonblock-'));
    roots.push(root);
    const v1Path = join(root, 'history.sqlite');
    {
      const v1 = new DatabaseSync(v1Path);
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
      const putC = v1.prepare('INSERT OR IGNORE INTO content VALUES(?,?,?)');
      const putV = v1.prepare(
        'INSERT INTO versions(entity,category,source,scope,completeness,hash,first_at,last_at,effective_hash) VALUES(?,?,?,?,?,?,?,?,?)',
      );
      const putBlob = (node: unknown): string => {
        const text = JSON.stringify(node);
        const hash = createHash('sha256').update(text).digest('hex');
        const raw = Buffer.from(text, 'utf8');
        const zipped = brotliCompressSync(raw, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
        });
        putC.run(
          hash,
          zipped.length < raw.length ? 1 : 0,
          zipped.length < raw.length ? zipped : raw,
        );
        return hash;
      };
      const elemHashes = Array.from({ length: 40 }, (_, i) =>
        putBlob({
          o: {
            uid: { v: `u_m_${i}` },
            uin: { v: String(20000 + i) },
            nick: { v: `成员_${i}` },
            lastSpeakTime: { v: 1700000000 + i },
          },
        }),
      );
      v1.exec('BEGIN IMMEDIATE');
      for (let round = 0; round < 650; round++) {
        const h = putBlob({ a: elemHashes });
        putV.run(
          'group:77777',
          'members',
          'online',
          '',
          'complete',
          h,
          1000 + round,
          1000 + round,
          h,
        );
      }
      v1.prepare('INSERT INTO projections VALUES(?,?)').run(
        'friend:10001',
        JSON.stringify({ level: { state: 'ready', attemptedAt: 1, updatedAt: 1, value: 42 } }),
      );
      v1.exec('COMMIT');
      v1.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      v1.close();
    }

    const events: string[] = [];
    const h = new ContactHistoryService(root, {
      minFreeBytesForCompaction: 0,
      onStorageOptimization: ({ event }) => events.push(event.type),
    });
    opened.push(h);

    const services = {
      profile: {
        listBuddies: async () => [{ uid: 'u_1', uin: 10001n, qid: '', categoryId: 0 }],
      },
      groupInfo: {
        listMembersInGroup: async () => [
          { groupCode: 77777n, uid: 'u_m_0', uin: 20000n, nick: '成员_0', card: '' },
        ],
      },
    };
    const stop = installContactHistoryCapture(services, h, '99999', () => true);
    try {
      // 连续发起 40 次前台只读查询（超过 32 并发槽），迁移期间不得背压卡死
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          i % 2 === 0 ? services.profile.listBuddies() : services.groupInfo.listMembersInGroup(),
        ),
      );
      expect(results).toHaveLength(40);
      // 迁移尚未完成时也能直接从 V1 兜底读到指标投影与群名册
      expect((await h.projections(false))['friend:10001']?.level?.value).toBe(42);
      expect(Array.isArray(await h.latestGroupRoster('77777'))).toBe(true);
    } finally {
      stop();
    }

    // 等待迁移完成后，V2 完整可读且旧库清理（650 条历史版本全部无损迁入，允许并发留存少量新观察）
    await h.migration;
    expect((await h.status()).schemaVersion).toBe(2);
    expect((await h.status()).versions).toBeGreaterThanOrEqual(650);
    expect(events).toContain('start');
    expect(events.at(-1)).toBe('complete');

    // 再构造一个需要多片迁移的 V1 库，测试迁移中途 dispose 快速安全暂缓而不损坏 V1 原件
    const abortRoot = await mkdtemp(join(tmpdir(), 'weq-contact-v1-abort-'));
    roots.push(abortRoot);
    const abortV1Path = join(abortRoot, 'history.sqlite');
    {
      const v1 = new DatabaseSync(abortV1Path);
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
      const payload = JSON.stringify({ v: { nick: '保留原值' } });
      const hash = createHash('sha256').update(payload).digest('hex');
      v1.prepare('INSERT INTO content VALUES(?, 0, ?)').run(hash, Buffer.from(payload, 'utf8'));
      const putV = v1.prepare(
        'INSERT INTO versions(entity,category,source,scope,completeness,hash,first_at,last_at,effective_hash) VALUES(?,?,?,?,?,?,?,?,?)',
      );
      v1.exec('BEGIN IMMEDIATE');
      for (let i = 0; i < 1200; i++) {
        putV.run(`friend:u_${i}`, 'profile', 'local', '', 'partial', hash, 100 + i, 100 + i, hash);
      }
      v1.exec('COMMIT');
      v1.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      v1.close();
    }
    const hAbort = new ContactHistoryService(abortRoot, { minFreeBytesForCompaction: 0 });
    await hAbort.dispose();
    // 重新打开仍可正常读到完整数据并迁到 V2
    const hResume = await open({ minFreeBytesForCompaction: 0 }, abortRoot);
    expect((await hResume.status()).schemaVersion).toBe(2);
    expect((await hResume.status()).versions).toBe(1200);
  });

  it('已迁 V2 存在未 checkpoint 的 WAL 且缺失 -shm 时可自动恢复启动并保留 WAL 帧', async () => {
    const h = await open();
    await h.observe({
      entity: 'friend:u_wal_rec',
      category: 'profile',
      source: 'local',
      value: { nick: '已落盘' },
      at: 100,
    });
    const root = h.root;
    const dbPath = join(root, 'history.v2.sqlite');
    await h.dispose();
    opened.pop();

    // 模拟异常掉电：在持有读快照下写入 WAL 帧，将未 checkpoint 的主文件与 -wal 一起快照到新目录（无 -shm）
    const recoveredRoot = await mkdtemp(join(tmpdir(), 'weq-contact-wal-recover-'));
    roots.push(recoveredRoot);
    const writer = new DatabaseSync(dbPath);
    const reader = new DatabaseSync(dbPath);
    try {
      reader.exec('BEGIN DEFERRED');
      reader.prepare('SELECT COUNT(*) FROM versions').get();
      writer
        .prepare(
          "INSERT INTO aliases(alias, entity) VALUES('friend:wal_recovery_alias', 'friend:u_wal_rec')",
        )
        .run();
      await writeFile(join(recoveredRoot, 'history.v2.sqlite'), await readFile(dbPath));
      const walBytes = await readFile(`${dbPath}-wal`);
      expect(walBytes.length).toBeGreaterThan(0);
      await writeFile(join(recoveredRoot, 'history.v2.sqlite-wal'), walBytes);
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
      writer.close();
    }

    const recovered = await open(undefined, recoveredRoot);
    expect((await recovered.status()).schemaVersion).toBe(2);
    expect(
      (
        await recovered.latest({
          entity: 'friend:wal_recovery_alias',
          category: 'profile',
          source: 'local',
        })
      )?.value,
    ).toEqual({ nick: '已落盘' });
  });
});
