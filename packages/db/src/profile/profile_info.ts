/**
 * `profile_info_v6` — Detailed user profiles.
 *
 * 完整 44 列的语义/填充率/未解列见
 * `docs/database/profile_info/profile-info-v6.md`。下面只列 WeQ 实际读取的列。
 *
 * Column map:
 *   1000   uid             (TEXT)
 *   1001   qid             (TEXT)
 *   1002   uin             (INTEGER)
 *   20002  nick            (TEXT)
 *   20004  avatarUrl       (TEXT)
 *   20006  birthYear       (INTEGER)
 *   20007  birthMonth      (INTEGER)
 *   20008  birthDay        (INTEGER)
 *   20009  remark          (TEXT)
 *   20011  signature       (TEXT)
 *   20014  gender          (INTEGER; 1=男 2=女 0=未知 255=保密)
 *   20057  customStatus    (BLOB/Protobuf)
 *   20070  intimacy        (INTEGER; 密友值 / kU64FriendScore)
 *   20072  extRelation     (BLOB/Protobuf)
 *   20083  intimacyScore   (INTEGER; 亲密度 / kU64IntimacyScore, 搜索排序权重)
 *   21000  extInfo         (BLOB/Protobuf; 最大列, 七个 2200x 分块)
 *   24103  age             (INTEGER)
 *   24104  sigUpdateTime   (INTEGER)
 *
 * 注意这张表是**缓存不是名册**：本机 52243 行里好友只有 195 个，其余全是群里见过的
 * 陌生人。判定好友必须查 `buddy_list`，`20072` 非空并不等价于好友。
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  BOT_PROFILE_MARK_WIRE_KEY_HEX,
  BOT_UIN_SQL_RANGES,
  ProtoMsg,
  classifyBotAccount,
  type BotSourceClassification,
} from '@weq/codec';
import { GroupRelationBody } from '@weq/codec/proto/profile/20072';
import { CustomStatusBody } from '@weq/codec/proto/profile/20057';
import { ProfileExtBody } from '@weq/codec/proto/profile/21000';
import type { DatabaseAlgorithms, NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { databaseRequestSignal } from '../query_schedule';
import { QqDb } from '../qq_db';
import type { ProfileTableSchema } from './profile_table';

const relationCodec = new ProtoMsg(GroupRelationBody);
const statusCodec = new ProtoMsg(CustomStatusBody);
const extCodec = new ProtoMsg(ProfileExtBody);

export interface ExtensionRelation {
  preselectedIds: number[];
  displayId?: number;
}

export interface CustomStatus {
  id?: number;
  desc?: string;
}

/** 幸运字符等互动标识皮肤信息（31012 子块）。 */
export interface InteractMarkLuckyWord {
  /** 款名（31012.20606，如 Mangata）。 */
  name?: string;
  /** 图标 URL（31012.20602/20607，缺省回退 31015 smallIcon）。 */
  iconUrl?: string;
}

/** 好友互动标识(pat/spray/friend_tree…)。 */
export interface InteractMark {
  /** 类型名(pat/spray/friend_tree/fire/…)。 */
  type?: string;
  /** 互动标识种类ID(按类型固定, 非用户等级)。 */
  markId?: number;
  /** 小图标 URL。 */
  iconUrl?: string;
  /** 幸运字符皮肤（mysteriousCharacter 等带 31012 的标识）。 */
  luckyWord?: InteractMarkLuckyWord;
}

/** 单项 VIP/特权。 */
export interface Privilege {
  /** 特权业务ID(超会=1, 音乐SVIP=103, 情侣=119…)。 */
  bizId?: number;
  /** 等级(与图标 big_light_N 一致)。 */
  level?: number;
  /** 是否已开通。 */
  opened: boolean;
  /** 图标 URL(gray_N=灰/未开, big_light_N=亮/已开)。 */
  iconUrl?: string;
  /** 跳转 URL。 */
  jumpUrl?: string;
}

/** QQ空间相册照片(含多尺寸完整 URL)。 */
export interface AlbumPhoto {
  /** 照片 hash。 */
  photoId?: string;
  /** 时间(秒)。 */
  time?: number;
  /** 尺寸→URL(1=原图,2=640,3=160,4=100)。 */
  urls: Array<{ size?: number; url?: string }>;
}

