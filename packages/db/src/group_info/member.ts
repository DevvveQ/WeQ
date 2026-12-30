/**
 * `group_member3` — Group membership records.
 *
 * Column map（经 macOS `wrapper.node` 与 `0xFE7_3` / `0x899` 对齐）：
 *   60001  groupCode               (INTEGER)
 *   1000   uid                     (TEXT)    - NT UID
 *   1002   uin                     (INTEGER) - QQ Number
 *   20002  nick                    (TEXT)    - Global QQ nickname
 *   64002  memberCardType          (INTEGER)
 *   64003  card                    (TEXT)    - Group-specific nickname (MemberCardName)
 *   64004  memberHonor             (BLOB)    - `0xFE7_3` tag 12 原样 PB：`tag 1` 群荣誉 ID 列表、`tag 2` 群等级
 *   64005  memberShowFlag          (INTEGER) - 群级展示开关
 *   64006  memberShowNewFlag       (INTEGER) - 群级展示开关（新）
 *   64007  joinTime                (INTEGER) - MemberJoinTime
 *   64008  lastSpeakTime           (INTEGER) - MemberLastSpeakTime
 *   64009  muteUntil               (INTEGER) - MemberShutUpTime
 *   64010  adminFlag               (INTEGER) - MemberFlag (`0xFE7_3` tag 103)
 *   64011  memberFlagEx            (INTEGER) - MemberFlagEx（按群活跃/互动位掩码，非违规标记）
 *   64012  memberMobileFlag        (INTEGER) - MemberMobileFlag（非违规标记）
 *   64013  memberFlagEx2           (INTEGER) - MemberFlagEx2
 *   64015  memberUpdateTime        (INTEGER) - 毫秒级缓存刷新时间戳
 *   64016  memberFlag              (INTEGER) - DeleteFlag (0 or NULL: active member, 1: left)
 *   64017  privilege               (INTEGER) - MemberPrivilege (1: owner, 2: admin, 0: member)
 *   64018  specialConcerned        (INTEGER) - SpecialConcerned (1: default, 2: 群内特别关注)
 *   64020  globalGroupLevel        (INTEGER) - 原群魅力等级（协议名 globalGroupLevel，`0..11`，约 2022 年后停更冻结）
 *   64021  globalGroupPoint        (INTEGER) - 原群魅力积分（协议名 globalGroupPoint，历史冻结值）
 *   64022  titleDisplay            (INTEGER) - memberTitleId，见下方说明
 *   64023  customTitle             (TEXT)    - memberSpecialTitle
 *   64024  specialTitleExpireTime  (INTEGER) - 专属头衔到期时间戳 (0 / 4294967295 永久)
 *   64025  userShowFlag            (INTEGER) - userShowFlag
 *   64026  userShowFlagNew         (INTEGER) - userShowFlagNew
 *   64027  mssVipType              (INTEGER) - mssVipType
 *   64028  bigClubFlag             (INTEGER) - bigClubFlag
 *   64029  autoRemark              (TEXT)    - 好友备注（无备注回落昵称快照）
 *   64030  creditLevel             (INTEGER) - creditLevel
 *   64031  specialShield           (INTEGER) - SpecialShield（群内屏蔽发言）
 *   64034  memberRealLevel         (INTEGER) - 真实群等级
 *   64035  memberLevel             (INTEGER) - 展示群等级（官方机器人 310 为 NULL）
 *
 * `64022` 是 QQ 自己的「这个人在群里该显示哪类头衔」配置：
 *   - `300`/`301` 强制显示群主 / 管理员，忽略专属头衔；
 *   - `310` 是官方机器人（如 Q 群管家 / 小冰），中性微标展示；
 *   - `332`–`335` 是校园身份（班主任 / 老师 / 家长 / 学生），同样忽略专属头衔；
 *   - 其余 `3xx` 未识别，行为上等同「只显示等级头衔」；
 *   - `10000` 以上（`10315` 是默认值）与缺失值走自动：专属 > 群主/管理员 > 等级。
 * 这里只保留原始数字，语义由渲染层的 `groupTitleDisplay` 解释，避免把这份
 * 经验规则散进查询层。
 */

import type { DatabaseAlgorithms, NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { compilePinyinText, createPinyinMatcher } from '@weq/codec/pinyin-search';
import { QqDb } from '../qq_db';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  databaseRequestSignal,
  measureMessageWork,
  withDatabaseReadBudget,
} from '../query_schedule';

/**
 * 解码 `group_member3.64004`（`MemberHonor`，即 `0xFE7_3` tag 12 `MEMBER_LIST_LEVEL`）中的群荣誉 ID 列表。
 * 只读取 `tag 1`（repeated uint32，兼容 varint 与 packed 形态），损坏或非二进制数据安全返回空数组。
 */
export function decodeMemberHonorIds(raw: unknown): number[] {
  if (!(raw instanceof Uint8Array) || raw.length === 0) return [];
  const ids: number[] = [];
  const seen = new Set<number>();
  let offset = 0;

  const readVarint = (): number | null => {
    let value = 0;
    let shift = 0;
    while (offset < raw.length && shift <= 35) {
      const byte = raw[offset++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
    return null;
  };

  const pushId = (id: number) => {
    if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };

  while (offset < raw.length) {
    const key = readVarint();
    if (key === null) break;
    const tag = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      const value = readVarint();
      if (value === null) break;
      if (tag === 1) pushId(value);
    } else if (wire === 2) {
      const len = readVarint();
      if (len === null || len < 0 || offset + len > raw.length) break;
      const end = offset + len;
      if (tag === 1) {
        while (offset < end) {
          const value = readVarint();
          if (value === null) break;
          pushId(value);
        }
      }
      offset = end;
    } else if (wire === 1) {
      if (offset + 8 > raw.length) break;
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > raw.length) break;
      offset += 4;
    } else {
      break;
    }
  }
  return ids;
}

