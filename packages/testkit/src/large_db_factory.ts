/**
 * 确定性大库造数工厂：在临时或指定目录下生成结构、索引与 Protobuf 载荷贴近真实 QQ NT 的
 * 明文 SQLite 数据库组（`nt_msg.db`、`profile_info.db`、`group_info.db`、`buddy_msg_fts.db`、
 * `group_msg_fts.db`），供轻量常驻回归与独立 `pnpm test:stress` 压测链路复用。
 */

import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { SeededPrng } from './seed_prng';
import { closeAllFixtureDbs } from './sqlite_stub';
import {
  encodeCategoryList,
  encodeFileMsgBody,
  encodeMemberHonor,
  encodeMsgDress,
  encodeMsgEmojiStickers,
  encodeProfileExt,
  encodeRecentPreview,
  encodeTextMsgBody,
} from './wire_encode';

const nodeRequire = createRequire(import.meta.url);
const nodeSqlite = nodeRequire('node:sqlite') as typeof import('node:sqlite');

export type LargeDbScale = 'light' | 'medium' | 'large';

export interface LargeDbCounts {
  /** `c2c_msg_table` 消息总条数。 */
  c2cMessages: number;
  /** `group_msg_table` 消息总条数。 */
  groupMessages: number;
  /** `buddy_list` 好友总数。 */
  buddies: number;
  /** `profile_info_v6` 资料缓存总人数（好友 + 群内陌生人 + 机器人）。 */
  profiles: number;
  /** `group_detail_info_ver1` / `group_list` 群总数。 */
  groups: number;
  /** `group_member3` 群成员记录总数。 */
  groupMembers: number;
  /** `recent_contact_v3_table` 最近会话条数上限。 */
  recentContacts: number;
  /** 写入 `21000` botMark 及机器人号段的机器人账号数量。 */
  bots: number;
}

export const LARGE_DB_SCALE_PRESETS: Readonly<Record<LargeDbScale, LargeDbCounts>> = {
  /** 常驻快速回归规模：约 4.5k 消息，构建耗时 < 150ms。 */
  light: {
    c2cMessages: 1_500,
    groupMessages: 3_000,
    buddies: 24,
    profiles: 80,
    groups: 8,
    groupMembers: 160,
    recentContacts: 32,
    bots: 3,
  },
  /** 本地交互基准规模：约 80k 消息，构建耗时 ~1–2s。 */
  medium: {
    c2cMessages: 25_000,
    groupMessages: 55_000,
    buddies: 120,
    profiles: 2_000,
    groups: 32,
    groupMembers: 2_000,
    recentContacts: 150,
    bots: 6,
  },
  /** 独立压测与定时 CI 规模：240k 消息 + 12k 资料 + 6k 群成员 + 完整 FTS。 */
  large: {
    c2cMessages: 60_000,
    groupMessages: 180_000,
    buddies: 300,
    profiles: 12_000,
    groups: 80,
    groupMembers: 6_000,
    recentContacts: 350,
    bots: 12,
  },
};

export interface LargeDbFactoryOptions {
  /** 预设档位（默认 `'light'`）。 */
  scale?: LargeDbScale;
  /** 确定性随机种子（默认 `20261229`）。 */
  seed?: number | string;
  /** 目标根目录；省略时自动在系统临时目录创建并在 `cleanup()` 时清理。 */
  dir?: string;
  /** 细粒度覆盖任意表行数。 */
  counts?: Partial<LargeDbCounts>;
  /** 是否同步生成 `buddy_msg_fts.db` 与 `group_msg_fts.db`（默认 `true`）。 */
  includeFts?: boolean;
  /** 是否建齐 WeQ 年度报告派生覆盖索引 `weq_annual_sendtime_src_*`（默认 `true`）。 */
  includeAnnualReportIndexes?: boolean;
  /** 是否建齐 WeQ 消息读取派生索引 `weq_read_uid_seq_c2c`（默认 `false`）。 */
  includeMessageReadIndexes?: boolean;
  /** 是否启用 WAL 模式并保留 `-wal` 边车以贴近实时 QQ 库（默认 `true`）。 */
  walMode?: boolean;
  /** 本人发送消息中带 `40801` 装扮的比例（默认 `0.15`）。 */
  dressRatio?: number;
  /** 群聊同步占位空壳 `(40011=1, 40012=1, 40800=NULL)` 的比例（默认 `0.005`）。 */
  syncPlaceholderRatio?: number;
  /** 基准年份（默认 `2026`，数据覆盖 `[year - 2, year]` 三年时间跨度）。 */
  year?: number;
}

export interface LargeDbPaths {
  msgDb: string;
  profileDb: string;
  groupInfoDb: string;
  buddyFtsDb: string;
  groupFtsDb: string;
}

export interface LargeDbMetadata {
  seed: number | string;
  scale: LargeDbScale;
  selfUid: string;
  selfUin: bigint;
  hotGroupCode: string;
  hotGroupCodes: string[];
  hotPeerUid: string;
  hotPeerSortNo: bigint;
  hotPeerUin: bigint;
  sampleProfileUids: string[];
  sampleProfileUin: bigint;
  keywords: {
    common: string;
    rare: string;
    file: string;
  };
  yearWindow: {
    year: number;
    startTime: number;
    endTime: number;
  };
  counts: {
    c2cMessages: number;
    groupMessages: number;
    groupSyncPlaceholders: number;
    buddies: number;
    profiles: number;
    groups: number;
    groupMembers: number;
    recentContacts: number;
    buddyFtsRows: number;
    groupFtsRows: number;
  };
  fileSizesBytes: Record<string, number>;
  generationMs: number;
}

export interface SeededLargeDbFixture {
  readonly rootDir: string;
  readonly ntDbDir: string;
  readonly paths: LargeDbPaths;
  readonly meta: LargeDbMetadata;
  /** 关闭缓存句柄；若由工厂创建临时目录，同时删除临时文件。 */
  cleanup(): void;
}