/** 21000 列解出的资料扩展信息。 */
export interface ProfileExtInfo {
  /** QQ 好友资料缓存的实际免打扰值；undefined 表示字段缺失或未识别，不证明远端状态。 */
  friendDisturb?: boolean;
  /** 企点主号或员工标记命中；不根据 QQ 号段或昵称推断。 */
  isEnterprise?: boolean;
  interactMarks: InteractMark[];
  privileges: Privilege[];
  /** 教育经历/学校。 */
  school?: string;
  /** 学历。 */
  degree?: string;
  /** 国家。 */
  country?: string;
  /** 省份。 */
  province?: string;
  /** 城市。 */
  city?: string;
  /** 星座(1..12 = 水瓶→摩羯)。 */
  constellation?: number;
  /** 生肖(1..12 = 鼠→猪)。 */
  zodiac?: number;
  /** 血型(0/缺省=未填)。 */
  bloodType?: number;
  /** 职业(0/缺省=未填)。 */
  occupation?: number;
  /** 兴趣标签。 */
  interests: string[];
  /** QQ空间相册。 */
  album: AlbumPhoto[];
  /**
   * 21000 里的 `22007.29100` 机器人标记子块是否存在。
   * 独立于 `botType` 保留，避免子块存在但 `29101` 缺失或写 0 时被静默默认补成第三方。
   */
  botMarkPresent?: boolean;
  /** `21000.22007.29100.29101` 原始数值（含 0 或未识别枚举，不做默认补值）。 */
  rawBotType?: number;
  /**
   * 显式机器人类型（1 = 第三方机器人，2 = AI 智能体 / Adelie AI 机器人）。
   * 仅在 `29101` 显式存在且大于 0 时赋值；缺省或 0 不再静默补成 1。
   */
  botType?: number;
}

export interface UserProfile {
  uid: string;
  qid: string;
  uin: bigint;
  nick: string;
  avatarUrl: string;
  birthYear: number;
  birthMonth: number;
  birthDay: number;
  remark: string;
  signature: string;
  intimacy: number;
  /** 20083 列：QQ 内部亲密度分（kU64IntimacyScore，用于搜索排序权重）。 */
  intimacyScore?: number;
  age: number;
  sigUpdateTime: number;
  isFriend: boolean;
  /** 缺少好友名册的旧备份为 false；不能把未知当成非好友。 */
  friendshipKnown?: boolean;
  gender: number; // 1: male, 2: female, 0: unknown
  customStatus?: CustomStatus;
  extRelation?: ExtensionRelation;
  /** 21000 列 —— VIP/特权、互动标识、教育、所在地、兴趣、相册。 */
  extInfo?: ProfileExtInfo;
  /** 是否机器人（由统一分类器综合 `21000.botMark` 与号段判定）。 */
  isBot: boolean;
  /** 资料层机器人来源分类与完整证据依据。 */
  botClassification?: BotSourceClassification;
}

/** One friend-search hit (buddy_list joined with profile_info_v6). */
export interface FriendSearchHit {
  uid: string;
  uin: string;
  nick: string;
  remark: string;
  avatarUrl: string | null;
}

export interface CachedContactSearchHit extends FriendSearchHit {
  isFriend: boolean;
  /** 20083 列：QQ 内部亲密度分（kU64IntimacyScore，用于联系人搜索排序）。 */
  intimacyScore?: number;
}

export interface ProfileInfoDbOptions {
  dbPath: string;
  key?: string;
  /** Database algorithms (omit for plain decrypted). */
  algo?: DatabaseAlgorithms;
  /** 静态旧备份使用已探测的资料表；在线账号保留默认 v6。 */
  schema?: ProfileTableSchema;
}

const PROFILE_COLUMN_IDS = [
  '1000',
  '1001',
  '1002',
  '20002',
  '20004',
  '20006',
  '20007',
  '20008',
  '20009',
  '20011',
  '20014',
  '20057',
  '20070',
  '20072',
  '24103',
  '24104',
  '21000',
  '20083',
];
const SELECT_COLUMNS = PROFILE_COLUMN_IDS.map((id) => `"${id}"`).join(',');

/** `ProfileInfoDb.botCandidates()` 返回的单条机器人候选记录（含原始 21000 标记与初步分类）。 */
export interface ProfileBotCandidate {
  /** 同一 UID 的历史记录中有不同号码或互斥的资料标记。 */
  identityConflict?: boolean;
  uid: string;
  uin: bigint;
  botMarkPresent: boolean;
  rawBotType?: number;
  isEnterprise: boolean;
  classification: BotSourceClassification;
}