export interface GroupMember {
  groupCode: bigint;
  uid: string;
  uin: bigint;
  card: string;
  nick: string;
  joinTime: number;
  lastSpeakTime: number;
  muteUntil: number;
  adminFlag: number;
  memberFlag: number;
  /** `64022` 原始值；`null` = 本库没有该列或该行未写入，按自动策略展示。 */
  titleDisplay: number | null;
  customTitle: string;
  memberLevel: number;
  /** `64004` 解出的群荣誉 ID 列表（无荣誉或旧库缺列时省略）。 */
  honorIds?: number[];
  /** `64017`（`MemberPrivilege`：`1` 群主 / `2` 管理员 / `0` 普通成员）。 */
  privilege?: number;
  /** `64018`（`SpecialConcerned`：`2` = 群内特别关注）。 */
  specialConcerned?: number;
  /** `64031`（`SpecialShield`：群内屏蔽发言）。 */
  specialShield?: number;
  /** `64020`（`globalGroupLevel`：原群魅力等级 `0..11`，约 2022 年后停更冻结）。 */
  globalGroupLevel?: number;
  /** `64021`（`globalGroupPoint`：原群魅力积分，历史冻结值）。 */
  globalGroupPoint?: number;
  /** `64024`（`specialTitleExpireTime`：专属头衔到期时间戳，`4294967295` 永久）。 */
  specialTitleExpireTime?: number;
  /** `64027`（`mssVipType`：官方机器人伴随字段常为 1，但普通会员也可能为 1）。 */
  mssVipType?: number;
  /** `64029`（`autoRemark`：好友备注，无备注时回落昵称快照）。 */
  autoRemark?: string;
  /** `64034`（`memberRealLevel`：真实群等级）。 */
  memberRealLevel?: number;
}

/** 供机器人来源分类器跨群核验的精简群成员字段。 */
export interface GroupMemberBotSignal {
  groupCode: string;
  uid: string;
  uin: string;
  titleDisplay: number | null;
  mssVipType: number | null;
  globalGroupLevel: number | null;
  memberLevel: number | null;
  memberLevelNull: boolean;
  privilege: number | null;
}

/** 跨群聚合的单个账号原群魅力记录（`64020` / `64021`）。 */
export interface GlobalGroupCharmRecord {
  /** `64020`（`globalGroupLevel`：原群魅力等级 `0..11`，仅在有效非全零时提供）。 */
  level?: number;
  /** `64021`（`globalGroupPoint`：原群魅力积分，非负整数，仅在有效非全零时提供）。 */
  point?: number;
}

/** One group-member search hit (across all groups). */
export interface GroupMemberSearchHit {
  /** Group code (60001) of the group the member was found in. */
  groupCode: string;
  uid: string;
  uin: string;
  nick: string;
  card: string;
}

export interface GroupMemberDbOptions {
  dbPath: string;
  key?: string;
  /** Database algorithms (omit for plain decrypted). */
  algo?: DatabaseAlgorithms;
}

const MEMBER_COLUMNS = [
  '60001',
  '1000',
  '1002',
  '64003',
  '20002',
  '64007',
  '64008',
  '64009',
  '64010',
  '64016',
  '64022',
  '64023',
  '64035',
  '64004',
  '64017',
  '64018',
  '64031',
  '64020',
  '64021',
  '64024',
  '64027',
  '64029',
  '64034',
];
const OPTIONAL_MEMBER_COLUMNS = new Set([
  '64022',
  '64023',
  '64035',
  '64004',
  '64017',
  '64018',
  '64031',
  '64020',
  '64021',
  '64024',
  '64027',
  '64029',
  '64034',
]);
const MEMBERSHIP_GROUP_BATCH = 16;
type MembershipSnapshot = Map<string, { total: number; friends: Set<string> }>;
const ACTIVE_MEMBERSHIP = `("64016" = 0 OR "64016" IS NULL)`;
const MEMBERSHIP_SUMMARY_SQL = `SELECT "60001",
    COUNT(DISTINCT "1000" COLLATE BINARY) FILTER (WHERE ${ACTIVE_MEMBERSHIP}),
    json_group_array(DISTINCT "1000" COLLATE BINARY) FILTER (
      WHERE ${ACTIVE_MEMBERSHIP} AND "1000" COLLATE BINARY IN (SELECT value FROM json_each(?))
    ),
    COUNT(*) FILTER (WHERE typeof("64016") NOT IN ('integer', 'real', 'null'))
  FROM group_member3
  WHERE "60001" IN (SELECT value FROM json_each(?))
    AND typeof("1000") = 'text' AND "1000" GLOB 'u_?*'
    AND "1000" NOT GLOB '*[^A-Za-z0-9_-]*' AND instr("1000", char(0)) = 0
  GROUP BY "60001"`;
function membershipQueryTimedOut(error: unknown): boolean {
  return error instanceof Error && error.message.includes('database_query_execution_timeout');
}

export class GroupMemberDb {
  get dbPath(): string {
    return this.qq.dbPath;
  }
  private readonly qq: QqDb;

  constructor(nt: NtHelperBinding, opts: GroupMemberDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
  }

  private getColumns(): Promise<ReadonlySet<string>> {
    return this.qq.tableColumns('group_member3');
  }

  private async selectColumns(alias = 'group_member3'): Promise<string> {
    const columns = await this.getColumns();
    return MEMBER_COLUMNS.map((column) =>
      OPTIONAL_MEMBER_COLUMNS.has(column) && !columns.has(column) ? 'NULL' : `${alias}."${column}"`,
    ).join(',');
  }

  private async levelColumn(): Promise<string> {
    return (await this.getColumns()).has('64035') ? '"64035"' : 'NULL';
  }