const TEXT_CORPUS = [
  '今天下班去吃火锅吗，感觉天气突然降温了',
  '刚把接口重构完，延迟降了一大半，待会跑一下回归测试',
  '周末计划去爬山，记得带外套和充电宝',
  '这个项目的数据库索引优化完确实丝滑很多',
  '下午三点开评审会，会议纪要我已经整理到文档里了',
  '哈哈哈哈这也太离谱了吧，截图留念',
  '收到，我晚上回去核对一下日志和配置项',
  '刚看到版本更新说明，新功能挺实用的',
  '明天上午有课，晚一点再把资料打包发你',
  '年度报告数据已经对账完成，各项指标都吻合',
  '这首歌的编曲细节真好听，单曲循环一下午了',
  '测试环境已经部署好了，随时可以开始联调',
  '排查了半天发现是缓存没失效，修完直接过关',
  '午饭点了牛肉面加蛋，顺便买了杯冰美式',
  '新买的键盘手感不错，打代码声音很清脆',
  '刚才网络波动了一下，重连之后消息都补齐了',
] as const;

const COMMON_KEYWORD = '压力基准检索词';
const RARE_KEYWORD = '星辰大海年度暗号2026';
const FILE_KEYWORD = '性能回归报告';

const FILE_EXTS = ['.pdf', '.xlsx', '.zip', '.png', '.docx', '.log'] as const;
const CITIES = ['北京', '上海', '深圳', '杭州', '成都', '南京', '武汉', '广州'] as const;
const SCHOOLS = [
  '清华大学',
  '北京大学',
  '浙江大学',
  '上海交通大学',
  '复旦大学',
  '南京大学',
] as const;
const CATEGORY_NAMES = ['我的好友', '同学', '同事', '家人', '技术交流'] as const;
const GROUP_PREFIXES = [
  '开发讨论',
  '学习资料',
  '日常摸鱼',
  '项目协作',
  '游戏开黑',
  '摄影交流',
] as const;
const HONOR_POOL = [1, 2, 3, 6, 7, 8, 10] as const;
/** 真实 QQ NT 消息类型与子类型位掩码分布（避免低基数导致 SQLite 误选 (40011,40012,40027) 跳扫）。 */
const REALISTIC_MSG_TYPES = [2, 2, 2, 2, 6, 7, 8, 9, 11, 14] as const;
const REALISTIC_SUB_TYPES = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096] as const;

const OUTFIT_PRESETS: ReadonlyArray<{ bubbleId: number; fontId: number; widgetId: number }> = [
  { bubbleId: 2072805, fontId: 1001, widgetId: 5001 },
  { bubbleId: 2072806, fontId: 1002, widgetId: 5002 },
  { bubbleId: 2072807, fontId: 1003, widgetId: 0 },
  { bubbleId: 2072808, fontId: 1004, widgetId: 5003 },
  { bubbleId: 2072809, fontId: 0, widgetId: 5004 },
  { bubbleId: 2072810, fontId: 1005, widgetId: 5001 },
  { bubbleId: 2072811, fontId: 1006, widgetId: 0 },
  { bubbleId: 2072812, fontId: 1007, widgetId: 5005 },
  { bubbleId: 2072813, fontId: 1008, widgetId: 5006 },
  { bubbleId: 2072814, fontId: 1009, widgetId: 0 },
  { bubbleId: 2072815, fontId: 1010, widgetId: 5007 },
  { bubbleId: 2072816, fontId: 1011, widgetId: 5008 },
];

interface PersonSeed {
  uid: string;
  uin: bigint;
  nick: string;
  remark: string;
  qid: string;
  isBuddy: boolean;
  isBot: boolean;
  botType: number;
  categoryId: number | null;
  sortNo: bigint;
  intimacy: number;
  intimacyScore: number;
}

interface GroupSeed {
  code: string;
  codeNum: bigint;
  name: string;
  remark: string;
  ownerUid: string;
  createTime: number;
  memberCount: number;
  leaveFlag: number;
  pinned: boolean;
  notifyLevel: number;
}

function beijingYearBounds(year: number): { startTime: number; endTime: number } {
  // 北京时间 UTC+8 零点：Unix 秒 = UTC 零点 - 8 * 3600
  const startTime = Math.floor(Date.UTC(year, 0, 1, 0, 0, 0) / 1000) - 8 * 3600;
  const endTime = Math.floor(Date.UTC(year + 1, 0, 1, 0, 0, 0) / 1000) - 8 * 3600;
  return { startTime, endTime };
}

function openForBulkLoad(dbPath: string): DatabaseSyncType {
  const db = new nodeSqlite.DatabaseSync(dbPath, { readBigInts: true });
  db.exec('PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY;');
  return db;
}

function finalizeDb(db: DatabaseSyncType, walMode: boolean): void {
  db.exec('ANALYZE;');
  if (walMode) {
    db.exec('PRAGMA journal_mode = WAL;');
    // 写入一次轻量 meta 事务确保 WAL 模式下生成 `-wal` 边车（供 MsgSearchIndexDb 指纹探测）
    db.exec('CREATE TABLE IF NOT EXISTS _weq_fixture_wal_touch (id INTEGER PRIMARY KEY);');
    db.exec('INSERT OR REPLACE INTO _weq_fixture_wal_touch VALUES (1);');
  } else {
    db.exec('PRAGMA journal_mode = DELETE;');
  }
  db.exec('PRAGMA synchronous = NORMAL;');
  db.close();
}

function safeFileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * 确定性创建一套大型 QQ NT 明文 SQLite 测试库。
 */