/** `botUids` 里号段预筛的 SQL 片段：`"1002"` 落在任一机器人区间内（单源来自 `@weq/codec`）。 */
const BOT_UIN_RANGE_SQL = BOT_UIN_SQL_RANGES.map(([min, max]) =>
  min === max ? `"1002" = ${min}` : `"1002" BETWEEN ${min} AND ${max}`,
).join(' OR ');

export class ProfileInfoDb {
  get dbPath(): string {
    return this.qq.dbPath;
  }

  private readonly qq: QqDb;
  private readonly table: string;
  private readonly columns?: ReadonlySet<string>;
  private readonly selectColumns: string;

  constructor(nt: NtHelperBinding, opts: ProfileInfoDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
    this.table = opts.schema?.table ?? 'profile_info_v6';
    if (!/^profile_info_v\d+$/.test(this.table)) throw new Error('不支持的 QQ 资料表名');
    this.columns = opts.schema?.columns;
    this.selectColumns = this.columns
      ? PROFILE_COLUMN_IDS.map((id) => this.column(id)).join(',')
      : SELECT_COLUMNS;
  }

  private column(id: string, alias?: string): string {
    return this.columns && !this.columns.has(id) ? 'NULL' : `${alias ? `${alias}.` : ''}"${id}"`;
  }

  private async intimacyScoreColumn(alias?: string): Promise<string> {
    if (this.columns) return this.columns.has('20083') ? this.column('20083', alias) : 'NULL';
    const columns = await this.qq.tableColumns(this.table);
    return columns.has('20083') ? `${alias ? `${alias}.` : ''}"20083"` : 'NULL';
  }

  private async profileColumns(): Promise<string> {
    const columns = await this.qq.tableColumns('buddy_list');
    const friendship = columns.has('1000')
      ? `EXISTS(SELECT 1 FROM buddy_list b WHERE b."1000" = ${this.table}."1000")`
      : 'NULL';
    return `${this.selectColumns},${friendship}`;
  }