  /** 联系人校准只读取有效成员总数与好友交集，不加载昵称、等级等整份成员资料。 */
  async contactMembershipSnapshot(
    friendUids: string[],
    groupCodes?: readonly string[],
  ): Promise<MembershipSnapshot> {
    const groups = groupCodes ? new Set(groupCodes) : undefined;
    return measureMessageWork(this.dbPath, 'contactMembership', async () => {
      if (groups && !groups.size) return new Map();
      const friends = new Set(friendUids.filter(Boolean));
      if (groups && (await this.qq.hasLeadingIndex('group_member3', '60001')))
        return this.readIndexedMembershipSnapshot(friends, groups);
      return this.readContactMembershipSnapshot(friends, groups);
    });
  }

  private async readIndexedMembershipSnapshot(
    friends: ReadonlySet<string>,
    groups: ReadonlySet<string>,
  ): Promise<MembershipSnapshot> {
    const result: MembershipSnapshot = new Map();
    const fallback = new Set<string>();
    const codes = [...groups];
    const friendList = JSON.stringify([...friends]);
    let batchSize = MEMBERSHIP_GROUP_BATCH;
    for (let offset = 0; offset < codes.length; ) {
      const read = () =>
        this.qq.query(MEMBERSHIP_SUMMARY_SQL, [
          friendList,
          JSON.stringify(codes.slice(offset, offset + batchSize)),
        ]);
      let rows: SqlRow[];
      try {
        rows = await (this.qq.supportsReadBudget ? withDatabaseReadBudget(35, read) : read());
      } catch (error) {
        if (!membershipQueryTimedOut(error)) throw error;
        if (batchSize === 1) fallback.add(codes[offset++]!);
        else batchSize = Math.max(1, Math.floor(batchSize / 2));
        continue;
      }
      for (const [code, total, json, untyped] of rows) {
        const key = String(code);
        if (!groups.has(key)) continue;
        // 旧库异常字段交给原来的 Number 转换，保留其匹配语义。
        if (Number(untyped) > 0) fallback.add(key);
        else if (Number(total) > 0)
          result.set(key, {
            total: Number(total),
            friends: new Set<string>(JSON.parse(String(json))),
          });
      }
      offset += batchSize;
    }
    if (fallback.size)
      for (const [code, group] of await this.readContactMembershipSnapshot(friends, fallback))
        result.set(code, group);
    return result;
  }

  private async readContactMembershipSnapshot(
    friends: ReadonlySet<string>,
    selectedGroups?: ReadonlySet<string>,
  ): Promise<MembershipSnapshot> {
    const groups: MembershipSnapshot = new Map();
    const seen = new Map<string, Set<string>>();
    for await (const rows of this.qq.rowidPages(
      'group_member3',
      ['60001', '1000', '64016'],
      undefined,
      selectedGroups ? { column: '60001', values: [...selectedGroups] } : undefined,
    )) {
      for (const row of rows) {
        const code = String(row[1]);
        if (selectedGroups && !selectedGroups.has(code)) continue;
        const uid = row[2];
        if (
          (row[3] !== null && Number(row[3]) !== 0) ||
          typeof uid !== 'string' ||
          !/^u_[A-Za-z0-9_-]+$/.test(uid)
        )
          continue;
        let members = seen.get(code);
        if (!members) {
          members = new Set();
          seen.set(code, members);
          groups.set(code, { total: 0, friends: new Set() });
        }
        if (members.has(uid)) continue;
        members.add(uid);
        const group = groups.get(code)!;
        group.total++;
        if (friends.has(uid)) group.friends.add(uid);
      }
    }
    return groups;
  }

