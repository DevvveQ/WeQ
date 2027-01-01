import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { ElementType, FaceSubType, PicSubType, PicType, ProtoMsg, encodeElement } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import type { Platform } from '@weq/platform';
import { readZipEntries } from '../src/common/zip';
import { MemeMuseumService, type MemeMuseumSessionLike } from '../src/account/meme_museum';

const bodyCodec = new ProtoMsg(MsgBody);
const roots: string[] = [];

afterEach(() => {
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function encodeBody(elements: ReturnType<typeof encodeElement>[]): Uint8Array {
  return bodyCodec.encode({ elements });
}

function picEl(opts: {
  md5: string;
  fileName?: string;
  subType?: number;
  imgType?: number;
  summary?: string[];
  width?: number;
  height?: number;
}) {
  return encodeElement({
    kind: 'pic',
    elementType: ElementType.PIC,
    subType: opts.subType ?? PicSubType.NORMAL,
    fileName: opts.fileName ?? `${opts.md5}.jpg`,
    fileSize: 8192,
    imgWidth: opts.width ?? 320,
    imgHeight: opts.height ?? 240,
    imgType: opts.imgType ?? PicType.NORMAL,
    isOriginal: false,
    md5: opts.md5.toUpperCase(),
    md5Bytes: hexToBytes(opts.md5),
    fileToken: `tok_${opts.md5.slice(0, 8)}`,
    uploadTime: 1710000000,
    uploadTimestamp: 1710000000,
    fileTTL: 86400,
    originalUrl: '',
    summary: opts.summary ?? [],
  });
}

function mfaceEl(packId: number, hashHex: string, desc: string) {
  return encodeElement({
    kind: 'mface',
    elementType: ElementType.MFACE,
    emojiPackId: packId,
    encryptKey: '0123456789abcdef',
    emojiDesc: desc,
    mfaceType: 1,
    mfaceSubType: false,
    marketEmoticonId: hexToBytes(hashHex),
    mediaType: 1,
    renderFlag: false,
    previewWidth: 200,
    previewHeight: 200,
    isAnimated: true,
  });
}

function faceEl(faceId: number, faceText: string, subType: number, aniStickerId?: string) {
  return encodeElement({
    kind: 'face',
    elementType: ElementType.FACE,
    subType,
    faceId,
    faceText,
    ...(aniStickerId ? { AniStickerId: aniStickerId } : {}),
  });
}

function textEl(text: string) {
  return encodeElement({
    kind: 'text',
    elementType: ElementType.TEXT,
    textContent: text,
  });
}

function createTestEnv() {
  const root = mkdtempSync(join(tmpdir(), 'weq-meme-museum-'));
  roots.push(root);
  const ntMsgDbPath = join(root, 'nt_msg.db');
  const cacheRoot = join(root, 'cache');
  const picRoot = join(root, 'nt_data', 'Pic');
  const recvRoot = join(root, 'nt_data', 'Emoji', 'emoji-recv');
  mkdirSync(picRoot, { recursive: true });
  mkdirSync(recvRoot, { recursive: true });

  const sql = fixtureDb(ntMsgDbPath);
  sql.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40800" BLOB
    );
    CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table ("40050", "40013");

    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40030" INTEGER,
      "40033" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40800" BLOB
    );
    CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table ("40050", "40013");
  `);

  const insertGroup = sql.prepare(`
    INSERT INTO group_msg_table ("40001","40003","40011","40012","40013","40020","40027","40033","40050","40058","40800")
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertC2c = sql.prepare(`
    INSERT INTO c2c_msg_table ("40001","40003","40011","40012","40013","40020","40021","40030","40033","40050","40058","40800")
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  const nt = createSqliteStub();
  const groupMsgs = new GroupMsgDb(nt, { dbPath: ntMsgDbPath });
  const c2cMsgs = new C2cMsgDb(nt, { dbPath: ntMsgDbPath });

  const session: MemeMuseumSessionLike = {
    context: { uin: '10001' },
    msgDbPath: ntMsgDbPath,
    selfUid: 'u_self',
    groupMsgs,
    c2cMsgs,
    groupDetail: {
      listAll: async () =>
        [
          { groupCode: 9001n, groupName: '摸鱼研究院', remarkName: '' },
          { groupCode: 9002n, groupName: '深夜吐槽群', remarkName: '' },
          { groupCode: 9003n, groupName: '表情包发源地', remarkName: '' },
        ] as never,
    },
    profileInfo: {
      listProfiles: async () =>
        [
          { uid: 'u_alice', uin: 20001n, nick: '爱丽丝', remark: '' },
          { uid: 'u_bob', uin: 20002n, nick: '鲍勃', remark: '二传大师' },
          { uid: 'u_carol', uin: 20003n, nick: '卡罗尔', remark: '' },
          { uid: 'u_dave', uin: 20004n, nick: '戴夫', remark: '' },
        ] as never,
    },
  };

  const platform = {
    picDir: () => picRoot,
    emojiRecvDir: () => recvRoot,
    personalEmojiDir: () => join(root, 'nt_data', 'Emoji', 'personal_emoji'),
  } as unknown as Platform;

  return {
    root,
    sql,
    ntMsgDbPath,
    cacheRoot,
    picRoot,
    recvRoot,
    insertGroup,
    insertC2c,
    session,
    platform,
  };
}

describe('MemeMuseumService — 收录规则、考古扩散链、断点续扫、双榜与导出', () => {
  it('精准区分显式表情、复用≥2普通梗图、过滤单次生活照/普通小黄脸/闪照/同步占位行', async () => {
    const env = createTestEnv();

    const md5Custom = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const md5Hot = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const md5ReusedMeme = 'cccccccccccccccccccccccccccccccc';
    const md5SinglePhoto = 'dddddddddddddddddddddddddddddddd';
    const md5DupSameMsg = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const md5Upgraded = 'ffffffffffffffffffffffffffffffff';
    const md5Flash = '11111111111111111111111111111111';
    const mfaceHash = '22222222222222222222222222222222';

    // 故意把 40058 设为错误值 999999，验证时间严格取自 40050
    // 1. 群同步占位空壳行 (40011=1, 40012=1, 40800=NULL) & 脏分区 40027='0'
    env.insertGroup.run(1, 1, 1, 1, 0, '', '9001', 0, 1710000000, 999999, null);
    env.insertGroup.run(
      2,
      2,
      2,
      0,
      0,
      'u_alice',
      '0',
      20001,
      1710000001,
      999999,
      encodeBody([picEl({ md5: md5Custom, subType: PicSubType.CUSTOM })]),
    );

    // 2. 显式自定义表情（仅出现 1 次也应收录）
    env.insertGroup.run(
      10,
      10,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710001000,
      999999,
      encodeBody([picEl({ md5: md5Custom, subType: PicSubType.CUSTOM, summary: ['[猫猫震惊]'] })]),
    );

    // 3. 热图（显式表情，1 次收录）
    env.insertGroup.run(
      11,
      11,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710001100,
      999999,
      encodeBody([picEl({ md5: md5Hot, subType: PicSubType.HOT, summary: ['[热图]'] })]),
    );

    // 4. 商城表情（mface，1 次收录）
    env.insertGroup.run(
      12,
      12,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710001200,
      999999,
      encodeBody([mfaceEl(23456, mfaceHash, '[滑稽保命]')]),
    );

    // 5. 超级表情（收录） vs 普通小黄脸（不收录）
    env.insertGroup.run(
      13,
      13,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710001300,
      999999,
      encodeBody([
        faceEl(358, '[烟花]', FaceSubType.SUPER_EMOJI, 'ani_358'),
        faceEl(14, '[微笑]', FaceSubType.QQ_BUILTIN_OLD),
        textEl('纯文字'),
      ]),
    );

    // 6. 普通生活照（仅出现 1 次 -> 必须滤除）
    env.insertGroup.run(
      14,
      14,
      2,
      0,
      0,
      'u_carol',
      '9001',
      20003,
      1710001400,
      999999,
      encodeBody([picEl({ md5: md5SinglePhoto, subType: PicSubType.NORMAL })]),
    );

    // 7. 同一条消息里贴了两次同一张普通图 -> 跨消息次数仍为 1 -> 必须滤除
    env.insertGroup.run(
      15,
      15,
      2,
      0,
      0,
      'u_carol',
      '9001',
      20003,
      1710001500,
      999999,
      encodeBody([
        picEl({ md5: md5DupSameMsg, subType: PicSubType.NORMAL }),
        picEl({ md5: md5DupSameMsg, subType: PicSubType.NORMAL }),
      ]),
    );

    // 8. 闪照（40011=2, 40012=8192 -> isFlash=true -> 必须滤除）
    env.insertGroup.run(
      16,
      16,
      2,
      8192,
      0,
      'u_carol',
      '9001',
      20003,
      1710001600,
      999999,
      encodeBody([picEl({ md5: md5Flash, subType: PicSubType.CUSTOM })]),
    );

    // 9. 普通图片跨 3 条消息、跨 2 个群 + 1 个私聊复用 -> 晋升为复用梗图并建立扩散链！
    //    首发：Alice 在群 9001 @ 1710002000
    env.insertGroup.run(
      20,
      20,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710002000,
      999999,
      encodeBody([picEl({ md5: md5ReusedMeme, subType: PicSubType.NORMAL })]),
    );
    //    二传：Bob 搬运到群 9002 @ 1710003000
    env.insertGroup.run(
      21,
      21,
      2,
      0,
      0,
      'u_bob',
      '9002',
      20002,
      1710003000,
      999999,
      encodeBody([picEl({ md5: md5ReusedMeme, subType: PicSubType.NORMAL })]),
    );
    //    群 9002 内 Carol 再次复用 @ 1710003500
    env.insertGroup.run(
      22,
      22,
      2,
      0,
      0,
      'u_carol',
      '9002',
      20003,
      1710003500,
      999999,
      encodeBody([picEl({ md5: md5ReusedMeme, subType: PicSubType.NORMAL })]),
    );
    //    Bob 又转发到私聊 u_dave @ 1710004000
    env.insertC2c.run(
      100,
      1,
      2,
      0,
      0,
      'u_bob',
      'u_dave',
      20004,
      20002,
      1710004000,
      999999,
      encodeBody([picEl({ md5: md5ReusedMeme, subType: PicSubType.NORMAL })]),
    );

    // 10. 同一 MD5 先以普通图在 9003 首发，后被 Bob 存成自定义表情转发到 9001
    env.insertGroup.run(
      30,
      30,
      2,
      0,
      0,
      'u_alice',
      '9003',
      20001,
      1710000500,
      999999,
      encodeBody([picEl({ md5: md5Upgraded, subType: PicSubType.NORMAL })]),
    );
    env.insertGroup.run(
      31,
      31,
      2,
      0,
      0,
      'u_bob',
      '9001',
      20002,
      1710005000,
      999999,
      encodeBody([picEl({ md5: md5Upgraded, subType: PicSubType.CUSTOM })]),
    );

    const service = new MemeMuseumService(env.session, {
      cacheRoot: env.cacheRoot,
      configId: 'cfg-1',
      platform: env.platform,
    });
    try {
      service.startScan('resume');
      const finalProgress = await service.waitForScan();
      expect(finalProgress.complete).toBe(true);
      expect(finalProgress.phase).toBe('completed');
      expect(finalProgress.stats.qualifiedCount).toBe(6); // custom, hot, mface, superface, reusedMeme, upgraded
      expect(finalProgress.stats.filteredSinglePhotoCount).toBe(2); // singlePhoto + dupSameMsg
      expect(finalProgress.stats.reusedMemeCount).toBe(1); // md5ReusedMeme
      expect(finalProgress.stats.marketFaceCount).toBe(1);
      expect(finalProgress.stats.superEmojiCount).toBe(1);

      const all = await service.listItems({ filter: 'all', sort: 'hot' });
      const keys = all.items.map((it) => it.memeKey);
      expect(keys).toContain(`pic:${md5Custom}`);
      expect(keys).toContain(`pic:${md5Hot}`);
      expect(keys).toContain(`mface:23456:${mfaceHash}`);
      expect(keys).toContain('superface:358');
      expect(keys).toContain(`pic:${md5ReusedMeme}`);
      expect(keys).toContain(`pic:${md5Upgraded}`);
      expect(keys).not.toContain(`pic:${md5SinglePhoto}`);
      expect(keys).not.toContain(`pic:${md5DupSameMsg}`);
      expect(keys).not.toContain(`pic:${md5Flash}`);
      expect(keys.some((k) => k.startsWith('superface:14'))).toBe(false);

      // 最热门排序：md5ReusedMeme (4次) 应居首
      expect(all.items[0]!.memeKey).toBe(`pic:${md5ReusedMeme}`);
      expect(all.items[0]!.msgCount).toBe(4);
      expect(all.items[0]!.uniqueSenders).toBe(3);
      expect(all.items[0]!.spreadConvCount).toBe(3);
      expect(all.items[0]!.spreadGroupCount).toBe(2);
      expect(all.items[0]!.firstTime).toBe(1710002000); // 来自 40050，非 40058

      // 最早起源排序：md5Upgraded (1710000500) 应居首且已升级为 explicit
      const earliest = await service.listItems({ filter: 'all', sort: 'earliest' });
      expect(earliest.items[0]!.memeKey).toBe(`pic:${md5Upgraded}`);
      expect(earliest.items[0]!.firstTime).toBe(1710000500);
      expect(earliest.items[0]!.isExplicit).toBe(true);

      // 筛选：复用梗图 & 商城表情
      const reusedOnly = await service.listItems({ filter: 'reused' });
      expect(reusedOnly.items.map((it) => it.memeKey)).toEqual([`pic:${md5ReusedMeme}`]);
      const marketOnly = await service.listItems({ filter: 'market' });
      expect(marketOnly.items.map((it) => it.memeKey)).toEqual([`mface:23456:${mfaceHash}`]);

      // 详情与跨群扩散链校验
      const detail = await service.getItemDetail(`pic:${md5ReusedMeme}`);
      expect(detail).not.toBeNull();
      expect(detail!.spreadChain).toHaveLength(3);
      expect(detail!.spreadChain[0]).toMatchObject({
        convType: 'group',
        convId: '9001',
        convName: '摸鱼研究院',
        senderUid: 'u_alice',
        senderName: '爱丽丝',
        firstTime: 1710002000,
        msgId: '20',
        msgSeq: '20',
        isOrigin: true,
        useCount: 1,
      });
      expect(detail!.spreadChain[1]).toMatchObject({
        convType: 'group',
        convId: '9002',
        convName: '深夜吐槽群',
        senderUid: 'u_bob',
        senderName: '二传大师',
        firstTime: 1710003000,
        msgId: '21',
        msgSeq: '21',
        isOrigin: false,
        useCount: 2,
      });
      expect(detail!.spreadChain[2]).toMatchObject({
        convType: 'c2c',
        convId: 'u_dave',
        senderUid: 'u_bob',
        firstTime: 1710004000,
        msgId: '100',
        isOrigin: false,
        useCount: 1,
      });

      // 双榜校验
      const boards = await service.getLeaderboards(10);
      expect(boards.suppliers[0]).toMatchObject({
        senderUid: 'u_alice',
        senderName: '爱丽丝',
        originCount: 6,
      });
      expect(boards.suppliers[0]!.representativeMemes.length).toBeGreaterThan(0);

      expect(boards.porters[0]).toMatchObject({
        senderUid: 'u_bob',
        senderName: '二传大师',
        carryCount: 3, // 搬运 md5ReusedMeme 到 9002 + u_dave，以及搬运 md5Upgraded 到 9001
        reuseCount: 3,
      });
      expect(boards.porters[0]!.representativeMemes.length).toBeGreaterThan(0);
    } finally {
      service.dispose();
    }
  });

  it('支持断点暂停/重启续扫、增量更新新消息与重建索引（幂等零重复计数）', async () => {
    const env = createTestEnv();
    const sharedMd5 = 'abcdef0123456789abcdef0123456789';
    // 插入 25 条群消息（batchSize=16，至少分 2 批扫描）
    for (let i = 1; i <= 25; i++) {
      env.insertGroup.run(
        i,
        i,
        2,
        0,
        0,
        i === 1 ? 'u_alice' : 'u_bob',
        i <= 12 ? '9001' : '9002',
        i === 1 ? 20001 : 20002,
        1710010000 + i * 10,
        0,
        encodeBody([picEl({ md5: sharedMd5, subType: PicSubType.NORMAL })]),
      );
    }

    // 实例 1：只扫 1 批后模拟暂停/关闭
    const s1 = new MemeMuseumService(env.session, {
      cacheRoot: env.cacheRoot,
      configId: 'cfg-resume',
      batchSize: 16,
    });
    const step1 = await s1.scanOneBatch();
    expect(step1.done).toBe(false);
    expect(step1.progress.scannedBatches).toBe(1);
    expect(step1.progress.scannedMessages).toBe(16);
    s1.dispose();

    // 实例 2：重新打开同一缓存目录，断点续扫剩余批次
    const s2 = new MemeMuseumService(env.session, {
      cacheRoot: env.cacheRoot,
      configId: 'cfg-resume',
      batchSize: 16,
    });
    const beforeResume = s2.getStatus();
    expect(beforeResume.paused).toBe(true);
    expect(beforeResume.scannedMessages).toBe(16);

    s2.startScan('resume');
    const afterResume = await s2.waitForScan();
    expect(afterResume.complete).toBe(true);
    expect(afterResume.scannedMessages).toBe(25);
    let detail = await s2.getItemDetail(`pic:${sharedMd5}`);
    expect(detail?.item.msgCount).toBe(25);
    expect(detail?.item.spreadGroupCount).toBe(2);

    // 活库新增 1 条消息 -> 增量更新只扫新增行
    env.insertGroup.run(
      26,
      26,
      2,
      0,
      0,
      'u_carol',
      '9003',
      20003,
      1710020000,
      0,
      encodeBody([picEl({ md5: sharedMd5, subType: PicSubType.NORMAL })]),
    );
    s2.startScan('incremental');
    const afterInc = await s2.waitForScan();
    expect(afterInc.complete).toBe(true);
    expect(afterInc.scannedMessages).toBe(26);
    detail = await s2.getItemDetail(`pic:${sharedMd5}`);
    expect(detail?.item.msgCount).toBe(26);
    expect(detail?.item.spreadGroupCount).toBe(3);

    // 重建索引：从头扫完结果完全一致
    s2.startScan('rebuild');
    const afterRebuild = await s2.waitForScan();
    expect(afterRebuild.complete).toBe(true);
    expect(afterRebuild.scannedMessages).toBe(26);
    detail = await s2.getItemDetail(`pic:${sharedMd5}`);
    expect(detail?.item.msgCount).toBe(26);
    s2.dispose();
  });

  it('支持高清原图安全去重打包为 ZIP 与目录，并输出 museum-manifest.json', async () => {
    const env = createTestEnv();
    const md5A = '1234567890abcdef1234567890abcdef';
    const md5Missing = 'fedcba0987654321fedcba0987654321';
    // 2024-03 的本地文件（1710001000 = 2024-03-09 UTC）
    const oriDir = join(env.recvRoot, '2024-03', 'Ori');
    mkdirSync(oriDir, { recursive: true });
    // 写一个真实 PNG 魔数头，验证 sniffImageExt 与 ZIP 完整性
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ]);
    writeFileSync(join(oriDir, `${md5A}.jpg`), pngBytes);

    env.insertGroup.run(
      1,
      1,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710001000,
      0,
      encodeBody([
        picEl({
          md5: md5A,
          fileName: `${md5A}.jpg`,
          subType: PicSubType.CUSTOM,
          summary: ['../非法:路径*测试'],
        }),
      ]),
    );
    env.insertGroup.run(
      2,
      2,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710001200,
      0,
      encodeBody([picEl({ md5: md5Missing, subType: PicSubType.CUSTOM })]),
    );

    const service = new MemeMuseumService(env.session, {
      cacheRoot: env.cacheRoot,
      configId: 'cfg-export',
      platform: env.platform,
    });
    try {
      service.startScan('resume');
      await service.waitForScan();

      const zipDest = join(env.root, 'out', 'memes.zip');
      const zipRes = await service.exportPack({
        format: 'zip',
        topN: 10,
        destPath: zipDest,
      });
      expect(zipRes.saved).toBe(true);
      expect(zipRes.exportedCount).toBe(1);
      expect(zipRes.missingCount).toBe(1);

      const entries = readZipEntries(readFileSync(zipDest));
      const names = entries.map((e) => e.name);
      expect(names).toContain('museum-manifest.json');
      const imageEntry = entries.find((e) => e.name.endsWith('.png'));
      expect(imageEntry).toBeDefined();
      expect(imageEntry!.name).not.toContain('..');
      expect(imageEntry!.name).not.toContain(':');
      expect(imageEntry!.data.equals(pngBytes)).toBe(true);

      const dirDest = join(env.root, 'out', 'memes-dir');
      const dirRes = await service.exportPack({
        format: 'directory',
        memeKeys: [`pic:${md5A}`],
        destPath: dirDest,
      });
      expect(dirRes.saved).toBe(true);
      expect(dirRes.exportedCount).toBe(1);
      expect(dirRes.missingCount).toBe(0);

      // 覆盖已存在的 ZIP 目标不报 EEXIST
      const overwriteRes = await service.exportPack({
        format: 'zip',
        memeKeys: [`pic:${md5A}`],
        destPath: zipDest,
      });
      expect(overwriteRes.saved).toBe(true);
      expect(overwriteRes.exportedCount).toBe(1);
    } finally {
      service.dispose();
    }
  });

  it('支持按群名、发送者昵称、MD5、档案编号搜索，且严格只读绝不修改 nt_msg.db', async () => {
    const env = createTestEnv();
    const md5Target = '99887766554433221100aabbccddeeff';
    env.insertGroup.run(
      1,
      1,
      2,
      0,
      0,
      'u_alice',
      '9001',
      20001,
      1710050000,
      0,
      encodeBody([picEl({ md5: md5Target, subType: PicSubType.CUSTOM, summary: ['[狗头保命]'] })]),
    );

    const beforeBytes = readFileSync(env.ntMsgDbPath);
    const service = new MemeMuseumService(env.session, {
      cacheRoot: env.cacheRoot,
      configId: 'cfg-search',
    });
    try {
      service.startScan('resume');
      await service.waitForScan();

      const all = await service.listItems();
      expect(all.items).toHaveLength(1);
      const archiveCode = all.items[0]!.archiveCode;

      expect((await service.listItems({ search: '摸鱼研究院' })).items).toHaveLength(1);
      expect((await service.listItems({ search: '爱丽丝' })).items).toHaveLength(1);
      expect((await service.listItems({ search: '狗头' })).items).toHaveLength(1);
      expect((await service.listItems({ search: md5Target.slice(0, 10) })).items).toHaveLength(1);
      expect((await service.listItems({ search: archiveCode })).items).toHaveLength(1);
      expect((await service.listItems({ search: '不存在的关键词xyz' })).items).toHaveLength(0);
    } finally {
      service.dispose();
    }

    // 校验 nt_msg.db 字节级零改动
    const afterBytes = readFileSync(env.ntMsgDbPath);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
  });
});