  /**
   * Get profile by UID.
   */
  async getProfile(uid: string): Promise<UserProfile | null> {
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} WHERE "1000" = ? LIMIT 1`,
      [uid],
    );
    if (rows.length === 0) return null;
    return rowToProfile(rows[0]!);
  }

  /**
   * Get profile by UIN.
   */
  async getProfileByUin(uin: bigint): Promise<UserProfile | null> {
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} WHERE "1002" = ? LIMIT 1`,
      [uin],
    );
    if (rows.length === 0) return null;
    return rowToProfile(rows[0]!);
  }

  /**
   * Batch-resolve nicknames by uid in one query. Returns a uid→nick map for the
   * uids that have a cached profile (missing/empty ones are simply absent).
   * Only reads uid + nick — cheap enough to call per search result set.
   */
  async nicksByUids(uids: string[]): Promise<Record<string, string>> {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (unique.length === 0) return {};
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT "1000","20002" FROM ${this.table} WHERE "1000" IN (${placeholders})`,
      unique,
    );
    const out: Record<string, string> = {};
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      const nick = String(row[1] ?? '');
      if (uid && nick) out[uid] = nick;
    }
    return out;
  }

  /** 只读取空间缺少的昵称列，并把所有号码交给同一次资料库读取。 */
  async nicksByUins(uins: readonly bigint[]): Promise<Record<string, string>> {
    const unique = [...new Set(uins.filter((uin) => uin > 0n && BigInt.asIntN(64, uin) === uin))];
    if (!unique.length) return {};
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT "1002","20002" FROM ${this.table} WHERE "1002" IN (${placeholders})`,
      unique,
    );
    const out: Record<string, string> = {};
    for (const [uin, value] of rows) {
      const nick = String(value ?? '').trim();
      if (nick && uin != null) out[String(uin)] ??= nick;
    }
    return out;
  }

  /** 按 uin 批量读取 uid、昵称和备注（去重分批，避免触发 SQLite 参数上限）。 */
  async namesByUins(
    uins: readonly bigint[],
  ): Promise<Record<string, { uid: string; nick: string; remark: string }>> {
    const unique = [...new Set(uins.filter((uin) => uin > 0n && BigInt.asIntN(64, uin) === uin))];
    if (!unique.length) return {};
    const selected = ['1002', '1000', '20002', '20009'].map((id) => this.column(id)).join(',');
    const out: Record<string, { uid: string; nick: string; remark: string }> = {};
    const chunkSize = 400;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.qq.query(
        `SELECT ${selected} FROM ${this.table} WHERE "1002" IN (${placeholders})`,
        chunk,
      );
      for (const [uin, uid, nick, remark] of rows) {
        if (uin == null) continue;
        const key = String(uin);
        const next = {
          uid: String(uid ?? '').trim(),
          nick: String(nick ?? '').trim(),
          remark: String(remark ?? '').trim(),
        };
        const prev = out[key];
        out[key] = prev
          ? {
              uid: prev.uid || next.uid,
              nick: prev.nick || next.nick,
              remark: prev.remark || next.remark,
            }
          : next;
      }
    }
    return out;
  }

  /** 群成员排序同时取号码校验身份，仍不读取资料大字段。 */
  async memberNamesByUids(uids: readonly string[]) {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (!unique.length) return [];
    const selected = ['1000', '1002', '20002', '20009'].map((id) => this.column(id)).join(',');
    const out: Array<{ uid: string; uin: bigint; nick: string; remark: string }> = [];
    const chunkSize = 400;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const rows = await this.qq.query(
        `SELECT ${selected} FROM ${this.table} WHERE "1000" IN (${chunk.map(() => '?').join(',')})`,
        chunk,
      );
      for (const [uid, uin, nick, remark] of rows) {
        out.push({
          uid: String(uid ?? ''),
          uin: toBigint(uin),
          nick: String(nick ?? ''),
          remark: String(remark ?? ''),
        });
      }
    }
    return out;
  }

  /**
   * Batch-resolve full profiles by uid in one query. Returns the profiles for
   * the uids that have a cached row (missing ones are simply absent — no null
   * placeholders). Lets the renderer fill many buddy / notify profiles without
   * issuing one query per uid.
   */
  async profilesByUids(uids: string[]): Promise<UserProfile[]> {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} WHERE "1000" IN (${placeholders})`,
      unique,
    );
    return rows.map(rowToProfile);
  }

  /**
   * Search FRIENDS by uin or nickname. The friend set is `buddy_list` (small),
   * so we join it to `profile_info_v6` on the uid PRIMARY KEY instead of
   * scanning the whole 50k-row profile cache — the JOIN is indexed and only the
   * friend rows are scanned. uin is matched as a substring of the numeric
   * column; nick with a LIKE substring match.
   */
  async searchFriends(
    keyword: string,
    limit = 20,
    offset = 0,
  ): Promise<{ items: FriendSearchHit[]; total: number }> {
    const needle = keyword.trim();
    if (!needle) return { items: [], total: 0 };
    const like = `%${escapeLike(needle)}%`;
    const where = `CAST(b."1002" AS TEXT) LIKE ? ESCAPE '\\' OR p."20002" LIKE ? ESCAPE '\\'`;
    const [countRows, rows] = await Promise.all([
      this.qq.query(
        `SELECT COUNT(*) FROM buddy_list b
         LEFT JOIN ${this.table} p ON b."1000" = p."1000"
         WHERE ${where}`,
        [like, like],
      ),
      this.qq.query(
        `SELECT b."1000", b."1002", p."20002", ${this.column('20009', 'p')}, ${this.column('20004', 'p')}
         FROM buddy_list b
         LEFT JOIN ${this.table} p ON b."1000" = p."1000"
         WHERE ${where}
         ORDER BY CASE
           WHEN CAST(b."1002" AS TEXT) = ? OR p."20002" = ? COLLATE NOCASE THEN 0
           WHEN CAST(b."1002" AS TEXT) LIKE ? ESCAPE '\\' OR p."20002" LIKE ? ESCAPE '\\' THEN 1
           ELSE 2 END, b."1000" ASC
         LIMIT ? OFFSET ?`,
        [
          like,
          like,
          needle,
          needle,
          `${escapeLike(needle)}%`,
          `${escapeLike(needle)}%`,
          BigInt(limit),
          BigInt(offset),
        ],
      ),
    ]);
    return {
      items: rows.map(rowToFriendSearchHit),
      total: Number(countRows[0]?.[0] ?? 0),
    };
  }

  /** 选择器的拼音候选只查通讯录好友，避免读取其他人留在资料库里的历史资料。 */
  async listFriendNameCandidates(limit: number): Promise<FriendSearchHit[]> {
    const rows = await this.qq.query(
      `SELECT b."1000", b."1002", p."20002", ${this.column('20009', 'p')}, ${this.column('20004', 'p')}
       FROM buddy_list b LEFT JOIN ${this.table} p ON b."1000" = p."1000"
       ORDER BY b."1000" LIMIT ?`,
      [BigInt(limit)],
    );
    return rows.map(rowToFriendSearchHit);
  }

  /** 搜索通讯录与全部本地资料缓存；缓存存在不证明仍是好友或曾经是好友。 */
  async searchContacts(
    keyword: string,
    includePinyinCandidates = false,
  ): Promise<CachedContactSearchHit[]> {
    const needle = keyword.trim();
    if (!needle) return [];
    const like = `%${escapeLike(needle)}%`;
    const intimacyCol = await this.intimacyScoreColumn('p');
    const rows = await this.qq.query(
      `WITH people AS (
        SELECT p."1000" AS uid, COALESCE(NULLIF(${this.column('1002', 'p')}, 0), b."1002") AS uin,
          p."20002" AS nick, ${this.column('20009', 'p')} AS remark,
          ${this.column('20004', 'p')} AS avatar, b."1000" IS NOT NULL AS friend,
          COALESCE(${intimacyCol}, 0) AS intimacy_score
        FROM ${this.table} p LEFT JOIN buddy_list b ON b."1000" = p."1000"
        UNION ALL
        SELECT b."1000", b."1002", '', '', NULL, 1, 0 FROM buddy_list b
        WHERE NOT EXISTS (SELECT 1 FROM ${this.table} p WHERE p."1000" = b."1000")
      ) SELECT uid, uin, nick, remark, avatar, friend, intimacy_score FROM people
      WHERE uid LIKE ? ESCAPE '\\' OR CAST(uin AS TEXT) LIKE ? ESCAPE '\\'
        OR nick LIKE ? ESCAPE '\\' OR remark LIKE ? ESCAPE '\\'
        ${includePinyinCandidates ? "OR (friend AND (nick <> '' OR remark <> ''))" : ''}
      ORDER BY uid, uin`,
      [like, like, like, like],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: String(row[1] ?? ''),
      nick: String(row[2] ?? ''),
      remark: String(row[3] ?? ''),
      avatarUrl: String(row[4] ?? '') || null,
      isFriend: Number(row[5]) === 1,
      intimacyScore: Number(row[6] ?? 0),
    }));
  }

  /**
   * List ALL friends (the authoritative buddy_list) joined with their profile
   * intimacy, ordered 密友值高→低. Single paginated query backing the "好友密友值
   * 排行" lightbox (infinite-scroll). buddy_list and profile_info_v6 share one
   * db file, so this is a plain JOIN — every friend is included, even those with
   * 0/unknown intimacy (COALESCE sorts them to the bottom). Tie-break by uid so
   * pagination stays stable when many friends share intimacy 0.
   */
  async listFriendsByIntimacy(
    limit = 100,
    offset = 0,
  ): Promise<Array<{ uid: string; uin: string; nick: string; remark: string; intimacy: number }>> {
    const rows = await this.qq.query(
      `SELECT b."1000", b."1002", p."20002", ${this.column('20009', 'p')}, ${this.column('20070', 'p')}
       FROM buddy_list b
       LEFT JOIN ${this.table} p ON b."1000" = p."1000"
       ORDER BY COALESCE(${this.column('20070', 'p')}, 0) DESC, b."1000" ASC
       LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: row[1] === null || row[1] === undefined ? '' : String(row[1]),
      nick: String(row[2] ?? ''),
      remark: String(row[3] ?? ''),
      intimacy: Number(row[4] ?? 0),
    }));
  }

  /** 仅补查存在本群或单条确证的发送者，避免全表读取资料正文。 */
  async botProfileIdentities(uids: readonly string[]) {
    const out = new Map<string, { uin: bigint; identityConflict: boolean }>();
    if (!uids.length) return out;
    const columns = this.columns ?? (await this.qq.tableColumns(this.table));
    if (!columns.has('1000') || !columns.has('1002')) return out;
    const rows = await this.qq.query(
      `SELECT "1000", MIN(CAST("1002" AS INTEGER)), MAX(CAST("1002" AS INTEGER))
         FROM ${this.table}
         WHERE "1000" IN (SELECT value FROM json_each(?)) AND CAST("1002" AS INTEGER) > 0
         GROUP BY "1000"`,
      [JSON.stringify(uids)],
    );
    for (const [uid, min, max] of rows) {
      const uin = toBigint(min);
      out.set(String(uid), { uin, identityConflict: uin !== toBigint(max) });
    }
    return out;
  }

  /**
   * 扫描 `profile_info_v6` 中命中机器人号段或 `21000.22007.29100` 的候选记录，
   * 保留原始 `botMarkPresent` / `rawBotType`（不做默认补值）与初步分类依据，
   * 供服务层进一步与群成员字段及消息证据融合。
   */
  async botCandidates(
    options: { requireMarkerColumn?: boolean } = {},
  ): Promise<ProfileBotCandidate[]> {
    const columns = this.columns ?? (await this.qq.tableColumns(this.table));
    if (options.requireMarkerColumn && !columns.has('21000'))
      throw new Error('当前资料库没有机器人标记列');
    const ext = columns.has('21000') ? this.column('21000') : 'NULL';
    const marked = `instr(${ext}, x'${BOT_PROFILE_MARK_WIRE_KEY_HEX}') > 0`;
    // 先按号段和标记筛 UID，再核对该 UID 的其余记录。未标记的旧号码也能否决误配。
    const rows = await this.qq.query(
      `SELECT "1000", "1002", CASE WHEN ${marked} THEN ${ext} END
         FROM ${this.table}
         WHERE "1000" IN (SELECT "1000" FROM ${this.table} WHERE ${BOT_UIN_RANGE_SQL} OR ${marked})`,
    );
    const unique = new Map<string, Omit<ProfileBotCandidate, 'classification'>>();
    const signal = databaseRequestSignal();
    let processed = 0;
    let deadline = performance.now() + 8;
    for (const row of rows) {
      if ((++processed & 31) === 0 && performance.now() >= deadline) {
        await yieldToEventLoop(undefined, { signal });
        deadline = performance.now() + 8;
      }
      const uid = String(row[0] ?? '');
      if (!uid) continue;
      const uin = toBigint(row[1]);
      const parsed = parseBotMarkSummary(row[2]);
      const existing = unique.get(uid);
      if (!existing) {
        unique.set(uid, { uid, uin, ...parsed });
        continue;
      }
      if (
        (uin > 0n && existing.uin > 0n && existing.uin !== uin) ||
        (existing.rawBotType !== undefined &&
          parsed.rawBotType !== undefined &&
          existing.rawBotType !== parsed.rawBotType)
      )
        existing.identityConflict = true;
      if (existing.uin <= 0n) existing.uin = uin;
      existing.botMarkPresent ||= parsed.botMarkPresent;
      existing.isEnterprise ||= parsed.isEnterprise;
      if (parsed.rawBotType !== undefined) existing.rawBotType ??= parsed.rawBotType;
    }
    const out: ProfileBotCandidate[] = [];
    for (const profile of unique.values()) {
      const classification = classifyBotAccount({ profile });
      if (classification.isBot) out.push({ ...profile, classification });
    }
    return out;
  }

  /**
   * The uids of every bot this account has ever cached a profile for.
   *
   * Two cheap prefilters, OR-ed together:
   *  - `instr("21000", x'E29A0E')` — `x'E29A0E'` is the wire key of tag 29100
   *    (29100<<3 | 2), so SQLite only has to decode the handful of 21000 blobs
   *    that contain those bytes (on a 52k-row table that's ~25 ms versus
   *    decoding every blob);
   *  - `"1002"` in a known bot uin range — hits `profile_info_v6_idx1002` and
   *    catches bots whose 21000 has no botMark yet (see `BOT_UIN_RANGE_RULES`).
   * Callers cache the result per account and use it to mark bots in member /
   * contact / conversation lists.
   */
  async botUids(): Promise<Set<string>> {
    const candidates = await this.botCandidates();
    return new Set(candidates.filter((item) => !item.identityConflict).map((item) => item.uid));
  }

  /**
   * List all cached profiles.
   */
  async listProfiles(limit = 100, offset = 0): Promise<UserProfile[]> {
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return rows.map(rowToProfile);
  }

  /**
   * uid for one QQ number, read from `profile_info_v6`.
   *
   * **The only reliable local source for one's own uid**: the account's own row
   * is never in `nt_uid_mapping_table` (that table lists peers you have
   * interacted with, not the owner), so `uidMap.uidByUin(selfUin)` can never
   * find it. See `AccountSession.selfUid`.
   *
   * One uin can have several rows — QQ keeps superseded uids around with a NULL
   * nick / NULL `20003`. Prefer the live one: non-empty nick first, then newest
   * `20003`. The ORDER BY matters; a bare `LIMIT 1` picks arbitrarily.
   */
  async getUidByUin(uin: bigint): Promise<string> {
    const rows = await this.qq.query(
      `SELECT "1000" FROM ${this.table}
       WHERE "1002" = ? AND "1000" IS NOT NULL AND "1000" <> ''
       ORDER BY ("20002" IS NULL OR "20002" = '') ASC, ${this.column('20003')} DESC
       LIMIT 1`,
      [uin],
    );
    return String(rows[0]?.[0] ?? '');
  }

  close(): void {
    this.qq.close();
  }
}