  /**
   * List all members of a specific group.
   * Filters by active members (64016 = 0) by default.
   */
  async listMembersInGroup(groupCode: bigint, limit = 100, offset = 0): Promise<GroupMember[]> {
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns('m')}
       FROM group_member3 m
       LEFT JOIN group_detail_info_ver1 d ON m."60001" = d."60001"
       WHERE m."60001" = ? AND ("64016" = 0 OR "64016" IS NULL)
       ORDER BY (m."1000" = d."60002") DESC, m."64010" DESC, m."64007" ASC
       LIMIT ? OFFSET ?`,
      [groupCode, limit, offset],
    );
    return rows.map(rowToMember);
  }

  /**
   * List a group's **已退群** members (64016 = 1), newest join first.
   *
   * QQ keeps the member row after someone leaves (only 64016 flips to 1), so
   * this is the opposite filter of {@link listMembersInGroup}. Rows with an
   * empty uid / uin are dropped here too — they can't be resolved to a person,
   * and would render as a blank row or a raw uid with no QQ number.
   */
  async listLeftMembersInGroup(groupCode: bigint, limit = 100, offset = 0): Promise<GroupMember[]> {
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns()} FROM group_member3
       WHERE "60001" = ? AND "64016" = 1
         AND "1000" IS NOT NULL AND "1000" <> ''
         AND "1002" IS NOT NULL AND "1002" <> 0
       ORDER BY "64007" DESC
       LIMIT ? OFFSET ?`,
      [groupCode, limit, offset],
    );
    return rows.map(rowToMember);
  }

  /**
   * List a group's members ordered by member level (高→低), active only.
   * Single paginated query (LIMIT/OFFSET) so the renderer can infinite-scroll
   * a "等级排行" without ever firing one query per member. Ties break by older
   * join time first, so equal-level members keep a stable order across pages.
   */
  async listMembersByLevel(groupCode: bigint, limit = 100, offset = 0): Promise<GroupMember[]> {
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns()} FROM group_member3
       WHERE "60001" = ? AND ("64016" = 0 OR "64016" IS NULL)
       ORDER BY ${await this.levelColumn()} DESC, "64007" ASC
       LIMIT ? OFFSET ?`,
      [groupCode, limit, offset],
    );
    return rows.map(rowToMember);
  }

  /**
   * List all groups a specific user belongs to.
   */
  async listUserGroups(
    uid: string,
    limit: number | 'all' = 100,
    offset = 0,
  ): Promise<GroupMember[]> {
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns()} FROM group_member3 WHERE "1000" = ? AND ("64016" = 0 OR "64016" IS NULL) LIMIT ? OFFSET ?`,
      [uid, limit === 'all' ? -1 : limit, offset],
    );
    return rows.map(rowToMember);
  }

  /** 查询用户所在或曾加入的全部群号（含已退群记录，支持按 uid 或 uin 匹配）。 */
  async listUserGroupCodes(
    uid?: string,
    uin?: string,
    includeHistorical = true,
  ): Promise<string[]> {
    const trimmedUid = uid?.trim() || '';
    const trimmedUin = uin?.trim() || '';
    const validUin = /^[1-9]\d{0,19}$/.test(trimmedUin) ? trimmedUin : '';
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (trimmedUid) {
      clauses.push('"1000" = ?');
      params.push(trimmedUid);
    }
    if (validUin) {
      clauses.push('"1002" = ?');
      params.push(BigInt(validUin));
    }
    if (!clauses.length) return [];
    const active = includeHistorical ? '' : ` AND ${ACTIVE_MEMBERSHIP}`;
    const rows = await this.qq.query(
      `SELECT DISTINCT "60001" FROM group_member3 WHERE (${clauses.join(' OR ')})${active}`,
      params,
    );
    return rows.map((row) => String(row[0] ?? '')).filter(Boolean);
  }
  async selfJoinTimes(uid: string, uin: string) {
    const rows = await this.qq.query(
      `SELECT "60001","64007","1000" FROM group_member3
       WHERE (("1000"=? AND "1000"!='') OR (("1000"='' OR "1000" IS NULL) AND "1002"=?))
       AND ("64016"=0 OR "64016" IS NULL) LIMIT 20001`,
      [uid, BigInt(uin)],
    );
    if (rows.length > 20000) throw new Error('本人群成员记录过多，请缩小资料来源后重试');
    const times = new Map<string, { time: number; exact: boolean }>();
    for (const row of rows) {
      const code = String(row[0]),
        time = Number(row[1]),
        exact = Boolean(uid && row[2] === uid);
      const previous = times.get(code);
      if (
        time > 0 &&
        (!previous ||
          (exact && !previous.exact) ||
          (exact === previous.exact && time > previous.time))
      )
        times.set(code, { time, exact });
    }
    return Object.fromEntries([...times].map(([code, value]) => [code, value.time]));
  }

  /**
   * Lightweight member scan for relation-graph aggregation: only uid / uin /
   * nick / card / memberLevel, no JOIN and no ORDER BY (the relation graph
   * aggregates by uid and doesn't care about order), so it's much cheaper than
   * {@link listMembersInGroup} when sweeping every group.
   */
  async listMemberBriefsInGroup(
    groupCode: bigint,
    limit = 5000,
  ): Promise<Array<{ uid: string; uin: string; nick: string; card: string; memberLevel: number }>> {
    const rows = await this.qq.query(
      `SELECT "1000","1002","20002","64003",${await this.levelColumn()} FROM group_member3 WHERE "60001" = ? AND ("64016" = 0 OR "64016" IS NULL) LIMIT ?`,
      [groupCode, limit],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: row[1] === null || row[1] === undefined ? '' : String(row[1]),
      nick: String(row[2] ?? ''),
      card: String(row[3] ?? ''),
      memberLevel: Number(row[4] ?? 0),
    }));
  }

  /** 没有 64022 的旧库仍可提供入群时间，防止将当前资料套到入群前。 */
  async botMembershipsInGroup(groupCode: bigint) {
    const columns = await this.getColumns();
    if (!columns.has('64016')) return undefined;
    const hasTitle = columns.has('64022');
    const result = new Map<
      string,
      { uin: bigint; joinedAt: bigint; official: boolean; identityConflict?: boolean }
    >();
    const rows = await this.qq.query(
      `SELECT "1000","1002",${hasTitle ? '"64022"' : 'NULL'},${columns.has('64007') ? '"64007"' : 'NULL'}
       FROM group_member3 WHERE "60001"=? AND ${ACTIVE_MEMBERSHIP}`,
      [groupCode],
    );
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      if (!uid) continue;
      const uin = toBigint(row[1]);
      const official = Number(row[2]) === 310;
      const joinedAt = toBigint(row[3]);
      const old = result.get(uid);
      if (!old) result.set(uid, { uin, joinedAt, official });
      else {
        // 不能只查 310 行。同 UID 的其他有效成员记录可能属于另一个号码。
        if ((uin > 0n && old.uin > 0n && old.uin !== uin) || official !== old.official)
          old.identityConflict = true;
        old.official ||= official;
        if (old.uin <= 0n) old.uin = uin;
        if (joinedAt > old.joinedAt) old.joinedAt = joinedAt;
      }
    }
    return { members: result, hasTitle };
  }

  /** 分析可选名册包含在群与退群记录，不套用当前成员过滤或分页上限。 */
  async listAnalysisMembers(
    groupCode: bigint,
  ): Promise<Array<{ uid: string; uin: string; nick: string; card: string }>> {
    const rows = await this.qq.query(
      `SELECT "1000","1002","20002","64003" FROM group_member3 WHERE "60001" = ?`,
      [groupCode],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: row[1] == null || String(row[1]) === '0' ? '' : String(row[1]),
      nick: String(row[2] ?? ''),
      card: String(row[3] ?? ''),
    }));
  }

  /**
   * 全群成员的「入群时间快照」—— 小团体分析的原料：谁的入群时间挨得近，谁就是一伙的。
   *
   * 只要 uid / uin / 昵称 / 入群时间（64007）/ 最后发言（64008）/ 等级（64035），
   * 不带 JOIN、不带 ORDER BY —— 成团在内存里按时间排序算，SQL 侧越简单越好。
   * 只取在群成员（64016 = 0 / null），退群的旧行不算一次「入群」。
   */
  async listMemberJoinBriefs(
    groupCode: bigint,
    limit = 5000,
  ): Promise<
    Array<{
      uid: string;
      uin: string;
      nick: string;
      card: string;
      joinTime: number;
      lastSpeakTime: number;
      memberLevel: number;
    }>
  > {
    const rows = await this.qq.query(
      `SELECT "1000","1002","20002","64003","64007","64008",${await this.levelColumn()}
       FROM group_member3
       WHERE "60001" = ? AND ("64016" = 0 OR "64016" IS NULL)
       LIMIT ?`,
      [groupCode, BigInt(limit)],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: row[1] === null || row[1] === undefined ? '' : String(row[1]),
      nick: String(row[2] ?? ''),
      card: String(row[3] ?? ''),
      joinTime: Number(row[4] ?? 0),
      lastSpeakTime: Number(row[5] ?? 0),
      memberLevel: Number(row[6] ?? 0),
    }));
  }

  /**
   * Single sweep over **every** active membership in the local member table.
   *
   * Cross-group aggregations (年度报告「还没加好友的同路人」等) need the member
   * set of many groups at once. Doing that with one query per group multiplies
   * latency on a table that's already scanned without an index; one bounded
   * scan over `group_member3` returns the whole picture in a single pass. No
   * JOIN and no ORDER BY — the caller groups rows by `groupCode` itself.
   * `memberFlag` active rows only (64016 = 0 / null), same rule as the
   * per-group briefs above.
   */
  async listAllActiveMemberBriefs(
    limit = 200000,
  ): Promise<Array<{ groupCode: bigint; uid: string; uin: string; nick: string; card: string }>> {
    const rows = await this.qq.query(
      `SELECT "60001","1000","1002","20002","64003"
       FROM group_member3
       WHERE ("64016" = 0 OR "64016" IS NULL)
       LIMIT ?`,
      [limit],
    );
    return rows.map((row) => ({
      groupCode: toBigint(row[0]),
      uid: String(row[1] ?? ''),
      uin: row[2] === null || row[2] === undefined ? '' : String(row[2]),
      nick: String(row[3] ?? ''),
      card: String(row[4] ?? ''),
    }));
  }

  /**
   * Search group members by uin or nickname across ALL groups. `group_member3`
   * has no index on 1002/20002, so this is a single bounded scan of the member
   * table (tens of thousands of rows) — cheap enough for a search dropdown.
   * Only active members (64016 = 0) are considered. `total` counts every match
   * for the paginated "more" modal.
   */
  async searchMembers(
    keyword: string,
    limit = 20,
    offset = 0,
    options: { includeHistorical?: boolean; includeCards?: boolean } = {},
  ): Promise<{ items: GroupMemberSearchHit[]; total: number }> {
    const needle = keyword.trim();
    if (!needle) return { items: [], total: 0 };
    const like = `%${escapeLike(needle)}%`;
    const fields = [
      'CAST("1002" AS TEXT)',
      '"20002"',
      ...(options.includeCards ? ['"64003"'] : []),
    ];
    const where =
      `(${fields.map((field) => `${field} LIKE ? ESCAPE '\\'`).join(' OR ')})` +
      (options.includeHistorical ? '' : ` AND ("64016" = 0 OR "64016" IS NULL)`);
    const params = fields.map(() => like);
    const [countRows, rows] = await Promise.all([
      this.qq.query(`SELECT COUNT(*) FROM group_member3 WHERE ${where}`, params),
      this.qq.query(
        `SELECT "60001","1000","1002","20002","64003" FROM group_member3
         WHERE ${where}
         ORDER BY CASE
           WHEN CAST("1002" AS TEXT) = ? OR "20002" = ? COLLATE NOCASE THEN 0
           WHEN CAST("1002" AS TEXT) LIKE ? ESCAPE '\\' OR "20002" LIKE ? ESCAPE '\\' THEN 1
           ELSE 2 END, "60001" ASC, "1000" ASC
         LIMIT ? OFFSET ?`,
        [
          ...params,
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
      items: rows.map(rowToGroupMemberSearchHit),
      total: Number(countRows[0]?.[0] ?? 0),
    };
  }

  /** 按 rowid 从最近插入的本地名册取有界候选，再排除已退群的记录。 */
  async listRecentMemberNameCandidates(limit: number): Promise<GroupMemberSearchHit[]> {
    const rows = await this.qq.query(
      `SELECT "60001","1000","1002","20002","64003" FROM (
        SELECT "60001","1000","1002","20002","64003","64016" FROM group_member3
        ORDER BY rowid DESC LIMIT ?
      ) WHERE ${ACTIVE_MEMBERSHIP}`,
      [BigInt(limit)],
    );
    return rows.map(rowToGroupMemberSearchHit);
  }

  /**
   * Search ONE group's members by group card (64003) / nick (20002) / uin (1002).
   *
   * The chat page used to search only the member pages it had already paged in,
   * so a member sitting on page 5 was unfindable until every earlier page had
   * been fetched (and the empty container meant no scroll to trigger more). This
   * searches server-side scoped by 60001, so pagination sees the whole group.
   *
   * Active members only (64016 = 0 / null), same rule as
   * {@link listMembersInGroup}.
   */
  async searchMembersInGroup(
    groupCode: bigint,
    keyword: string,
    limit = 30,
    offset = 0,
  ): Promise<{ items: GroupMember[]; total: number }> {
    const needle = keyword.trim();
    if (!needle) return { items: [], total: 0 };
    const like = `%${escapeLike(needle)}%`;
    const active = `"60001" = ? AND ("64016" = 0 OR "64016" IS NULL)`;
    const order = `"64003" ASC, "20002" ASC, "1000" ASC`;
    const pinyin = createPinyinMatcher(needle);
    if (pinyin) {
      // 只读取检索字段，匹配并分页后再读取完整成员资料。
      const candidates = await this.qq.query(
        `SELECT rowid, "64003", "20002",
          CASE WHEN "64003" = ? COLLATE NOCASE OR "20002" = ? COLLATE NOCASE THEN 4
            WHEN "64003" LIKE ? ESCAPE '\\' OR "20002" LIKE ? ESCAPE '\\' THEN 3
            ELSE 0 END
          FROM group_member3 WHERE ${active} ORDER BY ${order}, rowid`,
        [needle, needle, like, like, groupCode],
      );
      const ranked = candidates.flatMap(([rowid, card, nick, literal]) => {
        const literalScore = Number(literal);
        if (literalScore) return [{ rowid, rank: literalScore }];
        const cardText = String(card ?? '');
        const nickText = String(nick ?? '');
        const preferred = cardText || nickText;
        const rank = pinyin.rankCompiledWithPreferredName(
          compilePinyinText(preferred),
          nickText && nickText !== preferred ? compilePinyinText(nickText) : undefined,
        );
        return rank ? [{ rowid, rank }] : [];
      });
      ranked.sort((a, b) => b.rank - a.rank);
      const page = ranked.slice(offset, offset + limit).map(({ rowid }) => rowid!);
      if (!page.length) return { items: [], total: ranked.length };
      const rows = await this.qq.query(
        `SELECT rowid, ${await this.selectColumns()} FROM group_member3
          WHERE ${active} AND rowid IN (${page.map(() => '?').join(',')})`,
        [groupCode, ...page],
      );
      const byId = new Map(rows.map(([rowid, ...fields]) => [rowid, rowToMember(fields)]));
      return {
        items: page.flatMap((id) => {
          const item = byId.get(id);
          return item ? [item] : [];
        }),
        total: ranked.length,
      };
    }
    const where =
      active +
      ` AND (CAST("1002" AS TEXT) LIKE ? ESCAPE '\\' OR "20002" LIKE ? ESCAPE '\\'` +
      ` OR "64003" LIKE ? ESCAPE '\\')`;
    const [countRows, rows] = await Promise.all([
      this.qq.query(`SELECT COUNT(*) FROM group_member3 WHERE ${where}`, [
        groupCode,
        like,
        like,
        like,
      ]),
      this.qq.query(
        `SELECT ${await this.selectColumns()} FROM group_member3
         WHERE ${where}
         ORDER BY ${order}
         LIMIT ? OFFSET ?`,
        [groupCode, like, like, like, BigInt(limit), BigInt(offset)],
      ),
    ]);
    return {
      items: rows.map(rowToMember),
      total: Number(countRows[0]?.[0] ?? 0),
    };
  }

  /** 名册的当前、历史身份一起核对。精简备份可能不含群详情表，不能借助群主排序联表。 */
  async listInvitationMembers(groupCode: bigint) {
    // 只读邀请核对所需的轻量字段，不反序列化全群的荣誉等资料，不读取备注快照。
    const columns = await this.getColumns();
    if (!columns.has('60001') || !columns.has('1000')) return [];
    const select = ['1000', '1002', '64003', '20002', '64007', '64016']
      .map((id) => (columns.has(id) ? `"${id}"` : 'NULL'))
      .join(',');
    const signal = databaseRequestSignal();
    let cursor: bigint | undefined;
    let pageSize = 512;
    const members: Pick<
      GroupMember,
      'groupCode' | 'uid' | 'uin' | 'nick' | 'card' | 'joinTime' | 'memberFlag'
    >[] = [];
    for (;;) {
      signal?.throwIfAborted();
      const page = await this.qq.queryPage(
        `SELECT rowid,${select} FROM group_member3 WHERE "60001" = ?
         ${cursor === undefined ? '' : 'AND rowid > ?'} ORDER BY rowid LIMIT ?`,
        cursor === undefined ? [groupCode] : [groupCode, cursor],
        pageSize,
      );
      signal?.throwIfAborted();
      for (const [, uid, uin, card, nick, time, flag] of page.rows) {
        if (!uid) continue;
        members.push({
          groupCode,
          uid: String(uid),
          uin: toBigint(uin),
          card: String(card ?? ''),
          nick: String(nick ?? ''),
          joinTime: Number(time ?? 0),
          memberFlag: columns.has('64016') ? Number(flag ?? 0) : -1,
        });
      }
      if (page.rows.length < page.limit) break;
      cursor = toBigint(page.rows.at(-1)![0]);
      pageSize = page.limit;
      await yieldToEventLoop();
    }
    return members;
  }

  /** 同一 UID 重新入群时旧档可能排在前面。优先唯一现成员，只剩一份退群档案时仍可查历史。 */
  async getMember(groupCode: bigint, uid: string): Promise<GroupMember | null> {
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns()} FROM group_member3 WHERE "60001" = ? AND "1000" = ?
       ORDER BY CASE WHEN "64016" = 1 THEN 1 ELSE 0 END LIMIT 2`,
      [groupCode, uid],
    );
    if (rows.length === 0) return null;
    const member = rowToMember(rows[0]!);
    // 多份现成员或只剩多份旧档均不足以锁定一人。未知状态也不能当作已确认的退群档案。
    if (rows[1] && (member.memberFlag !== 0 || rowToMember(rows[1]).memberFlag !== 1)) return null;
    return member;
  }

  /**
   * Batch-fetch members by uid in a single query. Used to resolve message
   * senders that fall outside the paginated member list without firing one
   * query per uid. Returns only the members found (no nulls / ordering).
   */
  async getMembersByUids(groupCode: bigint, uids: string[]): Promise<GroupMember[]> {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns()} FROM group_member3 WHERE "60001" = ? AND "1000" IN (${placeholders})`,
      [groupCode, ...unique],
    );
    return rows.map(rowToMember);
  }

  /**
   * Batch-fetch members by uin (QQ number) in a single query.
   * Used for group-receipt payer lookup where wire data carries numeric uin.
   */
  async getMembersByUins(groupCode: bigint, uins: bigint[]): Promise<GroupMember[]> {
    const unique = [...new Set(uins.filter((u) => u > 0n))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${await this.selectColumns()} FROM group_member3 WHERE "60001" = ? AND "1002" IN (${placeholders})`,
      [groupCode, ...unique],
    );
    return rows.map(rowToMember);
  }

  /**
   * 扫描全部活跃群成员中命中 `64022 = 310`（官方机器人）的行，用于补充未在 `profile_info_v6`
   * 留下 `21000.botMark` 的官方机器人与跨群核验。旧库缺列时安全返回空数组。
   */
  async listOfficialBotSignals(): Promise<GroupMemberBotSignal[]> {
    const columns = await this.getColumns();
    if (!columns.has('64022')) return [];
    const col = (id: string) => (columns.has(id) ? `"${id}"` : 'NULL');
    const rows = await this.qq.query(
      `SELECT "60001","1000","1002",${col('64022')},${col('64027')},${col('64020')},${col('64035')},${col('64017')}
       FROM group_member3
       WHERE ${ACTIVE_MEMBERSHIP} AND "64022" = 310`,
    );
    return rows.map((row) => rowToMemberBotSignal(row, columns.has('64035')));
  }

  /**
   * 按 uid 批量读取跨群成员信号（所有在群记录），用于核查同一账号跨群差异与冲突
   * （如 A 群 `64022=310`，B 群缺列或存在真实群等级）。
   */
  async listMemberBotSignalsByUids(uids: readonly string[]): Promise<GroupMemberBotSignal[]> {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (unique.length === 0) return [];
    const columns = await this.getColumns();
    const col = (id: string) => (columns.has(id) ? `"${id}"` : 'NULL');
    const hasLevelCol = columns.has('64035');
    const out: GroupMemberBotSignal[] = [];
    const chunkSize = 400;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.qq.query(
        `SELECT "60001","1000","1002",${col('64022')},${col('64027')},${col('64020')},${col('64035')},${col('64017')}
         FROM group_member3
         WHERE ${ACTIVE_MEMBERSHIP} AND "1000" IN (${placeholders})`,
        chunk,
      );
      for (const row of rows) out.push(rowToMemberBotSignal(row, hasLevelCol));
    }
    return out;
  }

  /**
   * 按 uid / uin 批量从本地 `group_member3` 汇总各账号的原群魅力（`64020`）与原群魅力积分（`64021`）。
   * 采用单次条件扫描（`64020 > 0 OR 64021 > 0`）避免大好友数下对无索引列反复全表扫描；
   * 同一账号按 uid / uin 归并到同一份状态，优先生效在群记录、兼容已退群缓存，并过滤负值脏数据与全零。
   */
  async listGlobalGroupCharmsByPeers(
    uids: readonly string[],
    uins: readonly bigint[],
  ): Promise<Record<string, GlobalGroupCharmRecord>> {
    const uidSet = new Set(uids.map((uid) => uid.trim()).filter((uid) => uid.length > 0));
    const uinSet = new Set(uins.filter((uin) => uin > 0n).map((uin) => String(uin)));
    if (uidSet.size === 0 && uinSet.size === 0) return {};
    const columns = await this.getColumns();
    const hasLevel = columns.has('64020');
    const hasPoint = columns.has('64021');
    if (!hasLevel && !hasPoint) return {};

    const col = (id: string) => (columns.has(id) ? `"${id}"` : 'NULL');
    const positiveFilters: string[] = [];
    if (hasLevel) positiveFilters.push('"64020" > 0');
    if (hasPoint) positiveFilters.push('"64021" > 0');

    type MergedCharm = {
      active: boolean;
      level?: number;
      point?: number;
      keys: Set<string>;
    };
    const byKey = new Map<string, MergedCharm>();
    const mergeInto = (
      target: MergedCharm,
      incoming: { active: boolean; level?: number; point?: number },
    ) => {
      if (incoming.active && !target.active) {
        target.active = true;
        target.level = incoming.level ?? target.level;
        target.point = incoming.point ?? target.point;
        return;
      }
      if (!incoming.active && target.active) {
        if (target.level === undefined && incoming.level !== undefined)
          target.level = incoming.level;
        if (target.point === undefined && incoming.point !== undefined)
          target.point = incoming.point;
        return;
      }
      if (
        incoming.level !== undefined &&
        (target.level === undefined || incoming.level > target.level)
      )
        target.level = incoming.level;
      if (
        incoming.point !== undefined &&
        (target.point === undefined || incoming.point > target.point)
      )
        target.point = incoming.point;
    };

    const rows = await this.qq.query(
      `SELECT "1000","1002",${col('64020')},${col('64021')},${col('64016')}
       FROM group_member3
       WHERE ${positiveFilters.join(' OR ')}`,
    );

    for (const row of rows) {
      const uid = String(row[0] ?? '').trim();
      const rawUin = row[1] === null || row[1] === undefined ? '' : String(row[1]).trim();
      const uin = rawUin && rawUin !== '0' ? rawUin : '';
      const matchedUid = uid && uidSet.has(uid);
      const matchedUin = uin && uinSet.has(uin);
      if (!matchedUid && !matchedUin) continue;

      const rawLevel = toOptionalNumber(row[2]);
      const rawPoint = toOptionalNumber(row[3]);
      const level =
        rawLevel !== null && Number.isSafeInteger(rawLevel) && rawLevel >= 0 ? rawLevel : undefined;
      const point =
        rawPoint !== null && Number.isSafeInteger(rawPoint) && rawPoint >= 0 ? rawPoint : undefined;
      if (!((level !== undefined && level > 0) || (point !== undefined && point > 0))) continue;

      const active = row[4] === null || row[4] === undefined || Number(row[4]) === 0;
      const rowKeys = [uid, uin].filter(Boolean);
      const existing = [
        ...new Set(rowKeys.map((k) => byKey.get(k)).filter(Boolean)),
      ] as MergedCharm[];

      let entry: MergedCharm;
      if (existing.length === 0) {
        entry = {
          active,
          ...(level !== undefined ? { level } : {}),
          ...(point !== undefined ? { point } : {}),
          keys: new Set(rowKeys),
        };
      } else {
        entry = existing[0]!;
        for (const other of existing.slice(1)) {
          mergeInto(entry, other);
          for (const key of other.keys) {
            entry.keys.add(key);
            byKey.set(key, entry);
          }
        }
        mergeInto(entry, { active, level, point });
      }
      for (const key of rowKeys) {
        entry.keys.add(key);
        byKey.set(key, entry);
      }
    }

    const out: Record<string, GlobalGroupCharmRecord> = {};
    for (const [key, entry] of byKey) {
      const record: GlobalGroupCharmRecord = {};
      if (entry.level !== undefined) record.level = entry.level;
      if (entry.point !== undefined) record.point = entry.point;
      out[key] = record;
    }
    return out;
  }

  close(): void {
    this.qq.close();
  }
}

function rowToGroupMemberSearchHit(row: SqlRow): GroupMemberSearchHit {
  return {
    groupCode: String(row[0] ?? ''),
    uid: String(row[1] ?? ''),
    uin: String(row[2] ?? ''),
    nick: String(row[3] ?? ''),
    card: String(row[4] ?? ''),
  };
}

function rowToMember(row: SqlRow): GroupMember {
  const member: GroupMember = {
    groupCode: toBigint(row[0]),
    uid: String(row[1] ?? ''),
    uin: toBigint(row[2]),
    card: String(row[3] ?? ''),
    nick: String(row[4] ?? ''),
    joinTime: Number(row[5] ?? 0),
    lastSpeakTime: Number(row[6] ?? 0),
    muteUntil: Number(row[7] ?? 0),
    adminFlag: Number(row[8] ?? 0),
    memberFlag: Number(row[9] ?? 0),
    titleDisplay: toOptionalNumber(row[10]),
    customTitle: String(row[11] ?? ''),
    memberLevel: Number(row[12] ?? 0),
  };
  const honorIds = decodeMemberHonorIds(row[13]);
  if (honorIds.length > 0) member.honorIds = honorIds;
  const privilege = toOptionalNumber(row[14]);
  if (privilege !== null) member.privilege = privilege;
  const specialConcerned = toOptionalNumber(row[15]);
  if (specialConcerned !== null) member.specialConcerned = specialConcerned;
  const specialShield = toOptionalNumber(row[16]);
  if (specialShield !== null) member.specialShield = specialShield;
  const globalGroupLevel = toOptionalNumber(row[17]);
  if (globalGroupLevel !== null) member.globalGroupLevel = globalGroupLevel;
  const globalGroupPoint = toOptionalNumber(row[18]);
  if (globalGroupPoint !== null) member.globalGroupPoint = globalGroupPoint;
  const specialTitleExpireTime = toOptionalNumber(row[19]);
  if (specialTitleExpireTime !== null) member.specialTitleExpireTime = specialTitleExpireTime;
  const mssVipType = toOptionalNumber(row[20]);
  if (mssVipType !== null) member.mssVipType = mssVipType;
  if (typeof row[21] === 'string' && row[21] !== '') member.autoRemark = row[21];
  const memberRealLevel = toOptionalNumber(row[22]);
  if (memberRealLevel !== null) member.memberRealLevel = memberRealLevel;
  return member;
}

function rowToMemberBotSignal(row: SqlRow, hasLevelCol: boolean): GroupMemberBotSignal {
  const memberLevel = toOptionalNumber(row[6]);
  return {
    groupCode: String(row[0] ?? ''),
    uid: String(row[1] ?? ''),
    uin: row[2] === null || row[2] === undefined ? '' : String(row[2]),
    titleDisplay: toOptionalNumber(row[3]),
    mssVipType: toOptionalNumber(row[4]),
    globalGroupLevel: toOptionalNumber(row[5]),
    memberLevel,
    memberLevelNull: hasLevelCol && (row[6] === null || row[6] === undefined),
    privilege: toOptionalNumber(row[7]),
  };
}

/** 缺列时查询会填 `NULL`，不能把它当成 `0`（`0` 有「全部不显示」的语义）。 */
function toOptionalNumber(v: SqlValue | undefined): number | null {
  if (v === undefined || v === null) return null;
  const value = Number(v);
  return Number.isFinite(value) ? value : null;
}

function toBigint(v: SqlValue | undefined): bigint {
  if (v === undefined || v === null) return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  if (typeof v === 'string' && v !== '') return BigInt(v);
  return 0n;
}

function escapeLike(s: string): string {
  // 前缀必须是一个真的反斜杠 —— 否则 `%` / `_` 在 LIKE 里仍是通配符
  // （搜「a_b」会连「axb」一起匹配，搜「%」等于全表命中）。
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