export function createSeededLargeDb(options: LargeDbFactoryOptions = {}): SeededLargeDbFixture {
  const started = performance.now();
  const scale: LargeDbScale = options.scale ?? 'light';
  const seed = options.seed ?? 20261229;
  const baseCounts = LARGE_DB_SCALE_PRESETS[scale];
  const counts: LargeDbCounts = {
    c2cMessages: options.counts?.c2cMessages ?? baseCounts.c2cMessages,
    groupMessages: options.counts?.groupMessages ?? baseCounts.groupMessages,
    buddies: options.counts?.buddies ?? baseCounts.buddies,
    profiles: Math.max(
      options.counts?.profiles ?? baseCounts.profiles,
      (options.counts?.buddies ?? baseCounts.buddies) +
        (options.counts?.bots ?? baseCounts.bots) +
        2,
    ),
    groups: Math.max(1, options.counts?.groups ?? baseCounts.groups),
    groupMembers: options.counts?.groupMembers ?? baseCounts.groupMembers,
    recentContacts: options.counts?.recentContacts ?? baseCounts.recentContacts,
    bots: options.counts?.bots ?? baseCounts.bots,
  };

  const includeFts = options.includeFts ?? true;
  const includeAnnualReportIndexes = options.includeAnnualReportIndexes ?? true;
  const includeMessageReadIndexes = options.includeMessageReadIndexes ?? false;
  const walMode = options.walMode ?? true;
  const dressRatio = options.dressRatio ?? 0.15;
  const syncPlaceholderRatio = options.syncPlaceholderRatio ?? 0.005;
  const targetYear = options.year ?? 2026;
  const yearWindow = { year: targetYear, ...beijingYearBounds(targetYear) };
  const spanStart = beijingYearBounds(targetYear - 3).startTime;
  const spanEnd = yearWindow.endTime - 60;

  const ownedDir = !options.dir;
  const rootDir = options.dir ?? mkdtempSync(path.join(tmpdir(), `weq-stress-${scale}-`));
  const ntDbDir = path.join(rootDir, 'nt_db');
  mkdirSync(ntDbDir, { recursive: true });

  const paths: LargeDbPaths = {
    msgDb: path.join(ntDbDir, 'nt_msg.db'),
    profileDb: path.join(ntDbDir, 'profile_info.db'),
    groupInfoDb: path.join(ntDbDir, 'group_info.db'),
    buddyFtsDb: path.join(ntDbDir, 'buddy_msg_fts.db'),
    groupFtsDb: path.join(ntDbDir, 'group_msg_fts.db'),
  };

  const rng = new SeededPrng(seed);
  const selfUid = rng.uid();
  const selfUin = 100_000_001n;

  // 1. 生成确定性人物列表（本人 + 好友 + 机器人 + 群内陌生人）
  const people: PersonSeed[] = [];
  const buddyPeople: PersonSeed[] = [];
  const categoryBuddyCounts = new Array<number>(CATEGORY_NAMES.length).fill(0);

  for (let i = 0; i < counts.profiles; i++) {
    const isBuddy = i < counts.buddies;
    const isBot = !isBuddy && i < counts.buddies + counts.bots;
    const botType = isBot ? (i % 3 === 0 ? 2 : 1) : 0;
    // 机器人使用 QQ 官方真实机器人号段 3889000000+，普通用户使用 200000000+
    const uin = isBot ? 3_889_000_000n + BigInt(i) : 200_000_000n + BigInt(i * 13 + 7);
    const uid = rng.uid();
    let categoryId: number | null = null;
    if (isBuddy) {
      // 与真实 QQ 一致：多数好友在默认分组（25007 = NULL），其余分布在 1..4 组
      const cat = rng.bool(0.7) ? 0 : rng.int(1, CATEGORY_NAMES.length - 1);
      categoryBuddyCounts[cat]! += 1;
      categoryId = cat === 0 ? null : cat;
    }
    const person: PersonSeed = {
      uid,
      uin,
      nick: isBot ? `智能助手Bot_${i}` : `同学_${String(i + 1).padStart(5, '0')}`,
      remark: isBuddy && rng.bool(0.55) ? `备注好友_${String(i + 1).padStart(3, '0')}` : '',
      qid: isBuddy && rng.bool(0.2) ? `qid_${i + 1}` : '',
      isBuddy,
      isBot,
      botType,
      categoryId,
      sortNo: BigInt(i + 1),
      intimacy: isBuddy ? rng.int(10, 950) : 0,
      intimacyScore: isBuddy ? rng.int(100, 10000) : rng.int(0, 50),
    };
    people.push(person);
    if (isBuddy) buddyPeople.push(person);
  }

  // 2. 生成群列表
  const groups: GroupSeed[] = [];
  for (let g = 0; g < counts.groups; g++) {
    const codeNum = 900_100_000n + BigInt(g * 17 + 1);
    const code = codeNum.toString();
    const owner = people[g % people.length]!;
    groups.push({
      code,
      codeNum,
      name: `${GROUP_PREFIXES[g % GROUP_PREFIXES.length]}_${String(g + 1).padStart(3, '0')}群`,
      remark: g < 5 ? `置顶项目群_${g + 1}` : '',
      ownerUid: g === 0 ? selfUid : owner.uid,
      createTime: spanStart - rng.int(86400, 86400 * 365),
      memberCount: 0,
      leaveFlag: g >= Math.floor(counts.groups * 0.92) ? 1 : 0,
      pinned: g < 3,
      notifyLevel: g % 4 === 0 ? 4 : 1,
    });
  }

  // 预编码复用载荷，避免造 24 万行时反复分配相同 Buffer
  const encodedCorpus = TEXT_CORPUS.map((text) => ({ text, body: encodeTextMsgBody(text) }));
  const encodedDressBlobs = OUTFIT_PRESETS.map((preset) => encodeMsgDress(preset));
  const encodedReactionBlobs = [
    encodeMsgEmojiStickers([{ emojiId: '128077', emojiNum: 3, isSelfSet: true, setFlag: 2 }]),
    encodeMsgEmojiStickers([
      { emojiId: '66', emojiNum: 5, isSelfSet: false, setFlag: 1 },
      { emojiId: '128293', emojiNum: 2, isSelfSet: true, setFlag: 2 },
    ]),
  ];

  // =========================================================================
  // 3. 构建 profile_info.db
  // =========================================================================
  const profileDb = openForBulkLoad(paths.profileDb);
  profileDb.exec(`
    CREATE TABLE profile_info_v6 (
      "1000" TEXT PRIMARY KEY,
      "1001" TEXT,
      "1002" INTEGER,
      "20002" TEXT,
      "20004" TEXT,
      "20006" INTEGER,
      "20007" INTEGER,
      "20008" INTEGER,
      "20009" TEXT,
      "20011" TEXT,
      "20014" INTEGER,
      "20057" BLOB,
      "20070" INTEGER,
      "20072" BLOB,
      "20083" INTEGER,
      "21000" BLOB,
      "24103" INTEGER,
      "24104" INTEGER
    );
    CREATE INDEX profile_info_v6_idx1002 ON profile_info_v6 ("1002");

    CREATE TABLE buddy_list (
      "1000" TEXT PRIMARY KEY,
      "1001" TEXT,
      "1002" INTEGER,
      "25007" INTEGER
    );
    CREATE INDEX buddy_list_idx1002 ON buddy_list ("1002");

    CREATE TABLE category_list_v2 (
      "1000" TEXT PRIMARY KEY,
      "25006" INTEGER,
      "25011" BLOB,
      "25013" INTEGER,
      "25015" INTEGER
    );
  `);

  profileDb.exec('BEGIN');
  const insertProfile = profileDb.prepare(`
    INSERT INTO profile_info_v6 (
      "1000","1001","1002","20002","20004","20006","20007","20008","20009","20011",
      "20014","20057","20070","20072","20083","21000","24103","24104"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertBuddy = profileDb.prepare(
    'INSERT INTO buddy_list ("1000","1001","1002","25007") VALUES (?,?,?,?)',
  );

  // 先写入本人资料
  insertProfile.run(
    selfUid,
    'weq_self',
    selfUin,
    '测试本人',
    '',
    2000,
    6,
    18,
    '',
    'WeQ 压测基线账号',
    1,
    null,
    0,
    null,
    0,
    encodeProfileExt({ school: SCHOOLS[0], city: CITIES[0], constellation: 5 }),
    26,
    yearWindow.startTime,
  );

  const cachedExtBlobs = CITIES.map((city, idx) =>
    encodeProfileExt({
      school: SCHOOLS[idx % SCHOOLS.length],
      city,
      province: city,
      constellation: (idx % 12) + 1,
    }),
  );
  const botExtBlobs = [encodeProfileExt({ botType: 1 }), encodeProfileExt({ botType: 2 })];

  for (let i = 0; i < people.length; i++) {
    const p = people[i]!;
    const extBlob = p.isBot
      ? botExtBlobs[p.botType === 2 ? 1 : 0]!
      : p.isBuddy || i % 4 === 0
        ? cachedExtBlobs[i % cachedExtBlobs.length]!
        : null;
    insertProfile.run(
      p.uid,
      p.qid,
      p.uin,
      p.nick,
      '',
      1995 + (i % 12),
      (i % 12) + 1,
      (i % 28) + 1,
      p.remark,
      p.isBuddy ? `个性签名_${i}` : '',
      i % 3,
      null,
      p.intimacy,
      null,
      p.intimacyScore,
      extBlob,
      20 + (i % 15),
      yearWindow.startTime + (i % 86400),
    );
    if (p.isBuddy) {
      insertBuddy.run(p.uid, p.qid, p.uin, p.categoryId);
    }
  }

  const categoryBlob = encodeCategoryList(
    CATEGORY_NAMES.map((name, idx) => ({
      id: idx,
      name,
      buddyCount: categoryBuddyCounts[idx] ?? 0,
      sortOrder: idx,
    })),
  );
  profileDb
    .prepare(
      'INSERT INTO category_list_v2 ("1000","25006","25011","25013","25015") VALUES (?,?,?,?,?)',
    )
    .run(selfUid, counts.buddies, categoryBlob, counts.buddies, 1);
  profileDb.exec('COMMIT');
  finalizeDb(profileDb, walMode);

  // =========================================================================
  // 4. 构建 group_info.db
  // =========================================================================
  const groupDb = openForBulkLoad(paths.groupInfoDb);
  groupDb.exec(`
    CREATE TABLE group_list (
      "60001" INTEGER PRIMARY KEY,
      "60006" INTEGER,
      "60018" INTEGER,
      "60022" INTEGER,
      "60252" INTEGER,
      "60281" INTEGER
    );
    CREATE TABLE group_detail_info_ver1 (
      "60001" INTEGER PRIMARY KEY,
      "60007" TEXT,
      "60216" TEXT,
      "60217" TEXT,
      "60026" TEXT,
      "60002" TEXT,
      "60004" INTEGER,
      "60005" INTEGER,
      "60006" INTEGER,
      "60218" TEXT,
      "60224" TEXT,
      "60340" INTEGER,
      "60241" BLOB,
      "60242" BLOB
    );
    CREATE TABLE group_member3 (
      "60001" INTEGER,
      "1000" TEXT,
      "1002" INTEGER,
      "20002" TEXT,
      "64003" TEXT,
      "64004" BLOB,
      "64007" INTEGER,
      "64008" INTEGER,
      "64009" INTEGER,
      "64010" INTEGER,
      "64016" INTEGER,
      "64017" INTEGER,
      "64018" INTEGER,
      "64020" INTEGER,
      "64021" INTEGER,
      "64022" INTEGER,
      "64023" TEXT,
      "64024" INTEGER,
      "64029" TEXT,
      "64031" INTEGER,
      "64034" INTEGER,
      "64035" INTEGER
    );
    CREATE INDEX idx_group_member3_group_uid ON group_member3 ("60001", "1000");
    CREATE INDEX idx_group_member3_uid ON group_member3 ("1000");
  `);

  groupDb.exec('BEGIN');
  const insertMember = groupDb.prepare(`
    INSERT INTO group_member3 (
      "60001","1000","1002","20002","64003","64004","64007","64008","64009","64010",
      "64016","64017","64018","64020","64021","64022","64023","64024","64029","64031",
      "64034","64035"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const cachedHonorBlobs = HONOR_POOL.map((h) => encodeMemberHonor([h]));

  // 按偏斜权重给各群分配成员数，保证前几个热群拥有几百名成员
  const memberBudget = Math.max(counts.groups * 2, counts.groupMembers);
  const groupMemberTargets = new Array<number>(counts.groups).fill(2);
  const remainingMembers = memberBudget - counts.groups * 2;
  for (let i = 0; i < remainingMembers; i++) {
    const gIdx = rng.skewedIndex(counts.groups, 1.8);
    if (groupMemberTargets[gIdx]! < Math.min(people.length, 500)) {
      groupMemberTargets[gIdx]! += 1;
    } else {
      groupMemberTargets[i % counts.groups]! += 1;
    }
  }

  let actualGroupMembers = 0;
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g]!;
    const targetCount = Math.min(people.length + 1, groupMemberTargets[g]!);
    // 本人必在群内
    insertMember.run(
      grp.codeNum,
      selfUid,
      selfUin,
      '测试本人',
      g === 0 ? '群主大人' : '',
      cachedHonorBlobs[0]!,
      grp.createTime,
      yearWindow.endTime - 3600,
      0,
      g === 0 ? 1 : 0,
      0,
      g === 0 ? 1 : 0,
      1,
      6,
      1200,
      10315,
      g === 0 ? '核心开发者' : '',
      4294967295,
      '',
      0,
      12,
      12,
    );
    actualGroupMembers += 1;

    const stride = Math.max(1, Math.floor(people.length / Math.max(1, targetCount)));
    const startOffset = (g * 31) % people.length;
    for (let m = 0; m < targetCount - 1; m++) {
      const p = people[(startOffset + m * stride) % people.length]!;
      const isAdmin = m < 3;
      const hasLeft = m > 5 && rng.bool(0.04);
      const honor = m % 7 === 0 ? cachedHonorBlobs[m % cachedHonorBlobs.length]! : null;
      insertMember.run(
        grp.codeNum,
        p.uid,
        p.uin,
        p.nick,
        m % 3 === 0 ? `群名片_${g}_${m}` : '',
        honor,
        grp.createTime + m * 600,
        yearWindow.startTime + rng.int(0, Math.max(1, yearWindow.endTime - yearWindow.startTime)),
        0,
        isAdmin ? 1 : 0,
        hasLeft ? 1 : 0,
        isAdmin ? 2 : 0,
        m === 0 ? 2 : 1,
        (m % 11) + 1,
        m * 15,
        p.isBot ? 310 : 10315,
        m === 1 ? '活跃贡献者' : '',
        0,
        p.remark,
        0,
        (m % 20) + 1,
        p.isBot ? null : (m % 20) + 1,
      );
      actualGroupMembers += 1;
    }
    grp.memberCount = targetCount;
  }

  const insertGroupList = groupDb.prepare(
    'INSERT INTO group_list ("60001","60006","60018","60022","60252","60281") VALUES (?,?,?,?,?,?)',
  );
  const insertGroupDetail = groupDb.prepare(`
    INSERT INTO group_detail_info_ver1 (
      "60001","60007","60216","60217","60026","60002","60004","60005","60006",
      "60218","60224","60340","60241","60242"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g]!;
    if (grp.leaveFlag === 0) {
      insertGroupList.run(
        grp.codeNum,
        grp.memberCount,
        g === 0 ? 4 : g < 3 ? 3 : 2,
        grp.pinned ? 1 : 0,
        grp.notifyLevel,
        1,
      );
    }
    insertGroupDetail.run(
      grp.codeNum,
      grp.name,
      `欢迎来到 ${grp.name}，请遵守群规`,
      `用于大库压力测试的合成群组 #${g + 1}`,
      grp.remark,
      grp.ownerUid,
      grp.createTime,
      500,
      grp.memberCount,
      '技术,压测',
      '',
      grp.leaveFlag,
      null,
      null,
    );
  }
  groupDb.exec('COMMIT');
  finalizeDb(groupDb, walMode);

  // =========================================================================
  // 5. 构建 nt_msg.db + 可选 buddy_msg_fts.db / group_msg_fts.db
  // =========================================================================
  const msgDb = openForBulkLoad(paths.msgDb);
  msgDb.exec(`
    CREATE TABLE nt_uid_mapping_table (
      "48901" INTEGER PRIMARY KEY,
      "48902" TEXT NOT NULL,
      "1002" INTEGER NOT NULL
    );
    CREATE INDEX nt_uid_mapping_table_idx48902 ON nt_uid_mapping_table ("48902");
    CREATE INDEX nt_uid_mapping_table_idx1002 ON nt_uid_mapping_table ("1002");

    CREATE TABLE c2c_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40005" INTEGER,
      "40010" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" INTEGER,
      "40030" INTEGER,
      "40033" INTEGER,
      "40040" INTEGER,
      "40041" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40093" TEXT,
      "40800" BLOB,
      "40801" BLOB
    );

    CREATE TABLE group_msg_table (
      "40001" INTEGER PRIMARY KEY,
      "40002" INTEGER,
      "40003" INTEGER,
      "40010" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40040" INTEGER,
      "40041" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40062" BLOB,
      "40090" TEXT,
      "40093" TEXT,
      "40800" BLOB,
      "40801" BLOB
    );

    CREATE TABLE recent_contact_v3_table (
      "40001" INTEGER,
      "40003" INTEGER,
      "40010" INTEGER,
      "40020" TEXT,
      "40021" TEXT PRIMARY KEY,
      "40030" INTEGER,
      "40050" INTEGER,
      "40051" BLOB,
      "40090" TEXT,
      "40093" TEXT,
      "40094" TEXT,
      "40095" TEXT,
      "41103" INTEGER,
      "41104" INTEGER,
      "41110" TEXT,
      "41135" TEXT,
      "41148" TEXT,
      "41220" INTEGER,
      "60001" INTEGER
    );
  `);

  let buddyFtsDb: DatabaseSyncType | null = null;
  let groupFtsDb: DatabaseSyncType | null = null;
  if (includeFts) {
    buddyFtsDb = openForBulkLoad(paths.buddyFtsDb);
    buddyFtsDb.exec(`
      CREATE TABLE buddy_msg_fts (
        "40001" INTEGER UNIQUE,
        "40003" INTEGER,
        "40010" INTEGER,
        "40020" TEXT,
        "40021" TEXT,
        "40027" INTEGER,
        "40050" INTEGER,
        "41701" TEXT,
        "41702" TEXT
      );
    `);
    groupFtsDb = openForBulkLoad(paths.groupFtsDb);
    groupFtsDb.exec(`
      CREATE TABLE group_msg_fts (
        "40001" INTEGER UNIQUE,
        "40003" INTEGER,
        "40010" INTEGER,
        "40020" TEXT,
        "40021" TEXT,
        "40027" TEXT,
        "40050" INTEGER,
        "41701" TEXT,
        "41702" TEXT
      );
    `);
  }

  // 写入 UID 映射表（所有参与私聊的好友 + 部分陌生人）
  msgDb.exec('BEGIN');
  const insertUidMap = msgDb.prepare(
    'INSERT INTO nt_uid_mapping_table ("48901","48902","1002") VALUES (?,?,?)',
  );
  const c2cPeerPool = people.slice(0, Math.min(people.length, Math.max(counts.buddies, 30)));
  for (const peer of c2cPeerPool) {
    insertUidMap.run(peer.sortNo, peer.uid, peer.uin);
  }

  // ---- 5a. 生成 c2c_msg_table（按时间单调递增分配给各好友，保持真实 seq 与会话静默间隔）----
  const insertC2c = msgDb.prepare(`
    INSERT INTO c2c_msg_table (
      "40001","40002","40003","40005","40010","40011","40012","40013",
      "40020","40021","40027","40030","40033","40040","40041","40050","40058",
      "40093","40800","40801"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertBuddyFts = buddyFtsDb?.prepare(`
    INSERT INTO buddy_msg_fts (
      "40001","40003","40010","40020","40021","40027","40050","41701","41702"
    ) VALUES (?,?,?,?,?,?,?,?,?)
  `);
  buddyFtsDb?.exec('BEGIN');

  const peerSeq = new BigUint64Array(c2cPeerPool.length);
  const peerLastMsg = new Map<
    string,
    {
      msgId: bigint;
      seq: bigint;
      sendTime: number;
      senderUid: string;
      senderNick: string;
      text: string;
    }
  >();

  let nextMsgId = 7_200_000_000_000_000_001n;
  let buddyFtsRows = 0;

  // 先为每个会话按偏斜分布分配消息条数，确保热门好友有足够深度支持分页与年度报告
  const c2cPerPeer = new Uint32Array(c2cPeerPool.length);
  for (let i = 0; i < counts.c2cMessages; i++) {
    const pIdx = i < c2cPeerPool.length ? i : rng.skewedIndex(c2cPeerPool.length, 2.3);
    c2cPerPeer[pIdx]! += 1;
  }

  const c2cTotalSpan = Math.max(3600, spanEnd - spanStart);
  const yearSpan = Math.max(3600, yearWindow.endTime - yearWindow.startTime - 60);
  for (let pIdx = 0; pIdx < c2cPeerPool.length; pIdx++) {
    const peer = c2cPeerPool[pIdx]!;
    const totalForPeer = c2cPerPeer[pIdx]!;
    if (totalForPeer === 0) continue;

    // 让每个会话的时间线自然跨越 [convStart, convEnd] 直至目标年份，保证年度窗口内有约 25-35% 的真实消息与 5 小时静默切分
    const convStart =
      pIdx > 0 && pIdx % 5 === 0
        ? yearWindow.startTime + rng.int(0, Math.floor(yearSpan * 0.25))
        : spanStart + rng.int(0, Math.floor(c2cTotalSpan * 0.35));
    const convEnd =
      yearWindow.endTime - rng.int(60, Math.min(86400 * 14, Math.floor(yearSpan * 0.2)));
    const convSpan = Math.max(3600, convEnd - convStart);
    let curTime = convStart;
    let seq = 0n;

    for (let j = 0; j < totalForPeer; j++) {
      // 按线性进度推进基线并叠加短突聊与 >6 小时静默间隔，严格保持单调递增且覆盖至 convEnd
      if (j > 0) {
        const targetTime = convStart + Math.floor((j / Math.max(1, totalForPeer - 1)) * convSpan);
        if (rng.bool(0.14) && targetTime > curTime + 20_000) {
          curTime = targetTime;
        } else if (targetTime > curTime) {
          const delta = Math.min(targetTime - curTime, rng.int(3, 600));
          curTime += Math.max(1, delta);
        } else {
          curTime = Math.min(convEnd, curTime + rng.int(1, 5));
        }
      }

      // 约 2% 灰条与前一条共享相同 msgSeq，真实覆盖同序号并列排序
      const isSameSeqTip = j > 0 && rng.bool(0.02);
      if (!isSameSeqTip) seq += 1n;

      const msgId = nextMsgId++;
      const isMine = rng.bool(0.42);
      // 真实 QQ：本人发出 40013 为 1(本机) 或 2(他端漫游)；他端漫游时 40040 常为 0
      const sendType = isMine ? (rng.bool(0.15) ? 2 : 1) : 0;
      const sentSource = isMine && sendType === 1 ? 1 : 0;
      const senderUid = isMine ? selfUid : peer.uid;
      const senderUin = isMine ? selfUin : peer.uin;
      const senderNick = isMine ? '测试本人' : peer.nick;

      const isFile = !isSameSeqTip && rng.bool(0.05);
      let msgType = isSameSeqTip
        ? 5
        : REALISTIC_MSG_TYPES[(j + pIdx) % REALISTIC_MSG_TYPES.length]!;
      const subType = REALISTIC_SUB_TYPES[(j * 7 + pIdx) % REALISTIC_SUB_TYPES.length]!;
      let body: Uint8Array;
      let ftsContent = '';
      let ftsFileName = '';

      if (isFile) {
        msgType = 3;
        const ext = FILE_EXTS[(j + pIdx) % FILE_EXTS.length]!;
        ftsFileName =
          j % 25 === 0 ? `${FILE_KEYWORD}_私聊_${pIdx}_${j}${ext}` : `附件文档_${pIdx}_${j}${ext}`;
        body = encodeFileMsgBody(ftsFileName, rng.int(4096, 25_000_000));
        ftsContent = `[文件] ${ftsFileName}`;
      } else if (j === Math.floor(totalForPeer * 0.7) && pIdx === 0) {
        ftsContent = `这条私聊包含稀有检索词：${RARE_KEYWORD}，用于精确命中验证`;
        body = encodeTextMsgBody(ftsContent);
      } else if (j % 40 === 0) {
        const base = TEXT_CORPUS[(j + pIdx) % TEXT_CORPUS.length]!;
        ftsContent = `${base} ${COMMON_KEYWORD} #${j}`;
        body = encodeTextMsgBody(ftsContent);
      } else {
        const sample = encodedCorpus[(j + pIdx) % encodedCorpus.length]!;
        ftsContent = sample.text;
        body = sample.body;
      }

      const dressBlob =
        isMine && rng.bool(dressRatio)
          ? encodedDressBlobs[(j + pIdx) % encodedDressBlobs.length]!
          : null;

      const dayTimestamp = curTime - ((curTime + 28800) % 86400);
      insertC2c.run(
        msgId,
        rng.int(1, 2_000_000_000),
        seq,
        j + 1,
        1,
        msgType,
        subType,
        sendType,
        senderUid,
        peer.uid,
        peer.sortNo,
        peer.uin,
        senderUin,
        sentSource,
        2,
        curTime,
        dayTimestamp,
        senderNick,
        body,
        dressBlob,
      );

      if (insertBuddyFts) {
        insertBuddyFts.run(
          msgId,
          seq,
          1,
          senderUid,
          peer.uid,
          peer.sortNo,
          curTime,
          ftsContent,
          ftsFileName,
        );
        buddyFtsRows += 1;
      }

      if (j === totalForPeer - 1) {
        peerSeq[pIdx] = seq;
        peerLastMsg.set(peer.uid, {
          msgId,
          seq,
          sendTime: curTime,
          senderUid,
          senderNick,
          text: ftsContent,
        });
      }
    }
  }
  buddyFtsDb?.exec('COMMIT');

  // ---- 5b. 生成 group_msg_table（热门群高密度 + 同步占位空壳 + 同序号灰条 + 贴表情）----
  const insertGroup = msgDb.prepare(`
    INSERT INTO group_msg_table (
      "40001","40002","40003","40010","40011","40012","40013",
      "40020","40027","40033","40040","40041","40050","40058",
      "40062","40090","40093","40800","40801"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertGroupFts = groupFtsDb?.prepare(`
    INSERT INTO group_msg_fts (
      "40001","40003","40010","40020","40021","40027","40050","41701","41702"
    ) VALUES (?,?,?,?,?,?,?,?,?)
  `);
  groupFtsDb?.exec('BEGIN');

  const groupCountsAlloc = new Uint32Array(groups.length);
  for (let i = 0; i < counts.groupMessages; i++) {
    const gIdx = i < groups.length ? i : rng.skewedIndex(groups.length, 2.2);
    groupCountsAlloc[gIdx]! += 1;
  }

  let groupSyncPlaceholders = 0;
  let groupFtsRows = 0;
  const groupLastMsg = new Map<
    string,
    {
      msgId: bigint;
      seq: bigint;
      sendTime: number;
      senderUid: string;
      senderNick: string;
      text: string;
    }
  >();

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const grp = groups[gIdx]!;
    const totalForGroup = groupCountsAlloc[gIdx]!;
    if (totalForGroup === 0) continue;

    const convStart =
      gIdx % 3 === 0
        ? yearWindow.startTime + rng.int(0, Math.floor(yearSpan * 0.2))
        : spanStart + rng.int(0, Math.floor(c2cTotalSpan * 0.45));
    const convEnd =
      yearWindow.endTime - rng.int(60, Math.min(86400 * 10, Math.floor(yearSpan * 0.15)));
    const convSpan = Math.max(3600, convEnd - convStart);
    let curTime = convStart;
    let seq = 0n;

    for (let j = 0; j < totalForGroup; j++) {
      if (j > 0) {
        const targetTime = convStart + Math.floor((j / Math.max(1, totalForGroup - 1)) * convSpan);
        if (targetTime > curTime) {
          const step = rng.bool(0.2)
            ? targetTime - curTime
            : Math.min(targetTime - curTime, rng.int(2, 900));
          curTime += Math.max(1, step);
        } else {
          curTime = Math.min(convEnd, curTime + rng.int(1, 3));
        }
      }

      const isSyncPlaceholder = j > 2 && rng.bool(syncPlaceholderRatio);
      const isSameSeqTip = !isSyncPlaceholder && j > 0 && rng.bool(0.02);
      if (!isSameSeqTip) seq += 1n;

      const msgId = nextMsgId++;
      const dayTimestamp = curTime - ((curTime + 28800) % 86400);

      if (isSyncPlaceholder) {
        // 真实 QQ 同步水位空壳：40011=1, 40012=1, 40800=NULL, 40020=群号, 40033=0
        insertGroup.run(
          msgId,
          rng.int(1, 2_000_000_000),
          seq,
          2,
          1,
          1,
          0,
          grp.code,
          grp.code,
          0n,
          0,
          2,
          curTime,
          dayTimestamp,
          null,
          '',
          '',
          null,
          null,
        );
        groupSyncPlaceholders += 1;
        continue;
      }

      const isMine = rng.bool(0.14);
      const sender = isMine ? null : people[(gIdx * 19 + j) % people.length]!;
      const senderUid = isMine ? selfUid : sender!.uid;
      const senderUin = isMine ? selfUin : sender!.uin;
      const senderNick = isMine ? '测试本人' : sender!.nick;
      const sendType = isMine ? (rng.bool(0.12) ? 2 : 1) : 0;
      const sentSource = isMine && sendType === 1 ? 1 : 0;

      const isFile = !isSameSeqTip && rng.bool(0.05);
      let msgType = isSameSeqTip
        ? 5
        : REALISTIC_MSG_TYPES[(j + gIdx) % REALISTIC_MSG_TYPES.length]!;
      const subType = REALISTIC_SUB_TYPES[(j * 7 + gIdx) % REALISTIC_SUB_TYPES.length]!;
      let body: Uint8Array;
      let ftsContent = '';
      let ftsFileName = '';

      if (isFile) {
        msgType = 3;
        const ext = FILE_EXTS[(j + gIdx) % FILE_EXTS.length]!;
        ftsFileName =
          j % 20 === 0 ? `${FILE_KEYWORD}_群_${gIdx}_${j}${ext}` : `群共享资料_${gIdx}_${j}${ext}`;
        body = encodeFileMsgBody(ftsFileName, rng.int(8192, 60_000_000));
        ftsContent = `[文件] ${ftsFileName}`;
      } else if (j === Math.floor(totalForGroup * 0.75) && gIdx === 0) {
        ftsContent = `冠军群里程碑记录：${RARE_KEYWORD}，验证精确检索`;
        body = encodeTextMsgBody(ftsContent);
      } else if (j % 35 === 0) {
        const base = TEXT_CORPUS[(j + gIdx) % TEXT_CORPUS.length]!;
        ftsContent = `${base} ${COMMON_KEYWORD} #${j}`;
        body = encodeTextMsgBody(ftsContent);
      } else {
        const sample = encodedCorpus[(j + gIdx) % encodedCorpus.length]!;
        ftsContent = sample.text;
        body = sample.body;
      }

      const dressBlob =
        isMine && rng.bool(dressRatio)
          ? encodedDressBlobs[(j + gIdx) % encodedDressBlobs.length]!
          : null;
      const reactionBlob =
        j % 45 === 0 ? encodedReactionBlobs[(j + gIdx) % encodedReactionBlobs.length]! : null;

      insertGroup.run(
        msgId,
        rng.int(1, 2_000_000_000),
        seq,
        2,
        msgType,
        subType,
        sendType,
        senderUid,
        grp.code,
        senderUin,
        sentSource,
        2,
        curTime,
        dayTimestamp,
        reactionBlob,
        isMine ? '群主大人' : '',
        senderNick,
        body,
        dressBlob,
      );

      if (insertGroupFts) {
        insertGroupFts.run(
          msgId,
          seq,
          2,
          senderUid,
          grp.code,
          grp.code,
          curTime,
          ftsContent,
          ftsFileName,
        );
        groupFtsRows += 1;
      }

      if (j === totalForGroup - 1 || !groupLastMsg.has(grp.code)) {
        groupLastMsg.set(grp.code, {
          msgId,
          seq,
          sendTime: curTime,
          senderUid,
          senderNick,
          text: ftsContent,
        });
      }
    }
  }
  groupFtsDb?.exec('COMMIT');

  // ---- 5c. 生成 recent_contact_v3_table ----
  const insertRecent = msgDb.prepare(`
    INSERT INTO recent_contact_v3_table (
      "40001","40003","40010","40020","40021","40030","40050","40051",
      "40090","40093","40094","40095","41103","41104","41110","41135","41148","41220","60001"
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  let recentCount = 0;
  for (let gIdx = 0; gIdx < groups.length && recentCount < counts.recentContacts; gIdx++) {
    const grp = groups[gIdx]!;
    const last = groupLastMsg.get(grp.code);
    if (!last) continue;
    insertRecent.run(
      last.msgId,
      last.seq,
      2,
      last.senderUid,
      grp.code,
      grp.codeNum,
      last.sendTime,
      encodeRecentPreview(last.text),
      '',
      last.senderNick,
      grp.name,
      '',
      grp.pinned ? last.sendTime : 0,
      grp.pinned ? 1 : 0,
      '',
      grp.remark,
      '',
      grp.notifyLevel,
      0,
    );
    recentCount += 1;
  }

  for (let pIdx = 0; pIdx < c2cPeerPool.length && recentCount < counts.recentContacts; pIdx++) {
    const peer = c2cPeerPool[pIdx]!;
    const last = peerLastMsg.get(peer.uid);
    if (!last) continue;
    insertRecent.run(
      last.msgId,
      last.seq,
      1,
      last.senderUid,
      peer.uid,
      peer.uin,
      last.sendTime,
      encodeRecentPreview(last.text),
      '',
      last.senderNick,
      peer.nick,
      peer.remark,
      pIdx < 2 ? last.sendTime : 0,
      pIdx < 2 ? 1 : 0,
      '',
      peer.remark,
      '',
      1,
      0,
    );
    recentCount += 1;
  }

  msgDb.exec('COMMIT');

  // ---- 5d. 建齐 QQ 原生索引 + WeQ 派生索引（在批量写入后一次性创建更贴近真实 B-tree 与写入速度）----
  msgDb.exec(`
    CREATE INDEX c2c_msg_table_idx40027_40003 ON c2c_msg_table ("40027", "40003");
    CREATE INDEX c2c_msg_table_idx40011_40012_40027 ON c2c_msg_table ("40011", "40012", "40027");
    CREATE INDEX c2c_msg_table_idx40027_40058 ON c2c_msg_table ("40027", "40058");

    CREATE INDEX group_msg_table_idx40027_40003 ON group_msg_table ("40027", "40003");
    CREATE INDEX group_msg_table_idx40011_40012_40027 ON group_msg_table ("40011", "40012", "40027");
    CREATE INDEX group_msg_table_idx40027_40058 ON group_msg_table ("40027", "40058");

    CREATE INDEX recent_contact_v3_table_idx40050 ON recent_contact_v3_table ("40050");
    CREATE INDEX recent_contact_v3_table_idx40010_40050 ON recent_contact_v3_table ("40010", "40050");
  `);

  if (includeAnnualReportIndexes) {
    msgDb.exec(`
      CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table ("40050", "40013");
      CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table ("40050", "40013");
    `);
  }
  if (includeMessageReadIndexes) {
    msgDb.exec(`
      CREATE INDEX weq_read_uid_seq_c2c ON c2c_msg_table ("40021", "40003", "40050", "40001");
    `);
  }
  finalizeDb(msgDb, walMode);

  if (buddyFtsDb) {
    buddyFtsDb.exec(`
      CREATE INDEX buddy_msg_fts_idx40027_40050 ON buddy_msg_fts ("40027", "40050");
      CREATE INDEX buddy_msg_fts_idx40027_40003 ON buddy_msg_fts ("40027", "40003");
      CREATE INDEX buddy_msg_fts_idx40050 ON buddy_msg_fts ("40050");
    `);
    finalizeDb(buddyFtsDb, walMode);
  }
  if (groupFtsDb) {
    groupFtsDb.exec(`
      CREATE INDEX group_msg_fts_idx40027_40050 ON group_msg_fts ("40027", "40050");
      CREATE INDEX group_msg_fts_idx40027_40003 ON group_msg_fts ("40027", "40003");
      CREATE INDEX group_msg_fts_idx40050 ON group_msg_fts ("40050");
    `);
    finalizeDb(groupFtsDb, walMode);
  }

  const hotGroupCodes = groups.slice(0, Math.min(8, groups.length)).map((g) => g.code);
  const hotPeer = c2cPeerPool[0]!;
  const sampleProfileCount = Math.min(200, Math.max(5, Math.floor(people.length * 0.1)));
  const sampleProfileUids = people.slice(0, sampleProfileCount).map((p) => p.uid);

  const fileSizesBytes: Record<string, number> = {
    'nt_msg.db': safeFileSize(paths.msgDb),
    'profile_info.db': safeFileSize(paths.profileDb),
    'group_info.db': safeFileSize(paths.groupInfoDb),
    ...(includeFts
      ? {
          'buddy_msg_fts.db': safeFileSize(paths.buddyFtsDb),
          'group_msg_fts.db': safeFileSize(paths.groupFtsDb),
        }
      : {}),
  };

  const meta: LargeDbMetadata = {
    seed,
    scale,
    selfUid,
    selfUin,
    hotGroupCode: hotGroupCodes[0]!,
    hotGroupCodes,
    hotPeerUid: hotPeer.uid,
    hotPeerSortNo: hotPeer.sortNo,
    hotPeerUin: hotPeer.uin,
    sampleProfileUids,
    sampleProfileUin: people[Math.floor(people.length / 2)]!.uin,
    keywords: {
      common: COMMON_KEYWORD,
      rare: RARE_KEYWORD,
      file: FILE_KEYWORD,
    },
    yearWindow,
    counts: {
      c2cMessages: counts.c2cMessages,
      groupMessages: counts.groupMessages,
      groupSyncPlaceholders,
      buddies: counts.buddies,
      profiles: counts.profiles + 1,
      groups: counts.groups,
      groupMembers: actualGroupMembers,
      recentContacts: recentCount,
      buddyFtsRows,
      groupFtsRows,
    },
    fileSizesBytes,
    generationMs: Math.round((performance.now() - started) * 100) / 100,
  };

  return {
    rootDir,
    ntDbDir,
    paths,
    meta,
    cleanup() {
      closeAllFixtureDbs();
      if (ownedDir) {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  };
}