function rowToProfile(row: SqlRow): UserProfile {
  const genderRaw = row[10];
  const statusBlob = row[11];
  const intimacyRaw = row[12];
  const relationBlob = row[13];
  const ageRaw = row[14];
  const sigUpdateTimeRaw = row[15];

  const intimacyScoreRaw = row[17];
  const friendshipKnown = row[18] !== null && row[18] !== undefined;
  const isFriend = friendshipKnown && Number(row[18]) === 1;

  let gender = 0;
  const genderNum = genderRaw !== null && genderRaw !== undefined ? Number(genderRaw) : 0;
  if (genderNum === 1 || genderNum === 2) {
    gender = genderNum;
  }

  let customStatus: CustomStatus | undefined;
  if (statusBlob instanceof Uint8Array) {
    try {
      const decoded = statusCodec.decode(statusBlob);
      if (decoded.status) {
        customStatus = {
          id: decoded.status.id,
          desc: decoded.status.desc,
        };
      }
    } catch {}
  }

  let extRelation: ExtensionRelation | undefined;
  if (relationBlob instanceof Uint8Array) {
    try {
      const decoded = relationCodec.decode(relationBlob);
      if (decoded.relation) {
        extRelation = {
          preselectedIds: decoded.relation.preselectedIds ?? [],
          displayId: decoded.relation.displayId,
        };
      }
    } catch {}
  }

  const extInfo = parseExtInfo(row[16]);
  const uid = String(row[0] ?? '');
  const uin = toBigint(row[2]);
  const botClassification = classifyBotAccount({
    profile: {
      uid,
      uin,
      botMarkPresent: extInfo?.botMarkPresent === true,
      rawBotType: extInfo?.rawBotType,
      isEnterprise: extInfo?.isEnterprise === true,
    },
  });

  return {
    uid,
    qid: String(row[1] ?? ''),
    uin,
    nick: String(row[3] ?? ''),
    avatarUrl: String(row[4] ?? ''),
    birthYear: Number(row[5] ?? 0),
    birthMonth: Number(row[6] ?? 0),
    birthDay: Number(row[7] ?? 0),
    remark: String(row[8] ?? ''),
    signature: String(row[9] ?? ''),
    gender,
    intimacy: Number(intimacyRaw ?? 0),
    intimacyScore: Number(intimacyScoreRaw ?? 0),
    age: Number(ageRaw ?? 0),
    sigUpdateTime: Number(sigUpdateTimeRaw ?? 0),
    isFriend,
    friendshipKnown,
    customStatus,
    extRelation,
    extInfo,
    isBot: botClassification.isBot,
    botClassification,
  };
}

/** 轻量读取 21000 中的 botMark 与企点标记，保留缺失与 0 值不做默认补值。 */
function parseBotMarkSummary(blob: SqlValue | undefined): {
  botMarkPresent: boolean;
  rawBotType?: number;
  isEnterprise: boolean;
} {
  if (!(blob instanceof Uint8Array) || blob.byteLength === 0) {
    return { botMarkPresent: false, isEnterprise: false };
  }
  try {
    const ext = extCodec.decode(blob).ext;
    const mark = ext?.miscFlags?.botMark;
    const isEnterprise = [
      ext?.buddySettings?.qidianMasterFlag,
      ext?.buddySettings?.qidianCrewFlag,
      ext?.buddySettings?.qidianCrewFlag2,
    ].some((value) => (value ?? 0) > 0);
    return {
      botMarkPresent: mark !== undefined,
      ...(mark?.botType !== undefined ? { rawBotType: mark.botType } : {}),
      isEnterprise,
    };
  } catch {
    return { botMarkPresent: false, isEnterprise: false };
  }
}

/** 解析 21000 列 → 结构化扩展信息(全空则返回 undefined)。 */
function parseExtInfo(blob: SqlValue | undefined): ProfileExtInfo | undefined {
  if (!(blob instanceof Uint8Array)) return undefined;
  let ext: ReturnType<typeof extCodec.decode>['ext'];
  try {
    ext = extCodec.decode(blob).ext;
  } catch {
    return undefined;
  }
  if (!ext) return undefined;

  const interactMarks: InteractMark[] = (ext.interactMarks?.marks ?? []).map((m) => {
    const skin = m.skin;
    const luckyWordName = skin?.name?.trim() || undefined;
    const luckyWordIcon = skin?.imageUrl || skin?.iconUrl || undefined;
    return {
      type: m.type,
      markId: m.markId,
      iconUrl: m.smallIcon,
      ...(luckyWordName || luckyWordIcon
        ? {
            luckyWord: {
              ...(luckyWordName ? { name: luckyWordName } : {}),
              ...(luckyWordIcon ? { iconUrl: luckyWordIcon } : {}),
            },
          }
        : {}),
    };
  });

  const container = ext.privilege?.container;
  const privileges: Privilege[] = [
    ...(container?.opened ?? []).map((p) => toPrivilege(p, true)),
    ...(container?.unopened ?? []).map((p) => toPrivilege(p, false)),
  ];

  const interests = ext.extInfo?.interests?.tags ?? [];

  const album: AlbumPhoto[] = (ext.album?.container?.photos ?? []).map((ph) => ({
    photoId: ph.photoId,
    time: ph.time,
    urls: (ph.sizes ?? []).map((s) => ({ size: s.size, url: s.url })),
  }));

  const info: ProfileExtInfo = {
    isEnterprise:
      [
        ext.buddySettings?.qidianMasterFlag,
        ext.buddySettings?.qidianCrewFlag,
        ext.buddySettings?.qidianCrewFlag2,
      ].some((value) => (value ?? 0) > 0) || undefined,
    friendDisturb:
      ext.buddySettings?.messageDisturb === 1
        ? true
        : ext.buddySettings?.messageDisturb === 0
          ? false
          : undefined,
    interactMarks,
    privileges,
    school: ext.extInfo?.school || undefined,
    degree: ext.extInfo?.degree || undefined,
    country: ext.extInfo?.country || undefined,
    province: ext.extInfo?.province || undefined,
    city: ext.extInfo?.city || undefined,
    constellation: ext.extInfo?.constellation || undefined,
    zodiac: ext.extInfo?.zodiac || undefined,
    bloodType: ext.extInfo?.bloodType || undefined,
    occupation: ext.extInfo?.occupation || undefined,
    interests,
    album,
    botMarkPresent: ext.miscFlags?.botMark !== undefined || undefined,
    rawBotType: ext.miscFlags?.botMark?.botType,
    botType:
      ext.miscFlags?.botMark &&
      ext.miscFlags.botMark.botType !== undefined &&
      ext.miscFlags.botMark.botType > 0
        ? ext.miscFlags.botMark.botType
        : undefined,
  };

  // 全空则不占位
  const empty =
    !info.isEnterprise &&
    info.friendDisturb === undefined &&
    interactMarks.length === 0 &&
    privileges.length === 0 &&
    !info.school &&
    !info.degree &&
    !info.country &&
    !info.province &&
    !info.city &&
    !info.constellation &&
    !info.zodiac &&
    !info.bloodType &&
    !info.occupation &&
    interests.length === 0 &&
    album.length === 0 &&
    !info.botMarkPresent &&
    info.botType === undefined;
  return empty ? undefined : info;
}

function toPrivilege(
  p: { bizId?: number; level?: number; iconUrl?: string; iconUrlAlt?: string; jumpUrl?: string },
  opened: boolean,
): Privilege {
  return {
    bizId: p.bizId,
    level: p.level,
    opened,
    iconUrl: p.iconUrl || p.iconUrlAlt || undefined,
    jumpUrl: p.jumpUrl,
  };
}

function toBigint(v: SqlValue | undefined): bigint {
  if (v === undefined || v === null) return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  if (typeof v === 'string' && v !== '') return BigInt(v);
  return 0n;
}

function rowToFriendSearchHit(row: SqlRow): FriendSearchHit {
  return {
    uid: String(row[0] ?? ''),
    uin: String(row[1] ?? ''),
    nick: String(row[2] ?? ''),
    remark: String(row[3] ?? ''),
    avatarUrl: String(row[4] ?? '') || null,
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
